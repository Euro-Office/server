/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';
const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const Queue = require('../../Common/sources/taskqueueRabbitMQ');
const core = require('../../Common/sources/rabbitMQCore');
const {channel, rabbit} = require('./helpers/queueBroker');

const FIELDS = [
  'channelConvertTask',
  'channelConvertResponse',
  'channelConvertTaskReceive',
  'channelConvertResponseReceive',
  'channelDelayed',
  'channelConvertDead'
];

let queue;
let broker;
beforeEach(() => {
  jest.useFakeTimers();
  broker = rabbit(core);
  queue = new Queue();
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

// What amqplib 0.10.7 does when the broker closes one channel (channel.js,
// ChannelClose): 'error' first, then 'close'.  The connection stays up.
function brokerClosesChannel(source) {
  const err = new Error('Channel closed by server: 406 (PRECONDITION-FAILED) with message "delivery acknowledgement on channel 1 timed out"');
  err.code = 406;
  source.emit('error', err);
  source.emit('close');
}
// What amqplib does when the connection is lost: every channel closes, then
// the connection emits 'close' (connection.js toClosed).
function connectionLost() {
  for (const field of FIELDS) {
    queue[field]?.emit('close');
  }
  broker.disconnect();
}
function initAll() {
  return queue.initPromise(true, true, true, true, true, true);
}
function snapshot() {
  return Object.fromEntries(FIELDS.map(field => [field, queue[field]]));
}

describe('RabbitMQ channel closed by the broker', () => {
  test.each(FIELDS)('an error on %s does not close the connection', async field => {
    await initAll();
    const before = snapshot();
    // Without a listener, this throws, and amqplib closes the whole connection.
    expect(() => brokerClosesChannel(queue[field])).not.toThrow();
    expect(broker.connections[0].close).not.toHaveBeenCalled();
    for (const other of FIELDS.filter(name => name !== field)) {
      expect(queue[other]).toBe(before[other]);
    }
  });

  test.each(FIELDS)('%s is opened again alone, on the same connection', async field => {
    await initAll();
    const before = snapshot();
    const created = broker.channels.length;
    brokerClosesChannel(before[field]);
    expect(queue[field]).toBeNull();

    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(broker.channels).toHaveLength(created + 1);
    const replacement = broker.channels[created];
    expect(queue[field]).toBe(replacement);
    expect(queue.connection).toBe(broker.connections[0]);
    expect(broker.connections).toHaveLength(1);
    expect(broker.connections[0].close).not.toHaveBeenCalled();
    for (const other of FIELDS.filter(name => name !== field)) {
      expect(queue[other]).toBe(before[other]);
    }
  });

  test.each(['channelConvertTaskReceive', 'channelConvertResponseReceive', 'channelConvertDead'])(
    'a broker cancellation on %s restores just that consumer',
    async field => {
      await initAll();
      const old = queue[field];
      old.close = jest.fn(() => old.emit('close'));
      const consumes = core.consumePromise.mock.calls.length;

      broker.consumers.get(old)(null);
      await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);

      expect(old.close).toHaveBeenCalledTimes(1);
      expect(queue[field]).not.toBe(old);
      expect(broker.consumers.has(queue[field])).toBe(true);
      expect(core.consumePromise.mock.calls.length).toBe(consumes + 1);
      expect(broker.connections[0].close).not.toHaveBeenCalled();
    }
  );

  test('a consumer cancellation while the connection is closing does not throw', async () => {
    await initAll();
    const source = queue.channelConvertTaskReceive;
    source.close = jest.fn(() => {
      throw new Error('Connection closing');
    });

    expect(() => broker.consumers.get(source)(null)).not.toThrow();
    expect(source.close).toHaveBeenCalledTimes(1);
  });

  test('a cancellation on a replaced channel leaves the new consumer alone', async () => {
    await initAll();
    const old = queue.channelConvertResponseReceive;
    old.close = jest.fn();
    brokerClosesChannel(old);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    const replacement = queue.channelConvertResponseReceive;

    broker.consumers.get(old)(null);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);

    expect(old.close).not.toHaveBeenCalled();
    expect(queue.channelConvertResponseReceive).toBe(replacement);
  });

  test('a consumer channel opened again consumes again, with its prefetch and queue', async () => {
    await initAll();
    const old = queue.channelConvertTaskReceive;
    const consumes = core.consumePromise.mock.calls.length;
    brokerClosesChannel(old);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    const replacement = queue.channelConvertTaskReceive;
    expect(replacement.prefetch).toHaveBeenCalledWith(1);
    expect(core.consumePromise.mock.calls.length).toBe(consumes + 1);
    expect(core.consumePromise.mock.calls[consumes][0]).toBe(replacement);
    // The queue is declared again: it may have been the reason for the close.
    expect(core.assertQueuePromise.mock.calls.some(([source]) => source === replacement)).toBe(true);
  });

  test('the dead-letter channel binds and consumes again; the health check fails only while it is closed', async () => {
    await initAll();
    jest.spyOn(core, 'assertExchangePromise').mockResolvedValue('exchange');
    expect(await queue.healthCheck()).toBe(true);
    brokerClosesChannel(queue.channelConvertDead);
    expect(await queue.healthCheck()).toBe(false);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(queue.channelConvertDead.bindQueue).toHaveBeenCalledTimes(1);
    expect(broker.consumers.has(queue.channelConvertDead)).toBe(true);
    expect(await queue.healthCheck()).toBe(true);
  });
});

