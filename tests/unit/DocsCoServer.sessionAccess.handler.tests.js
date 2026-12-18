/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

require('../env-setup');

const {afterAll, afterEach, beforeAll, describe, expect, jest, test} = require('@jest/globals');

// The checks of sessionAccess only help where the connection handler calls
// them. These tests send messages through the handler itself.
const mockSocketIo = {connection: null};

jest.mock('../../DocService/node_modules/socket.io', () => ({
  Server: class {
    constructor() {
      this.engine = {on() {}};
    }

    use() {}

    on(event, callback) {
      if (event === 'connection') {
        mockSocketIo.connection = callback;
      }
    }

    close() {
      return Promise.resolve();
    }
  }
}));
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
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');
const taskResult = require('../../DocService/sources/taskresult');
const tenantManager = require('../../Common/sources/tenantManager');
const utils = require('../../Common/sources/utils');
const sessionAccess = require('../../DocService/sources/sessionAccess');

const ctx = {tenant: 'localhost', getCfg: (_key, fallback) => fallback, logger: {debug() {}, warn() {}, error() {}}};
const docId = 'session-access-handler-doc';
const startupTimers = [];

async function connect(user, query = {}) {
  const handlers = {};
  const conn = {
    docId,
    id: `conn-${Math.random()}`,
    handshake: {query, url: `/doc/${docId}/c/`, auth: {}},
    request: {headers: {host: 'localhost'}},
    permissions: {edit: true},
    user,
    on(event, callback) {
      handlers[event] = callback;
    },
    emit: jest.fn(),
    disconnect: jest.fn()
  };
  await mockSocketIo.connection(conn);
  return {conn, send: message => handlers.message(message)};
}

// A save that is let through first asks who is connected to the document.
function watchSaveStart() {
  jest.spyOn(taskResult, 'select').mockResolvedValue([]);
  jest.spyOn(taskResult, 'selectWithCache').mockResolvedValue([]);
  return jest.spyOn(docsCoServer.editorData, 'getPresence').mockResolvedValue([]);
}

const sent = conn => conn.emit.mock.calls.filter(([event]) => event === 'message').map(([, message]) => message);
const viewer = {id: 'u11', idOriginal: 'u1', username: 'Viewer', indexUser: 1, view: true};
const editor = {id: 'u22', idOriginal: 'u2', username: 'Editor', indexUser: 2, view: false};

