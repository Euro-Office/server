/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test} = require('@jest/globals');

// The socket.io server keeps the handlers DocsCoServer registers, so the tests can call them.
const mockSocketHandlers = {use: null, connection: null};
jest.mock('../../DocService/node_modules/socket.io', () => ({
  Server: class {
    constructor() {
      this.engine = {on() {}};
    }

    use(fn) {
      mockSocketHandlers.use = fn;
    }

    on(event, fn) {
      if ('connection' === event) {
        mockSocketHandlers.connection = fn;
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

// The jsonwebtoken instance DocsCoServer uses.
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const taskResult = require('../../DocService/sources/taskresult');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');

// The tests use one value for every configured secret.
const CONFIGURED_SECRET = 'secret';
const WOPI_KEY = tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi');
const TENANT_CONFIG = {services: {CoAuthoring: {token: {enable: {browser: true, request: {inbox: true}}}}}};

function sign(payload, key) {
  return jwt.sign(payload, key, {algorithm: 'HS256', expiresIn: 60});
}

// What a WOPI editor gets from the document server.
function wopiEditorPayload() {
  return {
    key: 'doc1',
    fileInfo: {BaseFileName: 'a.docx', Size: 100, UserId: 'u1', UserCanWrite: true},
    userAuth: {wopiSrc: 'https://host.example/wopi/files/1', access_token: 'host-token', mode: 'edit'},
    queryParams: {}
  };
}

const startupTimers = [];

function makeConnection(auth) {
  const handlers = {};
  return {
    handshake: {url: '/doc/doc1/c/?EIO=4&transport=websocket', query: {}, headers: {}, auth},
    request: {headers: {host: 'ds.example'}},
    sent: [],
    on(event, fn) {
      handlers[event] = fn;
    },
    emit(event, data) {
      this.sent.push(data);
    },
    disconnect: jest.fn(),
    handlers
  };
}

beforeAll(() => {
  // No database in unit tests: the schema check at startup gets the expected columns.
  jest
    .spyOn(sqlBase, 'getTableColumns')
    .mockResolvedValue([...new Set([...constants.TABLE_RESULT_SCHEMA, ...constants.TABLE_CHANGES_SCHEMA])].map(column_name => ({column_name})));
  jest.spyOn(docsCoServer.editorData, 'connect').mockResolvedValue(undefined);
  jest.spyOn(docsCoServer.editorStat, 'connect').mockResolvedValue(undefined);
  // The server sets the licence at startup; auth reads it before the token.
  tenantManager.setDefLicense({}, null);
  // install() schedules its periodic jobs with setTimeout; keep the handles so afterAll can stop them.
  const realSetTimeout = global.setTimeout;
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((...args) => {
    const timer = realSetTimeout(...args);
    startupTimers.push(timer);
    return timer;
  });
  try {
    docsCoServer.install({listen() {}}, {}, () => {});
  } finally {
    setTimeoutSpy.mockRestore();
  }
});

afterAll(() => {
  startupTimers.forEach(timer => clearTimeout(timer));
  jest.restoreAllMocks();
});

beforeEach(() => {
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
    this.config = TENANT_CONFIG;
  });
});

afterEach(() => {
  operationContext.Context.prototype.initTenantCache.mockRestore();
});

describe('socket connection (io.use)', () => {
  function connect(token) {
    return new Promise(resolve => {
      mockSocketHandlers.use(makeConnection({token}), resolve);
    });
  }

  test('lets a WOPI editor in with the token the document server signed for it', async () => {
    expect(await connect(sign(wopiEditorPayload(), WOPI_KEY))).toBeUndefined();
  });

  test('refuses a token signed with a key it does not know', async () => {
    expect(await connect(sign(wopiEditorPayload(), 'another secret'))).toBeInstanceOf(Error);
  });
});

describe('auth message', () => {
  let selectedDocId;

  beforeEach(() => {
    selectedDocId = undefined;
    // Stop at the first step after the token was read.
    jest.spyOn(taskResult, 'select').mockImplementation(async (_ctx, docId) => {
      selectedDocId = docId;
      throw new Error('not read in this test');
    });
  });

  afterEach(() => {
    taskResult.select.mockRestore();
  });

  async function sendAuth(token) {
    const conn = makeConnection({token});
    await mockSocketHandlers.connection(conn);
    await conn.handlers.message({type: 'auth', token: 'x', user: {id: 'u1', username: 'User'}, jwtOpen: token});
    return conn;
  }

  test('opens a WOPI document with the token the document server signed for it', async () => {
    await sendAuth(sign(wopiEditorPayload(), WOPI_KEY));
    expect(selectedDocId).toBe('doc1');
  });

  test('opens a document as WOPI only with the WOPI key', async () => {
    const conn = await sendAuth(sign(wopiEditorPayload(), CONFIGURED_SECRET));
    expect(selectedDocId).toBeUndefined();
    expect(conn.disconnect).toHaveBeenCalled();
    expect(conn.sent.map(data => data.code)).toContain(constants.JWT_ERROR_CODE);
  });

  test('does not open a document from a token with WOPI fields signed with the configured secret', async () => {
    const payload = {
      ...wopiEditorPayload(),
      document: {key: 'doc1', url: 'https://host.example/a.docx'},
      editorConfig: {mode: 'edit', callbackUrl: 'https://host.example/callback'}
    };
    const conn = await sendAuth(sign(payload, CONFIGURED_SECRET));
    // The select mock throws, and the auth error handler then also disconnects with ACCESS_DENIED_CODE,
    // so selectedDocId is the check that tells a refused token from an opened document.
    expect(selectedDocId).toBeUndefined();
    expect(conn.disconnect).toHaveBeenCalled();
    expect(conn.sent.map(data => data.code)).toContain(constants.ACCESS_DENIED_CODE);
  });
});
