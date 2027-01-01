/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * This program is a free software product. You can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License (AGPL)
 * version 3 as published by the Free Software Foundation, together with the
 * additional terms provided in the LICENSE file.
 *
 * This program is distributed WITHOUT ANY WARRANTY; without even the implied
 * warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. For
 * details, see the GNU AGPL at: https://www.gnu.org/licenses/agpl-3.0.html
 *
 * You can contact Ascensio System SIA by email at info@onlyoffice.com
 * or by postal mail at 20A-6 Ernesta Birznieka-Upisha Street, Riga,
 * LV-1050, Latvia, European Union.
 *
 * The interactive user interfaces in modified versions of the Program
 * are required to display Appropriate Legal Notices in accordance with
 * Section 5 of the GNU AGPL version 3.
 *
 * No trademark rights are granted under this License.
 *
 * All non-code elements of the Product, including illustrations,
 * icon sets, and technical writing content, are licensed under the
 * Creative Commons Attribution-ShareAlike 4.0 International License:
 * https://creativecommons.org/licenses/by-sa/4.0/legalcode
 *
 * This license applies only to such non-code elements and does not
 * modify or replace the licensing terms applicable to the Program's
 * source code, which remains licensed under the GNU Affero General
 * Public License v3.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */

'use strict';
const config = require('config');
const events = require('events');
const util = require('util');
const co = require('co');
const utils = require('./utils');
const constants = require('./constants');
const rabbitMQCore = require('./rabbitMQCore');
const activeMQCore = require('./activeMQCore');
const commonDefines = require('./commondefines');
const operationContext = require('./operationContext');

const cfgMaxRedeliveredCount = config.get('FileConverter.converter.maxRedeliveredCount');
const cfgQueueType = config.get('queue.type');
const cfgVisibilityTimeout = config.get('queue.visibilityTimeout');
const cfgQueueRetentionPeriod = config.get('queue.retentionPeriod');
const cfgRabbitQueueConvertTask = config.util.cloneDeep(config.get('rabbitmq.queueconverttask'));
const cfgRabbitQueueConvertResponse = config.util.cloneDeep(config.get('rabbitmq.queueconvertresponse'));
const cfgRabbitExchangeConvertDead = config.util.cloneDeep(config.get('rabbitmq.exchangeconvertdead'));
const cfgRabbitQueueConvertDead = config.util.cloneDeep(config.get('rabbitmq.queueconvertdead'));
const cfgRabbitQueueDelayed = config.util.cloneDeep(config.get('rabbitmq.queuedelayed'));
const cfgActiveQueueConvertTask = constants.ACTIVEMQ_QUEUE_PREFIX + config.get('activemq.queueconverttask');
const cfgActiveQueueConvertResponse = constants.ACTIVEMQ_QUEUE_PREFIX + config.get('activemq.queueconvertresponse');
const cfgActiveQueueConvertDead = constants.ACTIVEMQ_QUEUE_PREFIX + config.get('activemq.queueconvertdead');
const cfgActiveQueueDelayed = constants.ACTIVEMQ_QUEUE_PREFIX + config.get('activemq.queuedelayed');

