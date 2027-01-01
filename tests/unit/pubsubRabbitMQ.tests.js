// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {afterEach, beforeEach, expect, jest, test} = require('@jest/globals');
const core = require('../../Common/sources/rabbitMQCore');
const PubsubRabbitMQ = require('../../DocService/sources/pubsubRabbitMQ');
const {rabbit} = require('./helpers/queueBroker');

let broker;
let pubsub;
beforeEach(async () => {
  jest.useFakeTimers();
  broker = rabbit(core);
  pubsub = new PubsubRabbitMQ();
  await pubsub.initPromise();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('broker cancellation reconnects without acknowledging a null delivery', async () => {
  const old = pubsub.channelReceive;
  const onMessage = jest.fn();
  pubsub.on('message', onMessage);
  pubsub.connection.close.mockImplementation(callback => {
    callback();
    broker.disconnect();
  });

  broker.consumers.get(old)(null);
  expect(old.ack).not.toHaveBeenCalled();
  expect(onMessage).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);

  const replacement = pubsub.channelReceive;
  expect(replacement).not.toBe(old);
  const message = broker.deliver(replacement, 'after reconnect');
  expect(onMessage).toHaveBeenCalledWith('after reconnect');
  expect(replacement.ack).toHaveBeenCalledWith(message);
});

test('a late cancellation on the previous connection leaves its replacement alone', async () => {
  const old = pubsub.channelReceive;
  broker.disconnect();
  await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);

  broker.consumers.get(old)(null);
  expect(pubsub.connection.close).not.toHaveBeenCalled();
  expect(pubsub.channelReceive.ack).not.toHaveBeenCalled();
});
