/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

require('../env-setup');

const {afterAll, afterEach, beforeAll, describe, expect, jest, test} = require('@jest/globals');

// The callback check only helps where the connection handler calls it. These
// tests send auth messages through the handler itself.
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
const constants = require('../../Common/sources/constants');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');
const taskResult = require('../../DocService/sources/taskresult');
const tenantManager = require('../../Common/sources/tenantManager');
const utils = require('../../Common/sources/utils');
const sessionAccess = require('../../DocService/sources/sessionAccess');
const jwtService = require('../../DocService/sources/jwtService');
const jwt = require('../../DocService/node_modules/jsonwebtoken');

const ctx = {tenant: 'localhost', getCfg: (_key, fallback) => fallback, logger: {debug() {}, warn() {}, error() {}}};
const docId = 'session-access-handler-doc';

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

const sent = conn => conn.emit.mock.calls.filter(([event]) => event === 'message').map(([, message]) => message);
const editor = {id: 'u11', idOriginal: 'u1', username: 'Editor', indexUser: 1, view: false};
const ownUrl = 'https://host.example/track?u=own';

function stopAtOpen(rows) {
  jest.spyOn(taskResult, 'select').mockResolvedValue(rows);
  jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{}, {}]);
  jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
    return yield Promise.resolve(0);
  });
  return jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('stop here'));
}

const stored = (userIndex, callback) => ({callback: constants.CHAR_DELIMITER + JSON.stringify({userIndex, callback})});

async function reconnect(conn0, editToken = jwtSession => jwtSession, query = {}) {
  const jwtSession = await editToken(
    await docsCoServer.fillJwtByConnection(ctx, {docId, permissions: {edit: true}, mode: 'edit', sessionTimeConnect: 1, ...conn0})
  );
  const {conn, send} = await connect(undefined, query);
  await send({
    type: 'auth',
    token: 'x',
    jwtSession,
    docid: docId,
    documentCallbackUrl: 'https://client.example/track',
    mode: 'edit',
    permissions: {edit: true},
    user: {id: 'u1', username: 'Editor'},
    openCmd: {id: docId, format: 'docx'}
  });
  return conn;
}

const refused = conn =>
  sent(conn).some(m => m.type === 'disconnectReason' && m.code === constants.RESTORE_CODE) &&
  conn.disconnect.mock.calls.some(([close]) => close === true);

describe('a reconnect takes back only the callback of its own session', () => {
  beforeAll(async () => {
    const schema = [...new Set([...constants.TABLE_RESULT_SCHEMA, ...constants.TABLE_CHANGES_SCHEMA])].map(column_name => ({column_name}));
    jest.spyOn(sqlBase, 'getTableColumns').mockResolvedValue(schema);
    jest.spyOn(docsCoServer.editorData, 'connect').mockResolvedValue(undefined);
    jest.spyOn(docsCoServer.editorStat, 'connect').mockResolvedValue(undefined);
    await new Promise(resolve => docsCoServer.install({}, {}, resolve));
    expect(typeof mockSocketIo.connection).toBe('function');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    docsCoServer.cancelStartup();
    await docsCoServer.close();
  });

  test('a reconnect opens with the stored callback, not with one from the client', async () => {
    const open = stopAtOpen([stored(1, ownUrl)]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)});

    expect(refused(conn)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][3]).toBe(ownUrl);
  });

  test("a reconnect is refused when its user index now holds another user's callback", async () => {
    // the row was created again: index 1 is now another user's
    const open = stopAtOpen([stored(1, 'https://host.example/track?u=other')]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)});

    expect(open).not.toHaveBeenCalled();
    expect(refused(conn)).toBe(true);
  });

  test('a refused reconnect to a WOPI document gets the code for an expired session', async () => {
    // a WOPI editor reloads over the connection, which the refusal closes
    const wopiEntry = JSON.stringify({wopiSrc: 'https://wopi.example/files/1', access_token: 'other'});
    const open = stopAtOpen([stored(1, wopiEntry)]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)});

    expect(open).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'disconnectReason',
      code: constants.SESSION_ABSOLUTE_CODE,
      description: constants.SESSION_ABSOLUTE_REASON
    });
    expect(conn.disconnect).toHaveBeenCalledWith(true);
  });

  test('a refused reconnect of a WOPI client gets the code for an expired session without a document row', async () => {
    const open = stopAtOpen([]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)}, undefined, {
      [constants.SHARD_KEY_WOPI_NAME]: 'https://wopi.example/files/1'
    });

    expect(open).not.toHaveBeenCalled();
    expect(sent(conn)).toContainEqual({
      type: 'disconnectReason',
      code: constants.SESSION_ABSOLUTE_CODE,
      description: constants.SESSION_ABSOLUTE_REASON
    });
  });

  test('a reconnect is refused when nothing is stored under its user index', async () => {
    const open = stopAtOpen([stored(2, ownUrl)]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)});

    expect(open).not.toHaveBeenCalled();
    expect(refused(conn)).toBe(true);
  });

  test('a session token without the callback hash is refused', async () => {
    const open = stopAtOpen([stored(1, ownUrl)]);
    // a session token issued before the hash existed
    const withoutHash = jwtSession => {
      const {iat: _iat, exp: _exp, ...payload} = jwt.decode(jwtSession);
      delete payload.editorConfig.ds_callbackHash;
      return jwtService.signToken(ctx, constants.JWT_PURPOSE_EDITOR_SESSION, payload, 'HS256', 60);
    };
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(ownUrl)}, withoutHash);

    expect(open).not.toHaveBeenCalled();
    expect(refused(conn)).toBe(true);
  });

  test('a user who opened without a callback comes back without one', async () => {
    const open = stopAtOpen([stored(2, 'https://host.example/track?u=other')]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(undefined)});

    expect(refused(conn)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][3]).toBeUndefined();
  });

  test('a user who opened without a callback is refused when its index now holds a callback', async () => {
    const open = stopAtOpen([stored(1, 'https://host.example/track?u=other')]);
    const conn = await reconnect({user: editor, callbackHash: sessionAccess.hashCallback(undefined)});

    expect(open).not.toHaveBeenCalled();
    expect(refused(conn)).toBe(true);
  });

  test('a version history view stores no callback address from the client', async () => {
    const open = stopAtOpen([]);
    const payload = {key: docId, url: 'https://host.example/version.docx', version: '1'};
    const jwtOpen = await jwtService.signToken(ctx, constants.JWT_PURPOSE_BROWSER_OPEN, payload, 'HS256', 60);
    const {send} = await connect(undefined);

    await send({
      type: 'auth',
      token: 'x',
      jwtOpen,
      docid: docId,
      documentCallbackUrl: 'https://client.example/track',
      user: {id: 'u1', username: 'Editor'},
      openCmd: {id: docId, format: 'docx'}
    });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1]).toBe(docId);
    expect(open.mock.calls[0][3]).toBeUndefined();
  });
});
