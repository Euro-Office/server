/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

require('../env-setup');

const util = require('node:util');
const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');

// The real 'connection' and 'disconnect' handlers of DocsCoServer run against a
// fake socket; only the transport and the save task itself are stubbed.
const mockIo = {connectionHandler: null};
const mockSocketIo = {
  Server: class {
    constructor() {
      this.engine = {on() {}};
    }

    use() {}

    on(event, handler) {
      if ('connection' === event) {
        mockIo.connectionHandler = handler;
      }
    }

    close() {
      return Promise.resolve();
    }
  }
};

jest.mock('../../DocService/node_modules/socket.io', () => mockSocketIo);
jest.mock(
  '../../DocService/sources/pubsubRabbitMQ',
  () =>
    class {
      on() {}

      init(callback) {
        callback();
      }

      publish() {
        return Promise.resolve();
      }
    }
);
jest.mock(
  '../../Common/sources/taskqueueRabbitMQ',
  () =>
    class {
      on() {}

      init(...args) {
        args.at(-1)();
      }
    }
);
jest.mock('../../DocService/sources/gc', () => ({
  getCronStep: () => 2147483647,
  getDocumentsExpireStep: () => 2147483647,
  startGC: jest.fn()
}));

const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');
const taskResult = require('../../DocService/sources/taskresult');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');
const PubSub = require('../../DocService/sources/pubsubRabbitMQ');
const storage = require('../../Common/sources/storage/storage-base');
const tenantManager = require('../../Common/sources/tenantManager');
const constants = require('../../Common/sources/constants');
const commonDefines = require('../../Common/sources/commondefines');
const operationContext = require('../../Common/sources/operationContext');
const log4js = require('../../Common/node_modules/log4js');

const logger = Object.getPrototypeOf(log4js.getLogger('close-retry-tests'));
const editorData = docsCoServer.editorData;
const editorStat = docsCoServer.editorStat;

// savetimeoutdelay in default.json: a close that is not a client 'close' waits this long before the save task.
const SAVE_DELAY_MS = 5000;

let id = 0;
let logged;

function schemaColumns() {
  return [...new Set([...constants.TABLE_RESULT_SCHEMA, ...constants.TABLE_CHANGES_SCHEMA])].map(column_name => ({column_name}));
}

function messages(level) {
  return logged[level].map(args => util.format(...args));
}

/**
 * An editor connection that went through the real 'connection' handler and is
 * then given the state that auth would have left on it.
 */
async function openEditor() {
  const docId = `close-retry-${++id}`;
  const listeners = {};
  const conn = {
    id: `connection-${id}`,
    handshake: {url: `/doc/${docId}/c/?EIO=4&transport=websocket`, headers: {host: 'localhost'}, query: {}, auth: {}},
    request: {headers: {host: 'localhost'}},
    on(event, listener) {
      listeners[event] = listener;
    },
    emit: jest.fn(),
    disconnect: jest.fn()
  };
  await mockIo.connectionHandler(conn);
  await jest.advanceTimersByTimeAsync(0);
  expect(typeof listeners.disconnect).toBe('function');
  // _checkLicense has no license in a unit test; it only logs, and has nothing to do with the close.
  expect(messages('error').filter(message => !message.startsWith('_checkLicense error'))).toEqual([]);
  for (const level of Object.keys(logged)) {
    logged[level].length = 0;
  }

  conn.docId = docId;
  conn.user = {id: `user-${id}1`, idOriginal: `user-${id}`, username: 'User', indexUser: 1, view: false};
  conn.lang = 'en';
  conn.sessionTimeConnect = Date.now();
  const ctx = new operationContext.Context();
  ctx.initFromConnection(conn);
  return {
    conn,
    docId,
    ctx,
    disconnect: reason => {
      conn.disconnected = true;
      return listeners.disconnect(reason);
    },
    // the client's 'close' message: the editor closes the document but keeps the socket open
    sendClose: () => listeners.message({type: 'close'})
  };
}

