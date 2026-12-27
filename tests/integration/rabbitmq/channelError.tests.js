/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';
const {afterEach, beforeEach, expect, test} = require('@jest/globals');
const {randomUUID} = require('node:crypto');

// Never fall back to the developer's configured broker.
if (!process.env.EO_RABBITMQ_TEST_URL) {
  throw new Error('Run npm run test:rabbitmq to create a disposable RabbitMQ instance');
}
process.env.NODE_CONFIG = JSON.stringify({
  queue: {type: 'rabbitmq'},
  rabbitmq: {url: process.env.EO_RABBITMQ_TEST_URL}
});
const Queue = require('../../../Common/sources/taskqueueRabbitMQ');
const core = require('../../../Common/sources/rabbitMQCore');
const config = require('../../../Common/node_modules/config');

const responseName = config.get('rabbitmq.queueconvertresponse.name');
const deadName = config.get('rabbitmq.queueconvertdead.name');
let queue;
let signals;

// Install before publishing so even immediate deliveries are observed.
function next(emitter, event) {
  let listener;
  let timer;
  const dispose = () => {
    clearTimeout(timer);
    emitter.removeListener(event, listener);
  };
  const result = new Promise((resolve, reject) => {
    listener = (...args) => {
      dispose();
      resolve(args);
    };
    emitter.once(event, listener);
    timer = setTimeout(() => {
      dispose();
      reject(new Error(`Timed out waiting for ${event}`));
    }, 10000);
  });
  result.catch(() => {});
  signals.push(dispose);
  return result;
}

function rpc(channel, method, ...args) {
  return new Promise((resolve, reject) => {
    channel[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

// Waits until the field holds an open channel other than `old`.
async function reopened(field, old) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const current = queue[field];
    if (current && current !== old && !current.isClosed) {
      return current;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`${field} was not opened again`);
}

beforeEach(async () => {
  signals = [];
  queue = new Queue();
  await queue.initPromise(false, true, false, true, true, true);
  // Barrier after production's asynchronous dead-letter binding.
  await rpc(queue.channelConvertDead, 'checkQueue', deadName);
}, 15000);

afterEach(async () => {
  signals.forEach(dispose => dispose());
  queue.removeAllListeners();
  queue.isClose = true;
  // Closing the connection closes all channels, including unacknowledged consumers.
  if (queue.connection && !queue.connection.connection.stream.destroyed) {
    await core.closePromise(queue.connection).catch(() => {});
  }
  // The runner removes the whole dedicated container/vhost, even on assertion failure.
});

test('the broker closing one channel leaves the connection and the deliveries of the others alone', async () => {
  const connection = queue.connection;
  let closed = false;
  connection.on('close', () => {
    closed = true;
  });
  const first = next(queue, 'response');
  await queue.addResponse({id: randomUUID()}, true);
  const [, ack, isLive] = await first;

  // A real channel close by the broker: 404 NOT_FOUND on the dead-letter channel.
  const old = queue.channelConvertDead;
  await expect(rpc(old, 'checkQueue', `missing-${randomUUID()}`)).rejects.toThrow(/404/);
  expect(old.isClosed).toBe(true);

  // Before the fix, the channel's 'error' closed the whole connection, and the
  // response in flight was requeued and delivered again.
  let deliveredAgain = 0;
  const count = () => {
    deliveredAgain++;
  };
  queue.on('response', count);
  signals.push(() => queue.removeListener('response', count));
  const replacement = await reopened('channelConvertDead', old);
  expect(closed).toBe(false);
  expect(queue.connection).toBe(connection);
  expect(isLive()).toBe(true);
  ack();
  await rpc(queue.channelConvertResponseReceive, 'checkQueue', responseName);
  // A requeued response comes back within the reconnect time; wait as long again.
  await new Promise(resolve => setTimeout(resolve, core.RECONNECT_TIMEOUT));
  expect(deliveredAgain).toBe(0);
  const status = await rpc(queue.channelConvertResponseReceive, 'checkQueue', responseName);
  expect(status.messageCount).toBe(0);

  // The dead-letter channel consumes again.
  const dead = next(queue, 'dead');
  await queue.addDelayed({retry: randomUUID()}, 100, true);
  const [, deadAck, , deadLive] = await dead;
  expect(deadLive()).toBe(true);
  deadAck();
  await rpc(replacement, 'checkQueue', deadName);
}, 30000);

test('a consumer channel closed by the broker is opened again, and its delivery comes back on it', async () => {
  const connection = queue.connection;
  const payload = {id: randomUUID()};
  const first = next(queue, 'response');
  await queue.addResponse(payload, true);
  const [, staleAck, staleLive] = await first;

  // A real channel close by the broker: 406 PRECONDITION_FAILED, unknown
  // delivery tag (what a late ack after a requeue used to cause).
  const old = queue.channelConvertResponseReceive;
  const closedByBroker = new Promise(resolve => old.once('close', resolve));
  old.ack({fields: {deliveryTag: 999999}});
  await closedByBroker;

  const [data, ack, isLive] = await next(queue, 'response');
  expect(JSON.parse(data)).toEqual(payload);
  expect(queue.connection).toBe(connection);
  expect(queue.channelConvertResponseReceive).not.toBe(old);
  expect(staleLive()).toBe(false);
  expect(isLive()).toBe(true);
  // The old callback settles nothing, and does not close the new channel.
  staleAck();
  ack();
  const status = await rpc(queue.channelConvertResponseReceive, 'checkQueue', responseName);
  expect(status.messageCount).toBe(0);
  expect(queue.channelConvertResponseReceive.isClosed).not.toBe(true);
}, 30000);

test('a broker cancellation restores the consumer without reconnecting', async () => {
  const connection = queue.connection;
  const old = queue.channelConvertResponseReceive;
  // Deleting the queue sends basic.cancel without closing its consumer channel.
  await rpc(queue.channelConvertResponse, 'deleteQueue', responseName, {});
  const replacement = await reopened('channelConvertResponseReceive', old);
  expect(queue.connection).toBe(connection);
  expect(old.isClosed).toBe(true);

  const payload = {id: randomUUID()};
  const response = next(queue, 'response');
  await queue.addResponse(payload, true);
  const [data, ack] = await response;
  expect(JSON.parse(data)).toEqual(payload);
  ack();
  const status = await rpc(replacement, 'checkQueue', responseName);
  expect(status.consumerCount).toBe(1);
}, 30000);