function initRabbit(taskqueue, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, callback) {
  return co(function* () {
    let e = null;
    let conn = null;
    let connectionLost = false;
    const isConnectionInUse = () => !connectionLost && !taskqueue.isClose && taskqueue.connection === conn;
    // amqplib delivers null on basic.cancel. Close just this channel so its
    // close handler declares the queue and registers the consumer again.
    function closeCancelledConsumer(field, channel) {
      if (isConnectionInUse()) {
        settleOnChannel(taskqueue, field, channel, () => {
          operationContext.global.logger.warn('[AMQP] consumer cancelled on %s', field);
          channel.close();
        });
      }
    }
    try {
      conn = yield rabbitMQCore.connetPromise(() => {
        connectionLost = true;
        clear(taskqueue);
        if (!taskqueue.isClose) {
          setTimeout(() => {
            init(taskqueue, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, null);
          }, rabbitMQCore.RECONNECT_TIMEOUT);
        }
      });
      taskqueue.connection = conn;
      const optionsTaskQueueDefault = {
        messageTtl: cfgQueueRetentionPeriod * 1000,
        deadLetterExchange: cfgRabbitExchangeConvertDead.name
      };
      const optionsTaskQueue = rabbitMQCore.filterQueueOptions(
        {...optionsTaskQueueDefault, ...cfgRabbitQueueConvertTask.options},
        cfgRabbitQueueConvertTask.name
      );
      const optionsResponseQueue = rabbitMQCore.filterQueueOptions({...cfgRabbitQueueConvertResponse.options}, cfgRabbitQueueConvertResponse.name);
      const optionsReceive = {noAck: false};
      // How to set up each channel once it is created.  At connect, a queue that
      // an earlier channel declared is not declared again.
      const setups = [];
      if (isAddTask) {
        setups.push({
          field: 'channelConvertTask',
          confirm: true,
          *setup(channel) {
            yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueConvertTask.name, optionsTaskQueue);
          }
        });
      }
      if (isAddResponse) {
        setups.push({
          field: 'channelConvertResponse',
          confirm: true,
          *setup(channel) {
            yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueConvertResponse.name, optionsResponseQueue);
          }
        });
      }
      if (isAddTaskReceive) {
        setups.push({
          field: 'channelConvertTaskReceive',
          confirm: false,
          *setup(channel, isReopen) {
            channel.prefetch(1);
            if (isReopen || !isAddTask) {
              yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueConvertTask.name, optionsTaskQueue);
            }
            yield rabbitMQCore.consumePromise(
              channel,
              cfgRabbitQueueConvertTask.name,
              message => {
                if (!message) {
                  closeCancelledConsumer('channelConvertTaskReceive', channel);
                  return;
                }
                co(function* () {
                  // Settle only on the channel that delivered the message: a
                  // conversion can outlive its channel, and an unknown delivery
                  // tag would close the channel that replaced it.
                  const ack = function () {
                    settleOnChannel(taskqueue, 'channelConvertTaskReceive', channel, () => channel.ack(message));
                  };
                  // Gives the task back to the broker, which delivers it again:
                  // used when its result could not be sent.
                  const nack = function () {
                    settleOnChannel(taskqueue, 'channelConvertTaskReceive', channel, () => channel.nack(message, false, true));
                  };
                  const redelivered = yield* pushBackRedeliveredRabbit(taskqueue, message, ack, nack);
                  if (!redelivered) {
                    taskqueue.emit('task', message.content.toString(), ack, nack);
                  }
                });
              },
              optionsReceive
            );
          }
        });
      }
      if (isAddResponseReceive) {
        setups.push({
          field: 'channelConvertResponseReceive',
          confirm: false,
          *setup(channel, isReopen) {
            if (isReopen || !isAddResponse) {
              yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueConvertResponse.name, optionsResponseQueue);
            }
            yield rabbitMQCore.consumePromise(
              channel,
              cfgRabbitQueueConvertResponse.name,
              message => {
                if (message) {
                  // Settle only on the channel that delivered the message.  A final save
                  // can take long enough for a reconnect: the broker has then requeued
                  // the message, and an unknown delivery tag would close the new channel.
                  const isLive = () => isLiveChannel(taskqueue, 'channelConvertResponseReceive', channel);
                  taskqueue.emit(
                    'response',
                    message.content.toString(),
                    () => {
                      settleOnChannel(taskqueue, 'channelConvertResponseReceive', channel, () => channel.ack(message));
                    },
                    isLive
                  );
                } else {
                  closeCancelledConsumer('channelConvertResponseReceive', channel);
                }
              },
              optionsReceive
            );
          }
        });
      }
      if (isAddDelayed) {
        const optionsDelayedQueueDefault = {
          deadLetterExchange: cfgRabbitExchangeConvertDead.name
        };
        const optionsDelayedQueue = rabbitMQCore.filterQueueOptions(
          {...optionsDelayedQueueDefault, ...cfgRabbitQueueDelayed.options},
          cfgRabbitQueueDelayed.name
        );
        setups.push({
          field: 'channelDelayed',
          confirm: true,
          *setup(channel) {
            yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueDelayed.name, optionsDelayedQueue);
          }
        });
      }
      if (isEmitDead) {
        setups.push({
          field: 'channelConvertDead',
          confirm: false,
          *setup(channel) {
            yield rabbitMQCore.assertExchangePromise(channel, cfgRabbitExchangeConvertDead.name, 'fanout', cfgRabbitExchangeConvertDead.options);
            const filteredDeadOptions = rabbitMQCore.filterQueueOptions({...cfgRabbitQueueConvertDead.options}, cfgRabbitQueueConvertDead.name);
            const queue = yield rabbitMQCore.assertQueuePromise(channel, cfgRabbitQueueConvertDead.name, filteredDeadOptions);

            channel.bindQueue(queue, cfgRabbitExchangeConvertDead.name, '');
            yield rabbitMQCore.consumePromise(
              channel,
              queue,
              message => {
                if (null != taskqueue.channelConvertDead) {
                  if (message) {
                    // Settle only on the channel that delivered the message (see the
                    // response consumer).
                    const isLive = () => isLiveChannel(taskqueue, 'channelConvertDead', channel);
                    taskqueue.emit(
                      'dead',
                      message.content.toString(),
                      () => {
                        settleOnChannel(taskqueue, 'channelConvertDead', channel, () => channel.ack(message));
                      },
                      () => {
                        settleOnChannel(taskqueue, 'channelConvertDead', channel, () => channel.nack(message, false, true));
                      },
                      isLive
                    );
                  } else {
                    closeCancelledConsumer('channelConvertDead', channel);
                  }
                }
              },
              {noAck: false}
            );
          }
        });
      }
      for (const channelSetup of setups) {
        yield* openRabbitChannel(taskqueue, conn, isConnectionInUse, channelSetup, false);
      }

      //process messages received while reconnection time
      repeat(taskqueue);
    } catch (err) {
      e = err;
      if (null != conn && isConnectionInUse()) {
        // A channel failed during its setup.  Before every channel had an
        // 'error' listener, this closed the connection and the reconnect tried
        // again; keep it that way.
        closeForReconnect(conn);
      }
    }
    if (callback) {
      callback(e);
    }
  });
}
// The broker can close one channel and keep the connection, for example when
// a delivery stays unacknowledged longer than its consumer_timeout, or after a
// channel-level protocol error.  amqplib then emits 'error' on that channel;
// without a listener the error closes the whole connection, and the broker
// requeues the unacknowledged deliveries of every channel, not only of the one
// that failed.  So every channel gets a listener, and a channel the broker
// closed is opened again on its own.  The broker already requeued that
// channel's unacknowledged deliveries; their handlers see that through
// isLiveChannel.
function* openRabbitChannel(taskqueue, conn, isConnectionInUse, channelSetup, isReopen) {
  const {field, confirm, setup} = channelSetup;
  const channel = yield confirm ? rabbitMQCore.createConfirmChannelPromise(conn) : rabbitMQCore.createChannelPromise(conn);
  // amqplib can handle the reply that opens the channel and the close of the
  // whole connection from the same read before this resumes: the channel is
  // then closed already, without a 'close' listener of ours.  Do not keep it:
  // the reconnect opens every channel again, and until then publishes are
  // kept in the stores.  A queue being closed is left as it was: it opens no
  // channel again either way.
  if (!taskqueue.isClose && !isConnectionInUse()) {
    throw new Error(`[AMQP] connection lost while channel ${field} was opened`);
  }
  let isReady = false;
  channel.on('error', err => {
    operationContext.global.logger.warn('[AMQP] channel %s error: %s', field, err?.message);
  });
  channel.on('close', () => {
    channel.isClosed = true;
    if (taskqueue[field] !== channel) {
      // Replaced, or cleared because the connection was lost.
      return;
    }
    // Until the channel is open again, tasks and delayed retries are kept in
    // the stores.  A publish with opt_requireConfirm fails instead, at once or,
    // with opt_waitForChannel, if the channel is not back within CHANNEL_WAIT.
    // The health check looks only at the dead-letter
    // channel, so a short reopen of another channel does not fail it: a
    // failed check could restart a pod that is about to recover.
    taskqueue[field] = null;
    if (isReady && isConnectionInUse()) {
      // The connection closes its channels before it emits 'close' itself, so
      // wait as long as a reconnect does, then check again.
      setTimeout(() => {
        reopenRabbitChannel(taskqueue, conn, isConnectionInUse, channelSetup);
      }, rabbitMQCore.RECONNECT_TIMEOUT);
    }
    // A channel that closes during its setup fails that setup instead (below).
  });
  // Set before the setup: a consumer can be called as soon as it is registered.
  taskqueue[field] = channel;
  yield* setup(channel, isReopen);
  // amqplib can handle the setup's last reply and a channel close from the
  // same read before the setup resumes: the close handler then ran before
  // isReady, and nothing would open the channel again.  Fail the setup, so
  // the caller falls back to a full reconnect.
  if (channel.isClosed) {
    throw new Error(`[AMQP] channel ${field} closed during its setup`);
  }
  isReady = true;
  return channel;
}
function reopenRabbitChannel(taskqueue, conn, isConnectionInUse, channelSetup) {
  const {field} = channelSetup;
  if (!isConnectionInUse() || null != taskqueue[field]) {
    return;
  }
  co(function* () {
    yield* openRabbitChannel(taskqueue, conn, isConnectionInUse, channelSetup, true);
    operationContext.global.logger.warn('[AMQP] channel %s opened again', field);
    repeat(taskqueue);
  }).catch(err => {
    if (!isConnectionInUse()) {
      return;
    }
    // Fall back to a full reconnect, which opens every channel again.
    operationContext.global.logger.error('[AMQP] channel %s could not be opened again, reconnecting: %s', field, err?.message);
    closeForReconnect(conn);
  });
}
// Closing the connection runs its 'close' handler, which reconnects and opens
// every channel again.
function closeForReconnect(conn) {
  try {
    conn.close(() => {});
  } catch (err) {
    // Already closing: its 'close' handler reconnects anyway.
    operationContext.global.logger.warn('[AMQP] close for reconnect: %s', err?.message);
  }
}
// A delivery can be settled only on the channel that delivered it, while that
// channel is open and still in use.
function isLiveChannel(taskqueue, field, channel) {
  return null != channel && !channel.isClosed && channel === taskqueue[field];
}
// Run a delivery or cancellation callback only on its original live channel.
// After closeForReconnect, amqplib throws 'Connection closing' on every send
// until the broker confirms the close, and only then emits 'close' on the
// channels, so a channel can look live and still throw.  The broker requeues
// the delivery when the connection closes, so the error is only logged: thrown
// from an ack callback, it would end the process.
function settleOnChannel(taskqueue, field, channel, settle) {
  if (!isLiveChannel(taskqueue, field, channel)) {
    return;
  }
  try {
    settle();
  } catch (err) {
    operationContext.global.logger.warn('[AMQP] channel %s: channel operation failed: %s', field, err?.message);
  }
}
// How long a publish with opt_waitForChannel waits for its channel to be
// opened again.  A channel the broker closed is opened again after
// RECONNECT_TIMEOUT.
const CHANNEL_WAIT = 5000;
const CHANNEL_WAIT_STEP = 100;
// Resolves when the channel is open, the queue is closed, or after CHANNEL_WAIT.
function waitForChannel(taskqueue, field) {
  return new Promise(resolve => {
    let steps = Math.ceil(CHANNEL_WAIT / CHANNEL_WAIT_STEP);
    const check = () => {
      if (null != taskqueue[field] || taskqueue.isClose || steps-- <= 0) {
        resolve();
      } else {
        setTimeout(check, CHANNEL_WAIT_STEP);
      }
    };
    check();
  });
}
function initActive(taskqueue, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, callback) {
  return co(function* () {
    let e = null;
    try {
      const conn = yield activeMQCore.connetPromise(() => {
        clear(taskqueue);
        if (!taskqueue.isClose) {
          setTimeout(() => {
            init(taskqueue, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, null);
          }, activeMQCore.RECONNECT_TIMEOUT);
        }
      });
      taskqueue.connection = conn;
      if (isAddTask) {
        //https://github.com/amqp/rhea/issues/251#issuecomment-535076570
        const optionsConvertTask = {
          target: {
            address: cfgActiveQueueConvertTask,
            capabilities: ['queue']
          }
        };
        taskqueue.channelConvertTask = yield activeMQCore.openSenderPromise(conn, optionsConvertTask);
        initSenderActive(taskqueue.channelConvertTask, taskqueue.channelConvertTaskData);
      }
      if (isAddResponse) {
        const optionsConvertResponse = {
          target: {
            address: cfgActiveQueueConvertResponse,
            capabilities: ['queue']
          }
        };
        taskqueue.channelConvertResponse = yield activeMQCore.openSenderPromise(conn, optionsConvertResponse);
        initSenderActive(taskqueue.channelConvertResponse, taskqueue.channelConvertResponseData);
      }
      if (isAddTaskReceive) {
        const optionsConvertTask = {
          source: {
            address: cfgActiveQueueConvertTask,
            capabilities: ['queue']
          },
          credit_window: 0,
          autoaccept: false
        };
        const receiver = yield activeMQCore.openReceiverPromise(conn, optionsConvertTask);
        //todo ?consumer.dispatchAsync=false&consumer.prefetchSize=1
        receiver.add_credit(1);
        receiver.on('message', context => {
          co(function* () {
            const ack = function () {
              context.delivery.accept();
              receiver.add_credit(1);
            };
            const redelivered = yield* pushBackRedeliveredActive(taskqueue, context, ack);
            if (!redelivered) {
              if (context) {
                taskqueue.emit('task', context.message.body, ack);
              }
            }
          });
        });
        taskqueue.channelConvertTaskReceive = receiver;
      }
      if (isAddResponseReceive) {
        const optionsConvertResponse = {
          source: {
            address: cfgActiveQueueConvertResponse,
            capabilities: ['queue']
          },
          credit_window: 0,
          autoaccept: false
        };
        const receiver = yield activeMQCore.openReceiverPromise(conn, optionsConvertResponse);
        //todo ?consumer.dispatchAsync=false&consumer.prefetchSize=1
        receiver.add_credit(1);
        // Up to ACTIVE_RESPONSE_WINDOW responses are processed at once, so that a
        // final save holding its delivery for its retry window (receiveTask) does
        // not stop the others, while a backlog after an outage is not taken all
        // at once.
        let unsettled = 0;
        receiver.on('message', context => {
          if (context) {
            if (++unsettled < ACTIVE_RESPONSE_WINDOW) {
              receiver.add_credit(1);
            }
            const isLive = () => receiver === taskqueue.channelConvertResponseReceive;
            taskqueue.emit(
              'response',
              context.message.body,
              () => {
                // Settle and restore credit only on the live delivering link.
                if (isLive()) {
                  if (unsettled-- >= ACTIVE_RESPONSE_WINDOW) {
                    receiver.add_credit(1);
                  }
                  context.delivery.accept();
                }
              },
              isLive
            );
          }
        });
        taskqueue.channelConvertResponseReceive = receiver;
      }
      if (isAddDelayed) {
        const optionsDelayed = {
          target: {
            address: cfgActiveQueueDelayed,
            capabilities: ['queue']
          }
        };
        taskqueue.channelDelayed = yield activeMQCore.openSenderPromise(conn, optionsDelayed);
        initSenderActive(taskqueue.channelDelayed, taskqueue.channelDelayedData);
      }
      if (isEmitDead) {
        const optionsConvertDead = {
          source: {
            address: cfgActiveQueueConvertDead,
            capabilities: ['queue']
          },
          credit_window: 0,
          autoaccept: false
        };
        const receiver = yield activeMQCore.openReceiverPromise(conn, optionsConvertDead);
        //todo ?consumer.dispatchAsync=false&consumer.prefetchSize=1
        receiver.add_credit(1);
        receiver.on('message', context => {
          if (context) {
            const isLive = () => receiver === taskqueue.channelConvertDead;
            taskqueue.emit(
              'dead',
              context.message.body,
              () => {
                if (isLive()) {
                  context.delivery.accept();
                  receiver.add_credit(1);
                }
              },
              () => {
                if (isLive()) {
                  context.delivery.release();
                  receiver.add_credit(1);
                }
              },
              isLive
            );
          }
        });
        taskqueue.channelConvertDead = receiver;
      }

      //process messages received while reconnection time
      repeat(taskqueue);
    } catch (err) {
      e = err;
    }
    if (callback) {
      callback(e);
    }
  });
}
function clear(taskqueue) {
  taskqueue.channelConvertTask = null;
  taskqueue.channelConvertTaskReceive = null;
  taskqueue.channelConvertDead = null;
  taskqueue.channelConvertResponse = null;
  taskqueue.channelConvertResponseReceive = null;
  taskqueue.channelDelayed = null;
  //todo clear all listeners
  // Fail the publishes still waiting for the broker (ActiveMQ): they will never
  // be settled on the lost link, and their callers must not wait forever.
  for (const pending of [taskqueue.channelConvertTaskData, taskqueue.channelConvertResponseData, taskqueue.channelDelayedData]) {
    for (const id in pending || {}) {
      const callback = pending[id];
      delete pending[id];
      callback(new Error('[AMQP] connection lost before the message was settled'));
    }
  }
  taskqueue.channelConvertTaskData = {};
  taskqueue.channelConvertResponseData = {};
  taskqueue.channelDelayedData = {};
}
function* pushBackRedeliveredRabbit(taskqueue, message, ack, nack) {
  if (message?.fields?.redelivered) {
    // The broker's copy is acknowledged only after the broker confirmed what
    // replaces it: the copy at the tail of the queue, or the error response.
    // If that send fails, the task goes back to the broker instead.
    let send = null;
    try {
      operationContext.global.logger.warn('checkRedelivered redelivered data=%j', message);
      //remove current task and add new into tail of queue to remove redelivered flag
      const data = message.content.toString();
      const redeliveredCount = message.properties.headers['x-redelivered-count'];
      if (!redeliveredCount || redeliveredCount < cfgMaxRedeliveredCount) {
        const headers = {...message.properties.headers, 'x-redelivered-count': redeliveredCount ? redeliveredCount + 1 : 1};
        send = () => addTaskString(taskqueue, data, message.properties.priority, undefined, headers, true, true);
      } else if (taskqueue.simulateErrorResponse) {
        const response = taskqueue.simulateErrorResponse(data);
        send = () => taskqueue.addResponse(response, true, true);
      }
    } catch (err) {
      // A task that cannot be read is dropped, as before.
      operationContext.global.logger.error('checkRedelivered error:', err);
    }
    let isSent = true;
    if (send) {
      const start = Date.now();
      try {
        yield send();
      } catch (err) {
        isSent = false;
        operationContext.global.logger.error('checkRedelivered send error, the task goes back to the broker:', err);
        // The broker delivers a nacked task again at once.  If it refuses the
        // send while the channel is up, wait as long as for a closed channel,
        // so that a task at its limit is not sent round in a tight loop.
        const left = CHANNEL_WAIT - (Date.now() - start);
        if (left > 0) {
          yield new Promise(resolve => setTimeout(resolve, left));
        }
      }
    }
    if (isSent) {
      ack();
    } else {
      nack();
    }
    return true;
  }
  return false;
}
function* pushBackRedeliveredActive(taskqueue, context, ack) {
  if (undefined !== context.message.delivery_count) {
    operationContext.global.logger.warn('checkRedelivered redelivered data=%j', context.message);
    if (context.message.delivery_count > cfgMaxRedeliveredCount) {
      try {
        if (taskqueue.simulateErrorResponse) {
          yield taskqueue.addResponse(taskqueue.simulateErrorResponse(context.message.body));
        }
      } catch (err) {
        operationContext.global.logger.error('checkRedelivered error:', err);
      } finally {
        ack();
      }
      return true;
    }
  }
  return false;
}
function repeat(taskqueue) {
  //repeat addTask because they are lost after the reconnection
  //unlike unconfirmed task will come again
  //acknowledge data after reconnect raises an exception 'PRECONDITION_FAILED - unknown delivery tag'
  //a store is kept until its own channel is open (one channel can be opened again alone)
  if (null != taskqueue.channelConvertTask) {
    for (let i = 0; i < taskqueue.addTaskStore.length; ++i) {
      const elem = taskqueue.addTaskStore[i];
      addTask(taskqueue, elem.task, elem.priority, () => {}, elem.expiration, elem.headers);
    }
    taskqueue.addTaskStore.length = 0;
  }
  if (null != taskqueue.channelDelayed) {
    for (let i = 0; i < taskqueue.addDelayedStore.length; ++i) {
      const elem = taskqueue.addDelayedStore[i];
      addDelayed(taskqueue, elem.task, elem.ttl, () => {});
    }
    taskqueue.addDelayedStore.length = 0;
  }
}
function addTaskRabbit(taskqueue, content, priority, callback, opt_expiration, opt_headers) {
  const options = {persistent: true, priority};
  if (undefined !== opt_expiration) {
    options.expiration = opt_expiration.toString();
  }
  if (undefined !== opt_headers) {
    options.headers = opt_headers;
  }
  taskqueue.channelConvertTask.sendToQueue(cfgRabbitQueueConvertTask.name, content, options, callback);
}
function addTaskActive(taskqueue, content, priority, callback, opt_expiration, _opt_headers) {
  const msg = {durable: true, priority, body: content, ttl: cfgQueueRetentionPeriod * 1000};
  if (undefined !== opt_expiration) {
    msg.ttl = opt_expiration;
  }
  const delivery = taskqueue.channelConvertTask.send(msg);
  if (delivery) {
    taskqueue.channelConvertTaskData[delivery.id] = callback;
  }
}
// opt_requireConfirm and opt_waitForChannel: as for addResponse.  Without
// opt_requireConfirm, a task is kept in memory while its channel is closed.
function addTaskString(taskqueue, task, priority, opt_expiration, opt_headers, opt_requireConfirm, opt_waitForChannel) {
  return co(function* () {
    if (opt_requireConfirm && opt_waitForChannel && null == taskqueue.channelConvertTask) {
      yield waitForChannel(taskqueue, 'channelConvertTask');
    }
    yield addTaskStringNow(taskqueue, task, priority, opt_expiration, opt_headers, opt_requireConfirm);
  });
}
function addTaskStringNow(taskqueue, task, priority, opt_expiration, opt_headers, opt_requireConfirm) {
  return new Promise((resolve, reject) => {
    const content = Buffer.from(task);
    if (null != taskqueue.channelConvertTask) {
      addTask(
        taskqueue,
        content,
        priority,
        (err, _ok) => {
          if (null != err) {
            reject(err);
          } else {
            resolve();
          }
        },
        opt_expiration,
        opt_headers
      );
    } else if (opt_requireConfirm) {
      reject(new Error('Task channel is unavailable; task was not persisted'));
    } else {
      taskqueue.addTaskStore.push({task: content, priority, expiration: opt_expiration, headers: opt_headers});
      resolve();
    }
  });
}
function addResponseRabbit(taskqueue, content, callback) {
  const options = {persistent: true};
  taskqueue.channelConvertResponse.sendToQueue(cfgRabbitQueueConvertResponse.name, content, options, callback);
}
function addResponseActive(taskqueue, content, callback) {
  const msg = {durable: true, body: content};
  const delivery = taskqueue.channelConvertResponse.send(msg);
  if (delivery) {
    taskqueue.channelConvertResponseData[delivery.id] = callback;
  } else {
    callback(new Error('[AMQP] message was not sent'));
  }
}
function closeRabbit(conn) {
  return rabbitMQCore.closePromise(conn);
}
function closeActive(conn) {
  return activeMQCore.closePromise(conn);
}
function addDelayedRabbit(taskqueue, content, ttl, callback) {
  const options = {persistent: true, expiration: ttl.toString()};
  taskqueue.channelDelayed.sendToQueue(cfgRabbitQueueDelayed.name, content, options, callback);
}
function addDelayedActive(taskqueue, content, ttl, callback) {
  const msg = {durable: true, body: content, ttl};
  const delivery = taskqueue.channelDelayed.send(msg);
  if (delivery) {
    taskqueue.channelDelayedData[delivery.id] = callback;
  } else {
    callback(new Error('[AMQP] message was not sent'));
  }
}