describe('closeDocument retry when Redis or the database fails at close', () => {
  beforeEach(async () => {
    jest.useFakeTimers();
    // no jitter: the retry waits exactly 1 s, 2 s, 4 s ...
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    logged = {debug: [], info: [], warn: [], error: []};
    for (const level of Object.keys(logged)) {
      jest.spyOn(logger, level).mockImplementation((...args) => logged[level].push(args));
    }
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue(undefined);
    jest.spyOn(sqlBase, 'getTableColumns').mockResolvedValue(schemaColumns());
    jest.spyOn(editorData, 'connect').mockResolvedValue(undefined);
    jest.spyOn(editorStat, 'connect').mockResolvedValue(undefined);
    // The document has changes, a callback and status Ok: the last editor's close must start the save.
    jest.spyOn(sqlBase, 'getChangesIndexPromise').mockResolvedValue([{change_id: 10}]);
    jest.spyOn(taskResult, 'updateIf').mockResolvedValue({affectedRows: 1});
    jest.spyOn(canvasService, 'saveFromChanges').mockResolvedValue(undefined);

    docsCoServer.install({listen() {}}, {}, () => {});
    await jest.advanceTimersByTimeAsync(0);
    expect(typeof mockIo.connectionHandler).toBe('function');
  });

  afterEach(async () => {
    docsCoServer.cancelStartup();
    await docsCoServer.close();
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('control: without an outage the last editor close starts the save', async () => {
    const editor = await openEditor();
    const decrements = jest.spyOn(editorStat, 'incrEditorConnectionsCountByShard');

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    await closing;

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(decrements.mock.calls.map(call => call.at(-1))).toEqual([-1]);
    expect(messages('warn')).toEqual([]);
    expect(messages('error')).toEqual([]);
  });

  test('starts the save once Redis is back when it failed at close', async () => {
    const editor = await openEditor();
    const removePresence = jest.spyOn(editorData, 'removePresence');
    jest.spyOn(editorData, 'getPresence').mockRejectedValueOnce(new Error('Redis unavailable'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(0);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    expect(removePresence).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000 + SAVE_DELAY_MS);
    await closing;

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(canvasService.saveFromChanges.mock.calls[0][1]).toBe(editor.docId);
    // The departed editor's presence is removed, so the next open does not wait for it.
    expect(removePresence).toHaveBeenCalledTimes(1);
    expect(removePresence.mock.calls[0].slice(1)).toEqual([editor.docId, editor.conn.user.id, editor.conn.id]);
    expect(messages('warn').filter(message => message.startsWith('Error conn close'))).toHaveLength(1);
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test('does not repeat the presence removal when a later step failed', async () => {
    const editor = await openEditor();
    const decrements = jest.spyOn(editorStat, 'incrEditorConnectionsCountByShard');
    const removePresence = jest.spyOn(editorData, 'removePresence');
    jest.spyOn(editorData, 'unlockSave').mockRejectedValueOnce(new Error('Redis unavailable'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000 + SAVE_DELAY_MS);
    await closing;

    expect(removePresence).toHaveBeenCalledTimes(1);
    expect(decrements.mock.calls.map(call => call.at(-1))).toEqual([-1]);
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
  });

  test('still announces the released locks to the other editors when that failed', async () => {
    const editor = await openEditor();
    const lock = {user: editor.conn.user.id, block: 'paragraph-1', time: 1};
    await editorData.addLocks(editor.ctx, editor.docId, {lock1: lock});
    // Another editor stays in the document: no save, but it must learn that the locks are free.
    jest.spyOn(editorData, 'getPresence').mockResolvedValue([JSON.stringify({id: 'other-user1', connectionId: 'other-connection', view: false})]);
    jest.spyOn(taskResult, 'select').mockResolvedValue([]);
    const releaseLock = commonDefines.c_oPublishType.releaseLock;
    let failReleaseLock = true;
    const published = jest.spyOn(PubSub.prototype, 'publish').mockImplementation(async msg => {
      if (JSON.parse(msg).type === releaseLock && failReleaseLock) {
        failReleaseLock = false;
        throw new Error('RabbitMQ channel closed');
      }
    });

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000);
    await closing;

    const releases = published.mock.calls.map(([msg]) => JSON.parse(msg)).filter(msg => msg.type === releaseLock);
    expect(releases).toHaveLength(2);
    expect(releases[1].locks).toEqual([lock]);
    expect(await editorData.getLocks(editor.ctx, editor.docId)).toEqual({});
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    expect(messages('error')).toEqual([]);
  });

  test('starts the save once the database is back when it failed at close', async () => {
    const editor = await openEditor();
    sqlBase.getChangesIndexPromise.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000 + SAVE_DELAY_MS);
    await closing;

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
  });

  test('leaves the save to the user who reconnected during the outage', async () => {
    const editor = await openEditor();
    const realGetPresence = editorData.getPresence.bind(editorData);
    jest
      .spyOn(editorData, 'getPresence')
      .mockRejectedValueOnce(new Error('Redis unavailable'))
      .mockImplementation(async (ctx, docId, connections) => {
        const presence = await realGetPresence(ctx, docId, connections);
        return [...presence, JSON.stringify({id: editor.conn.user.id, connectionId: 'connection-after-reconnect', view: false})];
      });

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000 + SAVE_DELAY_MS);
    await closing;

    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    expect(taskResult.updateIf).not.toHaveBeenCalled();
    expect(messages('error')).toEqual([]);
  });

  test('gives up with an error after the retry budget', async () => {
    const editor = await openEditor();
    const getPresence = jest.spyOn(editorData, 'getPresence').mockRejectedValue(new Error('Redis unavailable'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(2 * 3600 * 1000);
    await closing;

    expect(getPresence).toHaveBeenCalledTimes(docsCoServer.CLOSE_SAVE_RETRY_MAX_ATTEMPTS);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    const errors = messages('error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/Error conn close/);
    expect(errors[0]).toMatch(/giving up/);
  });

  test('waits longer after each failed attempt, up to a minute', () => {
    const delays = [];
    for (let attempt = 1; attempt < docsCoServer.CLOSE_SAVE_RETRY_MAX_ATTEMPTS; ++attempt) {
      delays.push(docsCoServer.getCloseSaveRetryDelay(attempt, () => 0.5));
    }
    expect(delays.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    const totalMinutes = delays.reduce((sum, delay) => sum + delay, 0) / 60000;
    // Long enough for a Redis restart or a database failover, short enough not to pile up closes.
    expect(totalMinutes).toBeGreaterThan(30);
    expect(totalMinutes).toBeLessThan(60);
  });

  test('spreads each wait by up to 20% either way', () => {
    // the closes that failed in one outage must not all come back at the same moment
    expect(docsCoServer.getCloseSaveRetryDelay(1, () => 0)).toBe(800);
    expect(docsCoServer.getCloseSaveRetryDelay(1, () => 0.999999)).toBe(1200);
    expect(docsCoServer.getCloseSaveRetryDelay(20, () => 0)).toBe(48000);
    expect(docsCoServer.getCloseSaveRetryDelay(20, () => 0.999999)).toBe(72000);
    Math.random.mockRestore();
    const delays = new Set(Array.from({length: 20}, () => docsCoServer.getCloseSaveRetryDelay(3)));
    expect(delays.size).toBeGreaterThan(1);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(3200);
      expect(delay).toBeLessThanOrEqual(4800);
    }
  });

  test("retries the client's 'close' message and starts the save", async () => {
    const editor = await openEditor();
    const editorCounts = jest.spyOn(editorStat, 'incrEditorConnectionsCountByShard');
    const viewerCounts = jest.spyOn(editorStat, 'incrViewerConnectionsCountByShard');
    sqlBase.getChangesIndexPromise.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    await closing;

    // a 'close' starts the save without the save delay
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    // counted from editor to viewer once
    expect(editorCounts.mock.calls.map(call => call.at(-1))).toEqual([-1]);
    expect(viewerCounts.mock.calls.map(call => call.at(-1))).toEqual([1]);
    expect(editor.conn.isCloseCoAuthoring).toBe(true);
    expect(messages('error')).toEqual([]);
  });

  test("still starts the save when the socket closes while a failed 'close' waits for its retry", async () => {
    const editor = await openEditor();
    const removePresence = jest.spyOn(editorData, 'removePresence');
    sqlBase.getChangesIndexPromise.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    // the editor is a viewer now: its disconnect only removes the presence ("we already close connection")
    const disconnecting = editor.disconnect('client namespace disconnect');
    await jest.advanceTimersByTimeAsync(0);
    await disconnecting;
    expect(removePresence).toHaveBeenCalledTimes(1);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);
    await closing;

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test("leaves the save to the disconnect when the 'close' failed before the editor became a viewer", async () => {
    const editor = await openEditor();
    const editorCounts = jest.spyOn(editorStat, 'incrEditorConnectionsCountByShard').mockRejectedValueOnce(new Error('Redis unavailable'));

    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    expect(editor.conn.isCloseCoAuthoring).toBeFalsy();
    // still an editor: the disconnect closes it as one, and starts the save after the save delay
    const disconnecting = editor.disconnect('client namespace disconnect');
    await jest.advanceTimersByTimeAsync(1000 + SAVE_DELAY_MS);
    await Promise.all([closing, disconnecting]);

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument retry stopped: the connection was closed as an editor meanwhile');
    // the failed decrement, then the disconnect's
    expect(editorCounts.mock.calls.map(call => call.at(-1))).toEqual([-1, -1]);
    expect(messages('error')).toEqual([]);
  });

  test('does not add the presence back when the socket closed during a failed switch to viewer', async () => {
    const editor = await openEditor();
    // the 'close' fails half way: the editor is marked closed, its viewer presence is not added yet
    const addPresence = jest.spyOn(editorData, 'addPresence').mockRejectedValueOnce(new Error('Redis unavailable'));
    const removePresence = jest.spyOn(editorData, 'removePresence');

    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    expect(editor.conn.isCloseCoAuthoring).toBe(true);
    const disconnecting = editor.disconnect('client namespace disconnect');
    await jest.advanceTimersByTimeAsync(1000);
    await Promise.all([closing, disconnecting]);

    // the retry only finishes the save: a presence added now would stay until it expires
    expect(addPresence).toHaveBeenCalledTimes(1);
    expect(removePresence).toHaveBeenCalledTimes(1);
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test('does not lower the connection counter twice when the aggregated counter failed', async () => {
    const editor = await openEditor();
    // a tenant of a multi-tenant server: its count is also added to the default tenant's
    jest.spyOn(tenantManager, 'isMultitenantMode').mockReturnValue(true);
    jest.spyOn(tenantManager, 'isDefaultTenant').mockReturnValue(false);
    const realIncr = editorStat.incrEditorConnectionsCountByShard.bind(editorStat);
    let failAggregation = true;
    const editorCounts = jest.spyOn(editorStat, 'incrEditorConnectionsCountByShard').mockImplementation(async (ctx, ...args) => {
      if (ctx !== editorCounts.mock.calls[0][0] && failAggregation) {
        failAggregation = false;
        throw new Error('Redis unavailable');
      }
      return realIncr(ctx, ...args);
    });

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000 + SAVE_DELAY_MS);
    await closing;

    const calls = editorCounts.mock.calls;
    // own tenant once; the aggregate failed, then once
    expect(calls).toHaveLength(3);
    expect(calls[1][0]).not.toBe(calls[0][0]);
    expect(calls.filter(call => call[0] === calls[0][0])).toHaveLength(1);
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('error')).toEqual([]);
  });

  test('sends the status callback once when the cleanup after it failed', async () => {
    const editor = await openEditor();
    // no changes: the last editor's close only reports the end of editing
    sqlBase.getChangesIndexPromise.mockResolvedValue([]);
    jest.spyOn(storage, 'listObjects').mockResolvedValue([]);
    // sendStatusDocument reads the callback from the task row first: count those reads
    let statusSends = 0;
    jest.spyOn(taskResult, 'select').mockImplementation(async () => {
      if (new Error().stack.includes('sendStatusDocument')) {
        ++statusSends;
      }
      return [];
    });
    const cleanup = jest.spyOn(editorData, 'cleanDocumentOnExit').mockRejectedValueOnce(new Error('Redis unavailable'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000);
    await closing;

    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(statusSends).toBe(1);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test("starts the save of a dead editor's changes when the last viewer's close failed", async () => {
    const editor = await openEditor();
    editor.conn.user.view = true;
    sqlBase.getChangesIndexPromise.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(1000);
    await closing;

    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument done on attempt 2');
    expect(messages('error')).toEqual([]);
  });

  test("still runs a client's 'close' while Socket.IO closes for shutdown, but not a disconnect", async () => {
    const editor = await openEditor();
    const other = await openEditor();
    await docsCoServer.close();

    // the client asked for it while its socket worked: as before, its save starts at once
    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    await closing;
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(canvasService.saveFromChanges.mock.calls[0][1]).toBe(editor.docId);

    // a disconnect keeps the editor data for a reconnect elsewhere
    await other.disconnect('server shutting down');
    await jest.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(canvasService.saveFromChanges).toHaveBeenCalledTimes(1);
    expect(messages('info')).toContain('closeDocument skipped: the server is shutting down');
    expect(messages('error')).toEqual([]);
  });

  test("stops retrying a client's 'close' once Socket.IO closes for shutdown", async () => {
    const editor = await openEditor();
    sqlBase.getChangesIndexPromise.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const closing = editor.sendClose();
    await jest.advanceTimersByTimeAsync(0);
    await docsCoServer.close();
    await jest.advanceTimersByTimeAsync(60000);
    await closing;

    expect(sqlBase.getChangesIndexPromise).toHaveBeenCalledTimes(1);
    expect(canvasService.saveFromChanges).not.toHaveBeenCalled();
    expect(messages('warn')).toContain('closeDocument retry stopped: the server is shutting down; the save is left to GC or to the next open');
  });

  test('stops retrying once this process closes Socket.IO for shutdown', async () => {
    const editor = await openEditor();
    const getPresence = jest.spyOn(editorData, 'getPresence').mockRejectedValue(new Error('Redis unavailable'));

    const closing = editor.disconnect('transport close');
    await jest.advanceTimersByTimeAsync(0);
    expect(getPresence).toHaveBeenCalledTimes(1);

    await docsCoServer.close();
    await jest.advanceTimersByTimeAsync(60000);
    await closing;

    expect(getPresence).toHaveBeenCalledTimes(1);
    expect(messages('error')).toEqual([]);
  });
});
