/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';
// A task is acknowledged only after the broker confirmed what replaces it.
// While a channel is opened again alone, a send must not be lost and the task
// acknowledged anyway: the send waits a short time for the channel, and if it
// still fails, the task goes back to the broker (nack with requeue).
const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const Queue = require('../../Common/sources/taskqueueRabbitMQ');
const core = require('../../Common/sources/rabbitMQCore');
const {rabbit} = require('./helpers/queueBroker');

const MAX_REDELIVERED = config.get('FileConverter.converter.maxRedeliveredCount');
const TASK_QUEUE = config.get('rabbitmq.queueconverttask').name;
const RESPONSE_QUEUE = config.get('rabbitmq.queueconvertresponse').name;
// Longer than the time a send waits for its channel.
const LONGER_THAN_WAIT = 2 * Queue.CHANNEL_WAIT;

let queue;
let broker;
beforeEach(() => {
  jest.useFakeTimers();
  broker = rabbit(core, {confirm: true});
  queue = new Queue(data => ({errorFor: data}));
});
afterEach(() => {
  queue.removeAllListeners();
  for (const source of broker.channels) {
    source.removeAllListeners();
  }
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// What amqplib 0.10.7 does when the broker closes one channel: 'error', then 'close'.
function brokerClosesChannel(source) {
  const err = new Error('Channel closed by server: 406 (PRECONDITION-FAILED)');
  err.code = 406;
  source.emit('error', err);
  source.emit('close');
}
// The channel is not opened again (the reopen never completes).
function holdReopen() {
  core.createConfirmChannelPromise.mockImplementation(() => new Promise(() => {}));
}
// The converter's queue: task, response and task-receive channels.
function initConverter() {
  return queue.initPromise(true, true, true, false, false, false);
}
function redelivered(count) {
  return {
    content: Buffer.from('{"cmd":{"c":"conv","id":"redelivered"}}'),
    fields: {redelivered: true},
    properties: {priority: 1, headers: count ? {'x-redelivered-count': count} : {}}
  };
}
function sends(queueName) {
  return broker.channels.flatMap(source => source.sendToQueue.mock.calls).filter(([name]) => name === queueName);
}
function deliver(message) {
  const receive = queue.channelConvertTaskReceive;
  broker.consumers.get(receive)(message);
  return receive;
}

describe('a redelivered task at its limit: the error response', () => {
  test('is confirmed before the task is acknowledged', async () => {
    await initConverter();
    const message = redelivered(MAX_REDELIVERED);
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(0);
    expect(sends(RESPONSE_QUEUE)).toHaveLength(1);
    expect(receive.ack).toHaveBeenCalledWith(message);
    expect(queue.channelConvertResponse.sendToQueue.mock.invocationCallOrder[0]).toBeLessThan(receive.ack.mock.invocationCallOrder[0]);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('waits for a response channel that is opened again, then the task is acknowledged', async () => {
    await initConverter();
    const old = queue.channelConvertResponse;
    brokerClosesChannel(old);
    const receive = deliver(redelivered(MAX_REDELIVERED));
    await jest.advanceTimersByTimeAsync(0);
    expect(receive.ack).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT + 500);
    expect(queue.channelConvertResponse).not.toBe(old);
    expect(queue.channelConvertResponse.sendToQueue).toHaveBeenCalledTimes(1);
    expect(receive.ack).toHaveBeenCalledTimes(1);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('goes back to the broker when the response channel does not come back', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertResponse);
    const message = redelivered(MAX_REDELIVERED);
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    expect(sends(RESPONSE_QUEUE)).toHaveLength(0);
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledTimes(1);
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });

  test('goes back to the broker when the broker does not confirm the response, not in a tight loop', async () => {
    await initConverter();
    queue.channelConvertResponse.sendToQueue.mockImplementation((_queue, _content, _options, callback) => callback(new Error('rejected')));
    const message = redelivered(MAX_REDELIVERED);
    const receive = deliver(message);
    // The broker would deliver it again at once: the nack waits first.
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(receive.nack).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledTimes(1);
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });
});

describe('a redelivered task under its limit: the copy at the tail of the queue', () => {
  test('is confirmed before the task is acknowledged, with the count raised', async () => {
    await initConverter();
    const message = redelivered(0);
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(0);
    const copies = sends(TASK_QUEUE);
    expect(copies).toHaveLength(1);
    expect(copies[0][2].headers['x-redelivered-count']).toBe(1);
    expect(receive.ack).toHaveBeenCalledWith(message);
    expect(queue.channelConvertTask.sendToQueue.mock.invocationCallOrder[0]).toBeLessThan(receive.ack.mock.invocationCallOrder[0]);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('waits for a task channel that is opened again, and is never kept only in memory', async () => {
    await initConverter();
    const old = queue.channelConvertTask;
    brokerClosesChannel(old);
    const receive = deliver(redelivered(1));
    await jest.advanceTimersByTimeAsync(0);
    expect(queue.addTaskStore).toHaveLength(0);
    expect(receive.ack).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT + 500);
    expect(queue.channelConvertTask).not.toBe(old);
    expect(queue.channelConvertTask.sendToQueue).toHaveBeenCalledTimes(1);
    expect(queue.addTaskStore).toHaveLength(0);
    expect(receive.ack).toHaveBeenCalledTimes(1);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('goes back to the broker when the task channel does not come back', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertTask);
    const message = redelivered(1);
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    expect(sends(TASK_QUEUE)).toHaveLength(0);
    // A restart would lose a copy kept only here.
    expect(queue.addTaskStore).toHaveLength(0);
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });

  test('goes back to the broker when the broker does not confirm the copy, not in a tight loop', async () => {
    await initConverter();
    queue.channelConvertTask.sendToQueue.mockImplementation((_queue, _content, _options, callback) => callback(new Error('rejected')));
    const message = redelivered(1);
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(receive.nack).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledTimes(1);
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });

  test('a channel that stayed closed for the whole wait is not waited for twice', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertTask);
    const receive = deliver(redelivered(1));
    // The wait for the channel, then the nack at once.
    await jest.advanceTimersByTimeAsync(Queue.CHANNEL_WAIT + 200);
    expect(receive.nack).toHaveBeenCalledTimes(1);
  });
});

describe('the task callbacks', () => {
  test('a task gets a nack that gives it back to the broker on its own channel', async () => {
    await initConverter();
    let nack;
    queue.on('task', (_data, _ack, callback) => {
      nack = callback;
    });
    const message = {content: Buffer.from('{}'), fields: {}, properties: {headers: {}}};
    const receive = deliver(message);
    await jest.advanceTimersByTimeAsync(0);
    nack();
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
    expect(receive.ack).not.toHaveBeenCalled();
  });

  test('a nack after its channel closed is not sent on the new one', async () => {
    await initConverter();
    let nack;
    queue.on('task', (_data, _ack, callback) => {
      nack = callback;
    });
    const old = deliver({content: Buffer.from('{}'), fields: {}, properties: {headers: {}}});
    await jest.advanceTimersByTimeAsync(0);
    brokerClosesChannel(old);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    // The broker requeued it already: an unknown delivery tag would close the new channel.
    nack();
    expect(old.nack).not.toHaveBeenCalled();
    expect(queue.channelConvertTaskReceive.nack).not.toHaveBeenCalled();
  });
});

describe('addResponse', () => {
  test('a confirmed send without the wait still fails at once while the channel is closed', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertResponse);
    await expect(queue.addResponse({r: 1}, true)).rejects.toThrow('Response channel is unavailable');
  });

  test('a confirmed send with the wait fails only after the wait', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertResponse);
    const send = queue.addResponse({r: 1}, true, true);
    const failed = jest.fn();
    send.catch(failed);
    const result = expect(send).rejects.toThrow('Response channel is unavailable');
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(failed).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    await result;
  });

  test('a queue being closed does not wait', async () => {
    await initConverter();
    holdReopen();
    brokerClosesChannel(queue.channelConvertResponse);
    queue.isClose = true;
    // No timer is advanced: it fails without waiting.
    await expect(queue.addResponse({r: 1}, true, true)).rejects.toThrow('Response channel is unavailable');
  });
});