function healthCheckRabbit(taskqueue) {
  return co(function* () {
    if (!taskqueue.channelConvertDead) {
      return false;
    }
    const exchange = yield rabbitMQCore.assertExchangePromise(
      taskqueue.channelConvertDead,
      cfgRabbitExchangeConvertDead.name,
      'fanout',
      cfgRabbitExchangeConvertDead.options
    );
    return !!exchange;
  });
}
/**
 * Check ActiveMQ connection health without using a generator.
 * @param {TaskQueueRabbitMQ} taskqueue - Queue instance holding the connection
 * @returns {Promise<boolean>} true if connection is open
 */
function healthCheckActive(taskqueue) {
  // todo better check
  if (!taskqueue.connection) {
    return Promise.resolve(false);
  }
  return Promise.resolve(taskqueue.connection.is_open());
}

// Responses an ActiveMQ consumer processes at once.
const ACTIVE_RESPONSE_WINDOW = 16;
function initSenderActive(sender, senderData) {
  const processEvent = function (context, res) {
    const id = context?.delivery?.id;
    const callback = senderData[id];
    if (callback) {
      delete senderData[id];
      callback(res);
    }
  };

  sender.on('accepted', context => {
    processEvent(context, null);
  });
  sender.on('rejected', context => {
    const error = context.delivery?.remote_state?.error;
    processEvent(context, new Error('[AMQP] message is rejected (error=' + error + ')'));
  });
  sender.on('released', context => {
    const delivery_failed = context.delivery?.remote_state?.delivery_failed;
    const undeliverable_here = context.delivery?.remote_state?.undeliverable_here;
    const err = new Error('[AMQP] message is released (delivery_failed=' + delivery_failed + ', undeliverable_here=' + undeliverable_here + ')');
    processEvent(context, err);
  });
  sender.on('modified', context => {
    const delivery_failed = context.delivery?.remote_state?.delivery_failed;
    const undeliverable_here = context.delivery?.remote_state?.undeliverable_here;
    const err = new Error('[AMQP] message is modified (delivery_failed=' + delivery_failed + ', undeliverable_here=' + undeliverable_here + ')');
    processEvent(context, err);
  });
}