describe('deliveries of a closed channel', () => {
  test('a conversion that outlives its channel does not acknowledge on the new one', async () => {
    await initAll();
    const old = queue.channelConvertTaskReceive;
    let ack;
    queue.on('task', (_data, callback) => {
      ack = callback;
    });
    broker.deliver(old);
    const staleAck = ack;
    brokerClosesChannel(old);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    const replacement = queue.channelConvertTaskReceive;
    expect(replacement).not.toBe(old);

    // The broker requeued it: an ack here would be an unknown delivery tag,
    // and the broker would close the new channel too.
    staleAck();
    expect(old.ack).not.toHaveBeenCalled();
    expect(replacement.ack).not.toHaveBeenCalled();

    const message = broker.deliver(replacement);
    ack();
    expect(replacement.ack).toHaveBeenCalledTimes(1);
    expect(replacement.ack).toHaveBeenCalledWith(message);
  });

  // After closeForReconnect, amqplib throws on every send until the broker
  // confirms the close, while the channels have not emitted 'close' yet.
  test.each([
    ['task', 'channelConvertTaskReceive', 1, 'ack'],
    ['task', 'channelConvertTaskReceive', 2, 'nack'],
    ['response', 'channelConvertResponseReceive', 1, 'ack'],
    ['dead', 'channelConvertDead', 1, 'ack'],
    ['dead', 'channelConvertDead', 2, 'nack']
  ])('a %s %s while the connection is closing does not throw', async (event, field, index, method) => {
    await initAll();
    let settle;
    queue.on(event, (...args) => {
      settle = args[index];
    });
    const source = queue[field];
    source[method].mockImplementation(() => {
      throw new Error('Connection closing');
    });
    broker.deliver(source);
    await jest.advanceTimersByTimeAsync(0);
    expect(() => settle()).not.toThrow();
    expect(source[method]).toHaveBeenCalledTimes(1);
  });

  test('a conversion acknowledges on its own channel while it is live', async () => {
    await initAll();
    let ack;
    queue.on('task', (_data, callback) => {
      ack = callback;
    });
    const message = broker.deliver(queue.channelConvertTaskReceive);
    ack();
    expect(queue.channelConvertTaskReceive.ack).toHaveBeenCalledWith(message);
  });

  test('a response in flight on another channel stays live and is acknowledged once', async () => {
    await initAll();
    let ack;
    let isLive;
    queue.on('response', (_data, callback, live) => {
      ack = callback;
      isLive = live;
    });
    const source = queue.channelConvertResponseReceive;
    const message = broker.deliver(source);
    brokerClosesChannel(queue.channelConvertTaskReceive);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(isLive()).toBe(true);
    ack();
    expect(source.ack).toHaveBeenCalledTimes(1);
    expect(source.ack).toHaveBeenCalledWith(message);
  });
});

describe('publishing while a channel is closed', () => {
  test('a task is kept and sent on the channel that replaces it', async () => {
    await initAll();
    const old = queue.channelConvertTask;
    brokerClosesChannel(old);
    await queue.addTask({setVisibilityTimeout() {}, setQueuedAt() {}}, 2);
    expect(old.sendToQueue).not.toHaveBeenCalled();
    expect(queue.addTaskStore).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(queue.addTaskStore).toHaveLength(0);
    expect(queue.channelConvertTask.sendToQueue).toHaveBeenCalledTimes(1);
  });

  test('a delayed retry is kept and sent on the channel that replaces it', async () => {
    await initAll();
    brokerClosesChannel(queue.channelDelayed);
    await queue.addDelayed({retry: 1}, 1000);
    expect(queue.addDelayedStore).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(queue.addDelayedStore).toHaveLength(0);
    expect(queue.channelDelayed.sendToQueue).toHaveBeenCalledTimes(1);
  });

  test('a confirmed delayed retry fails at once instead of waiting', async () => {
    await initAll();
    brokerClosesChannel(queue.channelDelayed);
    await expect(queue.addDelayed({retry: 1}, 1000, true)).rejects.toThrow('Delayed-task channel is unavailable');
  });

  test('a stored task waits for its own channel when another one is opened again', async () => {
    await initAll();
    brokerClosesChannel(queue.channelConvertTask);
    await queue.addTask({setVisibilityTimeout() {}, setQueuedAt() {}}, 2);
    brokerClosesChannel(queue.channelDelayed);
    core.createConfirmChannelPromise.mockRejectedValueOnce(new Error('test: channel limit'));
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    // The task channel failed to open, the delayed one opened: the task is
    // still kept, and no send went to a missing channel.  The one close is the
    // reconnect asked for by the failed task channel; a send to the missing
    // channel would fail the delayed reopen and ask for a second one.
    expect(queue.channelDelayed).not.toBeNull();
    expect(queue.addTaskStore).toHaveLength(1);
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
  });
});

