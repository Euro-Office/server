/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';
// The converter acknowledges a task only after the broker confirmed its
// response.  The response channel can be opened again alone while the task
// channel stays up: the result must then not be dropped with the task
// acknowledged anyway.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'converter-ack-'));
process.env.NODE_CONFIG = JSON.stringify({storage: {fs: {folderPath: path.join(dir, 'storage')}}});

const {afterAll, afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const core = require('../../Common/sources/rabbitMQCore');
const Queue = require('../../Common/sources/taskqueueRabbitMQ');
const converter = require('../../FileConverter/sources/converter');
const {rabbit} = require('./helpers/queueBroker');

require('../../Common/sources/logger').configureLogger({categories: {default: {level: 'FATAL'}}});

const RESPONSE_QUEUE = config.get('rabbitmq.queueconvertresponse').name;
// Longer than the time a response waits for its channel.
const LONGER_THAN_WAIT = 2 * Queue.CHANNEL_WAIT;

let broker;
beforeEach(() => {
  // The conversion does real file work: only timers are fake.
  jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
  broker = rabbit(core, {confirm: true});
});
afterEach(() => {
  for (const source of broker.channels) {
    source.removeAllListeners();
  }
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});
afterAll(() => {
  fs.rmSync(dir, {recursive: true, force: true});
});

// What amqplib 0.10.7 does when the broker closes one channel: 'error', then 'close'.
function brokerClosesChannel(source) {
  const err = new Error('Channel closed by server: 406 (PRECONDITION-FAILED)');
  err.code = 406;
  source.emit('error', err);
  source.emit('close');
}
async function until(check, step = 0) {
  for (let i = 0; i < 1000 && !check(); i++) {
    await new Promise(resolve => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(step);
  }
  expect(check()).toBe(true);
}
function responses() {
  return broker.channels.flatMap(source => source.sendToQueue.mock.calls).filter(([name]) => name === RESPONSE_QUEUE);
}
// Starts the converter's queue: task, response and task-receive channels.
async function startConverter() {
  converter.run();
  await until(() => broker.consumers.size === 1);
  const [, response, receive] = broker.channels;
  return {response, receive};
}
function deliverTask(receive, id) {
  // A conversion with no source: it ends with an error response, without x2t.
  const data = {ctx: {tenant: 'localhost', docId: id}, cmd: {c: 'conv', id, format: 'docx', outputformat: 65}};
  const message = {content: Buffer.from(JSON.stringify(data)), fields: {}, properties: {headers: {}}};
  broker.consumers.get(receive)(message);
  return message;
}
const isSettled = receive => () => receive.ack.mock.calls.length + receive.nack.mock.calls.length > 0;

describe('converter ackTask', () => {
  test('the response is confirmed before the task is acknowledged', async () => {
    const {response, receive} = await startConverter();
    const message = deliverTask(receive, 'ack-baseline');
    await until(isSettled(receive));
    expect(response.sendToQueue).toHaveBeenCalledTimes(1);
    expect(receive.ack).toHaveBeenCalledWith(message);
    expect(response.sendToQueue.mock.invocationCallOrder[0]).toBeLessThan(receive.ack.mock.invocationCallOrder[0]);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('a response channel opened again in time gets the response, then the task is acknowledged', async () => {
    const {response, receive} = await startConverter();
    brokerClosesChannel(response);
    const message = deliverTask(receive, 'ack-reopen');
    await until(isSettled(receive), 100);
    const replacement = broker.channels[3];
    expect(replacement).toBeDefined();
    expect(response.sendToQueue).not.toHaveBeenCalled();
    expect(replacement.sendToQueue).toHaveBeenCalledTimes(1);
    expect(receive.ack).toHaveBeenCalledWith(message);
    expect(receive.nack).not.toHaveBeenCalled();
  });

  test('a response channel that does not come back: the task goes back to the broker', async () => {
    const {response, receive} = await startConverter();
    core.createConfirmChannelPromise.mockImplementation(() => new Promise(() => {}));
    brokerClosesChannel(response);
    let nackAt;
    receive.nack.mockImplementation(() => {
      nackAt = Date.now();
    });
    const start = Date.now();
    const message = deliverTask(receive, 'ack-lost');
    await until(isSettled(receive), 100);
    // It waited for the channel first.
    expect(nackAt - start).toBeGreaterThanOrEqual(Queue.CHANNEL_WAIT);
    await jest.advanceTimersByTimeAsync(LONGER_THAN_WAIT);
    expect(responses()).toHaveLength(0);
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledTimes(1);
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });

  test('a response the broker does not confirm: the task goes back to the broker', async () => {
    const {response, receive} = await startConverter();
    response.sendToQueue.mockImplementation((_queue, _content, _options, callback) => callback(new Error('channel closed')));
    const message = deliverTask(receive, 'ack-unconfirmed');
    await until(isSettled(receive));
    expect(receive.ack).not.toHaveBeenCalled();
    expect(receive.nack).toHaveBeenCalledWith(message, false, true);
  });
});