let init;
let addTask;
let addResponse;
let close;
let addDelayed;
let healthCheck;
if (commonDefines.c_oAscQueueType.rabbitmq === cfgQueueType) {
  init = initRabbit;
  addTask = addTaskRabbit;
  addResponse = addResponseRabbit;
  close = closeRabbit;
  addDelayed = addDelayedRabbit;
  healthCheck = healthCheckRabbit;
} else {
  init = initActive;
  addTask = addTaskActive;
  addResponse = addResponseActive;
  close = closeActive;
  addDelayed = addDelayedActive;
  healthCheck = healthCheckActive;
}

function TaskQueueRabbitMQ(simulateErrorResponse) {
  this.isClose = false;
  this.connection = null;
  this.channelConvertTask = null;
  this.channelConvertTaskReceive = null;
  this.channelConvertDead = null;
  this.channelConvertResponse = null;
  this.channelConvertResponseReceive = null;
  this.channelDelayed = null;
  this.addTaskStore = [];
  this.addDelayedStore = [];
  this.channelConvertTaskData = {};
  this.channelConvertResponseData = {};
  this.channelDelayedData = {};
  this.simulateErrorResponse = simulateErrorResponse;
}
util.inherits(TaskQueueRabbitMQ, events.EventEmitter);
TaskQueueRabbitMQ.prototype.init = function (isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, callback) {
  init(this, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, callback);
};
TaskQueueRabbitMQ.prototype.initPromise = function (isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed) {
  const t = this;
  return new Promise((resolve, reject) => {
    init(t, isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, err => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
};
TaskQueueRabbitMQ.prototype.addTask = function (task, priority, opt_expiration, _opt_headers) {
  task.setVisibilityTimeout(cfgVisibilityTimeout);
  task.setQueuedAt(Date.now());
  return addTaskString(this, JSON.stringify(task), priority, opt_expiration);
};
/**
 * A send on an open channel always waits for the broker's confirm, and fails if the broker refuses it.
 * The flags only say what happens while the channel is closed (in a reconnect, or opened again alone).
 * @param {boolean} [opt_requireConfirm] fail, instead of resolving without sending anything
 * @param {boolean} [opt_waitForChannel] with opt_requireConfirm: first wait up to CHANNEL_WAIT for the channel
 */
TaskQueueRabbitMQ.prototype.addResponse = function (task, opt_requireConfirm, opt_waitForChannel) {
  const t = this;
  return co(function* () {
    if (opt_requireConfirm && opt_waitForChannel && null == t.channelConvertResponse) {
      yield waitForChannel(t, 'channelConvertResponse');
    }
    yield addResponseNow(t, task, opt_requireConfirm);
  });
};
function addResponseNow(t, task, opt_requireConfirm) {
  return new Promise((resolve, reject) => {
    const content = Buffer.from(JSON.stringify(task));
    if (null != t.channelConvertResponse) {
      addResponse(t, content, (err, _ok) => {
        if (null != err) {
          reject(err);
        } else {
          resolve();
        }
      });
    } else if (opt_requireConfirm) {
      reject(new Error('Response channel is unavailable; response was not persisted'));
    } else {
      resolve();
    }
  });
}
// opt_requireConfirm: as for addResponse, without a wait.  Without it, a retry
// is kept in memory while its channel is closed.
TaskQueueRabbitMQ.prototype.addDelayed = function (task, ttl, opt_requireConfirm) {
  const t = this;
  return new Promise((resolve, reject) => {
    const content = Buffer.from(JSON.stringify(task));
    if (null != t.channelDelayed) {
      addDelayed(t, content, ttl, (err, _ok) => {
        if (null != err) {
          reject(err);
        } else {
          resolve();
        }
      });
    } else if (opt_requireConfirm) {
      reject(new Error('Delayed-task channel is unavailable; retry was not persisted'));
    } else {
      t.addDelayedStore.push({task: content, ttl});
      resolve();
    }
  });
};
/**
 * Number of conversion tasks waiting in the queue.
 * Uses a short-lived channel: a failed check closes its channel, which must not hit the channels tasks are published on.
 * @returns {Promise<number|null>} null if the queue is not RabbitMQ or not connected
 */
TaskQueueRabbitMQ.prototype.getConvertTaskQueueLength = async function () {
  if (commonDefines.c_oAscQueueType.rabbitmq !== cfgQueueType || !this.connection) {
    return null;
  }
  const channel = await rabbitMQCore.createChannelPromise(this.connection);
  channel.on('error', () => {});
  try {
    return await new Promise((resolve, reject) => {
      channel.checkQueue(cfgRabbitQueueConvertTask.name, (err, ok) => (err ? reject(err) : resolve(ok.messageCount)));
    });
  } finally {
    try {
      channel.close(() => {});
    } catch {
      // Already closed by the broker after a failed check
    }
  }
};
TaskQueueRabbitMQ.prototype.close = function () {
  const t = this;
  return co(function* () {
    t.isClose = true;
    if (t.channelConvertTask) {
      yield close(t.channelConvertTask);
    }
    if (t.channelConvertTaskReceive) {
      yield close(t.channelConvertTaskReceive);
    }
    if (t.channelConvertDead) {
      yield close(t.channelConvertDead);
    }
    if (t.channelConvertResponse) {
      yield close(t.channelConvertResponse);
    }
    if (t.channelConvertResponseReceive) {
      yield close(t.channelConvertResponseReceive);
    }
    if (t.channelDelayed) {
      yield close(t.channelDelayed);
    }
    yield close(t.connection);
  });
};
TaskQueueRabbitMQ.prototype.closeOrWait = function () {
  if (commonDefines.c_oAscQueueType.rabbitmq === cfgQueueType) {
    return this.close();
  } else {
    //todo remove sleep
    //sleep to wait acknowledge
    return this.close().then(() => {
      return utils.sleep(1000);
    });
  }
};
TaskQueueRabbitMQ.prototype.healthCheck = function () {
  return healthCheck(this);
};

TaskQueueRabbitMQ.CHANNEL_WAIT = CHANNEL_WAIT;

module.exports = TaskQueueRabbitMQ;