describe('when a channel is not opened again alone', () => {
  test('a failed reopen closes the connection, so the reconnect opens every channel', async () => {
    await initAll();
    core.createChannelPromise.mockRejectedValueOnce(new Error('test: channel limit'));
    brokerClosesChannel(queue.channelConvertResponseReceive);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
  });

  test('a reopen whose setup fails closes the connection once', async () => {
    await initAll();
    const created = broker.channels.length;
    core.assertQueuePromise.mockImplementationOnce(async source => {
      // The broker refuses the declaration and closes the new channel.
      brokerClosesChannel(source);
      throw new Error('test: PRECONDITION_FAILED');
    });
    brokerClosesChannel(queue.channelConvertTask);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT * 5);
    expect(broker.channels).toHaveLength(created + 1);
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
  });

  // amqplib can handle the setup's last reply and a channel close from the
  // same read: the close comes first, then the setup step resolves.
  function closeWithLastSetupReply() {
    core.assertQueuePromise.mockImplementationOnce(async (source, name) => {
      brokerClosesChannel(source);
      return name;
    });
  }

  test('a reopen whose channel closes with its last setup reply closes the connection once', async () => {
    await initAll();
    const created = broker.channels.length;
    closeWithLastSetupReply();
    brokerClosesChannel(queue.channelConvertTask);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT * 5);
    // Not left closed for good: the full reconnect opens every channel again.
    expect(broker.channels).toHaveLength(created + 1);
    expect(queue.channelConvertTask).toBeNull();
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
  });

  test('a channel that closes with its last setup reply while the connection starts fails the start and reconnects', async () => {
    closeWithLastSetupReply();
    await expect(initAll()).rejects.toThrow('channel channelConvertTask closed during its setup');
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
  });

  test('a reopen does not keep a channel whose connection was lost in the same read', async () => {
    await initAll();
    brokerClosesChannel(queue.channelConvertTask);
    // The broker stays down.
    core.connetPromise.mockImplementation(() => new Promise(() => {}));
    // amqplib handles the reply that opens the channel and the connection
    // close together: the channel is closed before the reopen resumes.
    core.createConfirmChannelPromise.mockImplementationOnce(async () => {
      connectionLost();
      const closed = channel();
      closed.sendToQueue.mockImplementation(() => {
        throw new Error('Channel closed');
      });
      return closed;
    });
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT);
    expect(queue.channelConvertTask).toBeNull();
    // During the outage a task is kept, to be sent after the reconnect.
    await jest.advanceTimersByTimeAsync(60000);
    await queue.addTask({setVisibilityTimeout() {}, setQueuedAt() {}}, 2);
    expect(queue.addTaskStore).toHaveLength(1);
  });

  test('a lost connection reconnects once and does not open channels one by one', async () => {
    await initAll();
    const created = broker.channels.length;
    connectionLost();
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT * 3);
    // Exactly one new set of channels, from the reconnect.
    expect(broker.connections).toHaveLength(2);
    expect(broker.channels).toHaveLength(created * 2);
    expect(queue.connection).toBe(broker.connections[1]);
    for (const field of FIELDS) {
      expect(broker.channels.indexOf(queue[field])).toBeGreaterThanOrEqual(created);
    }
  });

  test('a queue being closed does not open its channels again', async () => {
    await initAll();
    const created = broker.channels.length;
    queue.isClose = true;
    brokerClosesChannel(queue.channelConvertResponseReceive);
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT * 3);
    expect(broker.channels).toHaveLength(created);
    expect(broker.connections[0].close).not.toHaveBeenCalled();
  });

  test('a channel that fails while the connection starts fails the start and reconnects, as before', async () => {
    core.assertQueuePromise.mockImplementationOnce(async source => {
      brokerClosesChannel(source);
      throw new Error('test: PRECONDITION_FAILED');
    });
    await expect(initAll()).rejects.toThrow('PRECONDITION_FAILED');
    expect(broker.connections[0].close).toHaveBeenCalledTimes(1);
    // No reopen of that one channel on top of the reconnect.
    const created = broker.channels.length;
    await jest.advanceTimersByTimeAsync(core.RECONNECT_TIMEOUT * 3);
    expect(broker.channels).toHaveLength(created);
  });
});
