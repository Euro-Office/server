/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

require('../env-setup');

const util = require('node:util');
const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const canvasService = require('../../DocService/sources/canvasservice');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const taskResult = require('../../DocService/sources/taskresult');
const commonDefines = require('../../Common/sources/commondefines');
const operationContext = require('../../Common/sources/operationContext');
const TaskQueue = require('../../Common/sources/taskqueueRabbitMQ');
const log4js = require('../../Common/node_modules/log4js');

const logger = Object.getPrototypeOf(log4js.getLogger('save-start-retry-tests'));
const STATUS_INFO = 1234;

let id = 0;
let docId;
let ctx;
let row;
let queue;
let logged;

function messages(level) {
  return logged[level].map(args => util.format(...args));
}

function saveFromChanges() {
  return canvasService.saveFromChanges(ctx, docId, STATUS_INFO, null, 'user', 1, 1033, queue);
}

describe('saveFromChanges retry when the database or the queue fails at save start', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // no jitter: the retry waits exactly 1 s, 2 s, 4 s ...
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    docId = `save-start-retry-${++id}`;
    logged = {debug: [], info: [], warn: [], error: []};
    for (const level of Object.keys(logged)) {
      jest.spyOn(logger, level).mockImplementation((...args) => logged[level].push(args));
    }
    // after the spies: a context's logger is created with it
    ctx = new operationContext.Context();
    ctx.setDocId(docId);
    // The row createSaveTimer left: SaveVersion with this save's status_info.
    row = {
      tenant: ctx.tenant,
      id: docId,
      status: commonDefines.FileStatus.SaveVersion,
      status_info: STATUS_INFO,
      callback: '',
      baseurl: 'http://localhost',
      additional: null,
      password: null,
      change_id: 3
    };
    jest.spyOn(taskResult, 'select').mockImplementation(async () => [{...row}]);
    jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (_ctx, key) {
      yield Promise.resolve();
      return {key: `${key}_random`};
    });
    queue = {addTask: jest.fn().mockResolvedValue(undefined)};
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('control: without an outage the save task is published once', async () => {
    await saveFromChanges();

    expect(queue.addTask).toHaveBeenCalledTimes(1);
    const task = queue.addTask.mock.calls[0][0];
    expect(task.getCmd().getCommand()).toBe('sfc');
    expect(task.getCmd().getDocId()).toBe(docId);
    expect(task.getFromChanges()).toBe(true);
    expect(messages('warn')).toEqual([]);
    expect(messages('error')).toEqual([]);
  });

  test('publishes the save task once the database is back', async () => {
    taskResult.select.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    expect(queue.addTask).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000);
    await saving;

    expect(queue.addTask).toHaveBeenCalledTimes(1);
    expect(messages('warn').filter(message => message.startsWith('Error saveFromChanges'))).toHaveLength(2);
    expect(messages('info')).toContain('saveFromChanges done on attempt 3');
    expect(messages('error')).toEqual([]);
  });

  test('publishes the same save task again when the publish failed', async () => {
    // The broker may have the first one (the connection dropped before its confirm). The converter's
    // result is matched to its save by the save key, so a new task would be a second save.
    const published = [];
    queue.addTask.mockImplementation(async task => {
      published.push(JSON.parse(JSON.stringify(task)));
      if (1 === published.length) {
        throw new Error('channel closed');
      }
    });
    const tenant = ctx.tenant;

    await saveFromChanges();
    // the caller moves its context on (GC: the next document)
    ctx.init('other-tenant', 'other-doc', 'other-user');
    await jest.advanceTimersByTimeAsync(1000);

    expect(published).toHaveLength(2);
    expect(taskResult.addRandomKeyTask).toHaveBeenCalledTimes(1);
    expect(published[1].cmd.savekey).toBeTruthy();
    expect(published[1].cmd).toEqual(published[0].cmd);
    expect(published[1].ctx).toMatchObject({tenant, docId});
    expect(messages('error')).toEqual([]);
  });

  test('a failed publish goes to the reconnect buffer once the channel is gone', async () => {
    // The real queue object: the broker connection drops while the publish waits for its confirm.
    const taskQueue = new TaskQueue();
    taskQueue.channelConvertTask = {
      sendToQueue(_name, _content, _options, confirm) {
        taskQueue.channelConvertTask = null; // what clear() does when the connection closes
        confirm(new Error('channel closed'));
      }
    };
    queue = taskQueue;

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    // repeat() sends it on reconnect.
    expect(taskQueue.addTaskStore).toHaveLength(1);
    const buffered = JSON.parse(taskQueue.addTaskStore[0].task.toString());
    expect(buffered.cmd.c).toBe('sfc');
    expect(buffered.cmd.id).toBe(docId);
    expect(messages('error')).toEqual([]);
  });

  test('a failed shutdown entry is retried without a second publish', async () => {
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    const addShutdown = jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockRejectedValueOnce(new Error('Redis unavailable'));

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(queue.addTask).toHaveBeenCalledTimes(1);
    expect(addShutdown).toHaveBeenCalledTimes(2);
    expect(messages('error')).toEqual([]);
  });

  test('adds the document to the shutdown set before the publish', async () => {
    // A shutdown waits for the documents in that set: it must not miss a save whose confirm is slow.
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    const addShutdown = jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockResolvedValue(undefined);
    queue.addTask.mockImplementation(() => {
      expect(addShutdown).toHaveBeenCalledTimes(1);
      return new Promise(() => {});
    });

    await jest.advanceTimersByTimeAsync(0);
    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_TIMEOUT_MS);
    await saving;

    expect(queue.addTask).toHaveBeenCalledTimes(1);
    expect(addShutdown).toHaveBeenCalledTimes(1);
    expect(addShutdown.mock.calls[0][1]).toBe(docId);
  });

  test('does not reject when the retry cannot be started', async () => {
    taskResult.select.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    ctx.toJSON = () => {
      throw new Error('broken context');
    };

    await expect(saveFromChanges()).resolves.toBeUndefined();

    expect(messages('error')).toHaveLength(1);
    expect(messages('error')[0]).toContain('Error saveFromChanges, no retry');
    expect(messages('error')[0]).toContain('connect ECONNREFUSED');
  });

  test('leaves the save alone when the row changed during the outage', async () => {
    taskResult.select.mockImplementationOnce(async () => {
      // e.g. an open took the abandoned save over while the database was failing over
      row.status = commonDefines.FileStatus.Ok;
      throw new Error('connect ECONNREFUSED');
    });

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(queue.addTask).not.toHaveBeenCalled();
    expect(messages('info')).toContain('saveFromChanges retry stopped on attempt 2: the save is no longer pending');
    expect(messages('info').filter(message => message.startsWith('saveFromChanges done'))).toEqual([]);
    expect(messages('error')).toEqual([]);
  });

  test('an older save retry stops when a newer save took the row over', async () => {
    taskResult.select.mockImplementationOnce(async () => {
      // the editors came back, left again, and createSaveTimer started a newer save
      row.status_info = STATUS_INFO + 1;
      throw new Error('connect ECONNREFUSED');
    });

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(queue.addTask).not.toHaveBeenCalled();
    expect(messages('info')).toContain('saveFromChanges retry stopped on attempt 2: the save is no longer pending');
    expect(messages('error')).toEqual([]);
  });

  test('returns to the caller when the queue does not confirm, and does not publish twice', async () => {
    // a network blackhole: the publish waits for a confirm until the AMQP heartbeat drops the connection
    let confirm;
    queue.addTask.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          confirm = resolve;
        })
    );
    let returned = false;
    void saveFromChanges().then(() => {
      returned = true;
    });

    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_TIMEOUT_MS - 1);
    expect(returned).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(returned).toBe(true);
    expect(messages('warn')[0]).toContain('saveFromChanges is waiting for the queue to confirm the save task');
    expect(messages('warn')[0]).toContain('not confirmed by the queue');

    // the retry waits for the same publish, up to its time limit
    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_MAX_WAIT_MS - 1);
    expect(queue.addTask).toHaveBeenCalledTimes(1);
    confirm();
    await jest.advanceTimersByTimeAsync(0);

    expect(queue.addTask).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('saveFromChanges done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test('publishes again when a publish that was not confirmed in time fails later', async () => {
    let fail;
    queue.addTask.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })
    );

    await jest.advanceTimersByTimeAsync(0);
    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_TIMEOUT_MS + 1500);
    await saving;
    expect(queue.addTask).toHaveBeenCalledTimes(1);

    // the heartbeat drops the connection long after: the publish fails, and the
    // retry publishes again after the shortest wait (a confirm timeout is no failed attempt)
    await jest.advanceTimersByTimeAsync(3 * 60 * 1000);
    fail(new Error('channel closed'));
    await jest.advanceTimersByTimeAsync(999);
    expect(queue.addTask).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(queue.addTask).toHaveBeenCalledTimes(2);
    // attempt 1 timed out, attempt 2 (the wait for its confirm) failed: one numbering in all the lines
    expect(messages('warn')[0]).toContain('(attempt 1)');
    expect(messages('warn').filter(message => message.startsWith('Error saveFromChanges, attempt 2, next in 1000 ms'))).toHaveLength(1);
    expect(messages('info')).toContain('saveFromChanges done on attempt 3');
    expect(messages('error')).toEqual([]);
  });

  test('publishes the same task again when nothing drops a connection that never confirms', async () => {
    // no heartbeat: the publish neither confirms nor fails
    const published = [];
    queue.addTask.mockImplementation(task => {
      published.push(JSON.parse(JSON.stringify(task)));
      return 1 === published.length ? new Promise(() => {}) : Promise.resolve();
    });

    await jest.advanceTimersByTimeAsync(0);
    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_TIMEOUT_MS);
    await saving;
    await jest.advanceTimersByTimeAsync(canvasService.SAVE_TASK_CONFIRM_MAX_WAIT_MS - 1);
    expect(published).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(messages('warn').filter(message => message.startsWith('Error saveFromChanges, attempt 2, next in 1000 ms'))).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1000);

    expect(published).toHaveLength(2);
    expect(published[1].cmd).toEqual(published[0].cmd);
    expect(taskResult.addRandomKeyTask).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('saveFromChanges done on attempt 3');
    expect(messages('error')).toEqual([]);
  });

  test('releases its shutdown entry when the retry stops before a publish went out', async () => {
    // A shutdown waits for the documents in that set, and no save result would remove this one.
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    const addShutdown = jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockResolvedValue(undefined);
    const removeShutdown = jest.spyOn(docsCoServer.editorStat, 'removeShutdown').mockResolvedValue(undefined);
    queue.addTask.mockImplementationOnce(async () => {
      // an open takes the save over while the queue is failing
      row.status = commonDefines.FileStatus.Ok;
      throw new Error('channel closed');
    });

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(addShutdown).toHaveBeenCalledTimes(1);
    expect(queue.addTask).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('saveFromChanges retry stopped on attempt 2: the save is no longer pending');
    expect(removeShutdown).toHaveBeenCalledTimes(1);
    expect(removeShutdown.mock.calls[0][1]).toBe(docId);
  });

  test("keeps the shutdown entry when a newer save holds the row: that save's result removes it", async () => {
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockResolvedValue(undefined);
    const removeShutdown = jest.spyOn(docsCoServer.editorStat, 'removeShutdown').mockResolvedValue(undefined);
    queue.addTask.mockImplementationOnce(async () => {
      row.status_info = STATUS_INFO + 1;
      throw new Error('channel closed');
    });

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(messages('info')).toContain('saveFromChanges retry stopped on attempt 2: the save is no longer pending');
    expect(removeShutdown).not.toHaveBeenCalled();
  });

  test('releases its shutdown entry when it gives up', async () => {
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockResolvedValue(undefined);
    const removeShutdown = jest.spyOn(docsCoServer.editorStat, 'removeShutdown').mockResolvedValue(undefined);
    queue.addTask.mockRejectedValue(new Error('channel closed'));

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(2 * 3600 * 1000);
    await saving;

    expect(messages('error')[0]).toMatch(/Error saveFromChanges, giving up after 60 attempts/);
    expect(removeShutdown).toHaveBeenCalledTimes(1);
  });

  test('control: keeps the shutdown entry of a published save, which its result removes', async () => {
    jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(true);
    jest.spyOn(docsCoServer.editorStat, 'addShutdown').mockResolvedValue(undefined);
    const removeShutdown = jest.spyOn(docsCoServer.editorStat, 'removeShutdown').mockResolvedValue(undefined);
    queue.addTask.mockRejectedValueOnce(new Error('channel closed'));

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);
    await saving;

    expect(queue.addTask).toHaveBeenCalledTimes(2);
    expect(messages('info')).toContain('saveFromChanges done on attempt 2');
    expect(removeShutdown).not.toHaveBeenCalled();
  });

  test("the retry keeps this document's context when the caller moves its context on", async () => {
    // GC keeps one context for its batch: after this document it moves it to the next one (or tenant)
    taskResult.select.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    ctx.setShardKey('shard-a');
    const tenant = ctx.tenant;

    await saveFromChanges();
    ctx.init('other-tenant', 'other-doc', 'other-user');
    await jest.advanceTimersByTimeAsync(1000);

    expect(taskResult.select).toHaveBeenCalledTimes(2);
    const retryCtx = taskResult.select.mock.calls[1][0];
    expect(retryCtx).not.toBe(ctx);
    expect(retryCtx.tenant).toBe(tenant);
    expect(retryCtx.docId).toBe(docId);
    expect(queue.addTask).toHaveBeenCalledTimes(1);
    const taskCtx = JSON.parse(JSON.stringify(queue.addTask.mock.calls[0][0].getCtx()));
    expect(taskCtx).toMatchObject({tenant, docId, shardKey: 'shard-a'});
    expect(ctx.docId).toBe('other-doc');
  });

  test("publishes on this process's own queue, not on the caller's", async () => {
    // GC opens a queue for each run and closes it after the run: a task that queue kept in memory
    // (its connection dropped during a RabbitMQ restart) or got after the run is never sent
    const ownQueue = {addTask: jest.fn().mockRejectedValueOnce(new Error('channel closed')).mockResolvedValue(undefined)};
    jest.spyOn(docsCoServer, 'getTaskQueue').mockReturnValue(ownQueue);

    await saveFromChanges();
    await jest.advanceTimersByTimeAsync(1000);

    expect(queue.addTask).not.toHaveBeenCalled();
    expect(ownQueue.addTask).toHaveBeenCalledTimes(2);
    expect(ownQueue.addTask.mock.calls[1][0].getCmd().getDocId()).toBe(docId);
    expect(messages('info')).toContain('saveFromChanges done on attempt 2');
  });

  test("uses the caller's queue in a process without its own (changes2forgotten)", async () => {
    jest.spyOn(docsCoServer, 'getTaskQueue').mockReturnValue(undefined);

    await saveFromChanges();

    expect(queue.addTask).toHaveBeenCalledTimes(1);
  });

  test('returns to the caller after the first attempt and retries in the background', async () => {
    // GC starts the saves of expired documents one after another: an outage must not hold it up.
    taskResult.select.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await saveFromChanges();
    expect(taskResult.select).toHaveBeenCalledTimes(1);
    expect(queue.addTask).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);
    expect(queue.addTask).toHaveBeenCalledTimes(1);
  });

  test('gives up with an error after the retry budget', async () => {
    taskResult.select.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const saving = saveFromChanges();
    await jest.advanceTimersByTimeAsync(2 * 3600 * 1000);
    await saving;

    expect(taskResult.select).toHaveBeenCalledTimes(docsCoServer.CLOSE_SAVE_RETRY_MAX_ATTEMPTS);
    expect(queue.addTask).not.toHaveBeenCalled();
    const errors = messages('error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/Error saveFromChanges, giving up after 60 attempts/);
  });
});