describe('the connection handler keeps a connection within the rights of its first token', () => {
  beforeAll(async () => {
    const schema = [...new Set([...constants.TABLE_RESULT_SCHEMA, ...constants.TABLE_CHANGES_SCHEMA])].map(column_name => ({column_name}));
    jest.spyOn(sqlBase, 'getTableColumns').mockResolvedValue(schema);
    jest.spyOn(docsCoServer.editorData, 'connect').mockResolvedValue(undefined);
    jest.spyOn(docsCoServer.editorStat, 'connect').mockResolvedValue(undefined);
    // install() schedules its periodic jobs with setTimeout; keep the handles so afterAll can stop them.
    const realSetTimeout = global.setTimeout;
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((...args) => {
      const timer = realSetTimeout(...args);
      startupTimers.push(timer);
      return timer;
    });
    try {
      await new Promise(resolve => docsCoServer.install({}, {}, resolve));
    } finally {
      setTimeoutSpy.mockRestore();
    }
    expect(typeof mockSocketIo.connection).toBe('function');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => {
    startupTimers.forEach(timer => clearTimeout(timer));
  });

  test('a viewer cannot start a forced save', async () => {
    const start = watchSaveStart();
    const {conn, send} = await connect(viewer);

    await send({type: 'forceSaveStart'});

    expect(start).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'forceSaveStart',
      messages: {code: commonDefines.c_oAscServerCommandErrors.UnknownError, time: null}
    });
  });

  test('an editor can start a forced save', async () => {
    const start = watchSaveStart();
    const {send} = await connect(editor);

    await send({type: 'forceSaveStart'});

    expect(start).toHaveBeenCalled();
  });

  test('a viewer cannot submit a form', async () => {
    const start = watchSaveStart();
    const {conn, send} = await connect(viewer);

    await send({type: 'rpc', responseKey: 'key-1', data: {type: 'sendForm', formdata: {}}});

    expect(start).not.toHaveBeenCalled();
    expect(sent(conn).filter(message => message.type === 'rpc')).toHaveLength(1);
  });

  test('an editor can submit a form', async () => {
    const start = watchSaveStart();
    const {send} = await connect(editor);

    await send({type: 'rpc', responseKey: 'key-2', data: {type: 'sendForm', formdata: {}}});

    expect(start).toHaveBeenCalled();
  });

  test('a reconnect opens the document with the stored callback address, not with one from the client', async () => {
    const storedUrl = 'https://host.example/track';
    const row = {callback: constants.CHAR_DELIMITER + JSON.stringify({userIndex: 1, callback: storedUrl})};
    jest.spyOn(taskResult, 'select').mockResolvedValue([row]);
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
    jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return yield Promise.resolve(0);
    });
    const open = jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
    const jwtSession = await docsCoServer.fillJwtByConnection(ctx, {
      docId,
      permissions: {edit: false},
      user: viewer,
      sessionTimeConnect: 1,
      callbackHash: sessionAccess.hashCallback(storedUrl)
    });
    const {send} = await connect(undefined);

    await send({
      type: 'auth',
      token: 'x',
      jwtSession,
      docid: docId,
      documentCallbackUrl: 'https://client.example/track',
      mode: 'edit',
      permissions: {edit: false},
      user: {id: 'u1', username: 'Viewer'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][3]).toBe(storedUrl);
  });

  test('a reconnect is refused when its user index now belongs to another user', async () => {
    // the row was created again: index 1 is now another user's
    const row = {callback: constants.CHAR_DELIMITER + JSON.stringify({userIndex: 1, callback: 'https://host.example/track?u=other'})};
    jest.spyOn(taskResult, 'select').mockResolvedValue([row]);
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
    jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return yield Promise.resolve(0);
    });
    const open = jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
    const jwtSession = await docsCoServer.fillJwtByConnection(ctx, {
      docId,
      permissions: {edit: true},
      user: {...viewer, view: false},
      sessionTimeConnect: 1,
      callbackHash: sessionAccess.hashCallback('https://host.example/track?u=own')
    });
    const {conn, send} = await connect(undefined);

    await send({
      type: 'auth',
      token: 'x',
      jwtSession,
      docid: docId,
      documentCallbackUrl: 'https://host.example/track?u=own',
      mode: 'edit',
      permissions: {edit: true},
      user: {id: 'u1', username: 'Viewer'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'disconnectReason',
      code: constants.RESTORE_CODE,
      description: constants.RESTORE
    });
    expect(conn.disconnect).toHaveBeenCalledWith(true);
  });

  test('a refused reconnect to a WOPI document gets the code for an expired session', async () => {
    // the row was created again: index 1 is now another user's
    // a WOPI editor reloads over the connection, which the refusal closes
    const row = {
      callback:
        constants.CHAR_DELIMITER +
        JSON.stringify({userIndex: 1, callback: JSON.stringify({wopiSrc: 'https://wopi.example/files/1', access_token: 'other'})})
    };
    jest.spyOn(taskResult, 'select').mockResolvedValue([row]);
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
    jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return yield Promise.resolve(0);
    });
    const open = jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
    const jwtSession = await docsCoServer.fillJwtByConnection(ctx, {
      docId,
      permissions: {edit: true},
      user: {...viewer, view: false},
      sessionTimeConnect: 1,
      callbackHash: sessionAccess.hashCallback('https://host.example/track?u=own')
    });
    const {conn, send} = await connect(undefined);

    await send({
      type: 'auth',
      token: 'x',
      jwtSession,
      docid: docId,
      documentCallbackUrl: 'https://host.example/track?u=own',
      mode: 'edit',
      permissions: {edit: true},
      user: {id: 'u1', username: 'Viewer'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'disconnectReason',
      code: constants.SESSION_ABSOLUTE_CODE,
      description: constants.SESSION_ABSOLUTE_REASON
    });
    expect(conn.disconnect).toHaveBeenCalledWith(true);
  });

  test('a refused reconnect of a WOPI client gets the code for an expired session without a document row', async () => {
    jest.spyOn(taskResult, 'select').mockResolvedValue([]);
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
    jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return yield Promise.resolve(0);
    });
    const open = jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
    const jwtSession = await docsCoServer.fillJwtByConnection(ctx, {
      docId,
      permissions: {edit: true},
      user: {...viewer, view: false},
      sessionTimeConnect: 1,
      callbackHash: sessionAccess.hashCallback('https://host.example/track?u=own')
    });
    const {conn, send} = await connect(undefined, {[constants.SHARD_KEY_WOPI_NAME]: 'https://wopi.example/files/1'});

    await send({
      type: 'auth',
      token: 'x',
      jwtSession,
      docid: docId,
      mode: 'edit',
      permissions: {edit: true},
      user: {id: 'u1', username: 'Viewer'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'disconnectReason',
      code: constants.SESSION_ABSOLUTE_CODE,
      description: constants.SESSION_ABSOLUTE_REASON
    });
  });

  test('a version history view stores no callback address from the client', async () => {
    jest.spyOn(taskResult, 'select').mockResolvedValue([]);
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
    jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return yield Promise.resolve(0);
    });
    const open = jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
    const payload = {key: docId, url: 'https://host.example/version.docx', version: '1'};
    const jwtOpen = await docsCoServer.signToken(ctx, payload, 'HS256', 60, commonDefines.c_oAscSecretType.Browser);
    const {send} = await connect(undefined);

    await send({
      type: 'auth',
      token: 'x',
      jwtOpen,
      docid: docId,
      documentCallbackUrl: 'https://client.example/track',
      user: {id: 'u1', username: 'Viewer'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1]).toBe(docId);
    expect(open.mock.calls[0][3]).toBeUndefined();
  });
});
