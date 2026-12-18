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

const operationContext = require('../../Common/sources/operationContext');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const taskResult = require('../../DocService/sources/taskresult');
const canvasService = require('../../DocService/sources/canvasservice');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');
const {mintWithSecretType} = require('./mintToken.helper');

const DOCUMENT_URL = 'https://storage.example/files/doc1.docx';
const PREVIOUS_URL = 'https://storage.example/files/doc1-v1.docx';
const OTHER_URL = 'http://127.0.0.1:9000/other.txt';

let tenantConfig;
const startupTimers = [];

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

let openCommands;
let testSpies = [];

beforeEach(() => {
  tenantConfig = undefined;
  openCommands = [];
  const setDocId = commonDefines.InputCommand.prototype.setDocId;
  testSpies = [
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
      this.config = tenantConfig;
    }),
    // No task row yet, as after the cache of a closed document was cleaned up.
    jest.spyOn(taskResult, 'select').mockResolvedValue([]),
    // Stop at the first step after the open command was built.
    jest.spyOn(canvasService, 'commandOpenStartPromise').mockRejectedValue(new Error('not opened in this test')),
    jest.spyOn(commonDefines.InputCommand.prototype, 'setDocId').mockImplementation(function (...args) {
      openCommands.push(this);
      return setDocId.apply(this, args);
    })
  ];
});

afterEach(() => {
  testSpies.forEach(spy => spy.mockRestore());
});

function makeConnection() {
  const handlers = {};
  return {
    handshake: {url: '/doc/doc1/c/?EIO=4&transport=websocket', query: {}, headers: {}, auth: {}},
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

function mintOpenToken(payload) {
  return mintWithSecretType(new operationContext.Context(), payload, commonDefines.c_oAscSecretType.Browser, {
    algorithm: 'HS256',
    expiresIn: 60
  });
}

function mintSessionToken(signed = {}) {
  const conn = {docId: 'doc1', mode: 'view', user: {idOriginal: 'u1', username: 'User', indexUser: 1, view: true}, sessionTimeConnect: 1, ...signed};
  return docsCoServer.fillJwtByConnection(new operationContext.Context(), conn);
}

// Sends an auth message on a new connection and returns the connection; an open one goes on after the task row.
async function sendAuthOn(tokens, openCmd, open = false) {
  const conn = makeConnection();
  if (open) {
    conn.conn = {readyState: 1};
  }
  await mockSocketHandlers.connection(conn);
  await conn.handlers.message({type: 'auth', token: 'x', user: {id: 'u1', username: 'User'}, openCmd, ...tokens});
  return conn;
}

// Sends an auth message and returns the open command it built.
async function sendAuth(tokens, openCmd) {
  await sendAuthOn(tokens, openCmd);
  expect(openCommands).toHaveLength(1);
  return openCommands[0];
}

describe('open command url', () => {
  test('an opening token: its document url is opened as an authorized request', async () => {
    const token = await mintOpenToken({document: {key: 'doc1', url: DOCUMENT_URL, fileType: 'docx'}, editorConfig: {mode: 'view'}});
    const cmd = await sendAuth({jwtOpen: token}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'});
    expect(cmd.getUrl()).toBe(DOCUMENT_URL);
    expect(cmd.getWithAuthorization()).toBe(true);
  });

  test('a version history token: its url is opened as an authorized request', async () => {
    const token = await mintOpenToken({key: 'doc1-v2', url: DOCUMENT_URL, version: 2});
    const cmd = await sendAuth({jwtOpen: token}, {c: 'open', id: 'doc1-v2', url: OTHER_URL, format: 'docx'});
    expect(cmd.getUrl()).toBe(DOCUMENT_URL);
    expect(cmd.getWithAuthorization()).toBe(true);
  });

  test('a version history token for the previous version: its previous url is opened as an authorized request', async () => {
    const token = await mintOpenToken({
      key: 'doc1-v2',
      url: DOCUMENT_URL,
      version: 2,
      changesUrl: 'https://storage.example/files/doc1-v2-changes.zip',
      previous: {key: 'doc1-v1', url: PREVIOUS_URL}
    });
    const cmd = await sendAuth(
      {jwtOpen: token},
      {c: 'open', id: 'doc1-v1', serverVersion: commonDefines.buildVersion, url: OTHER_URL, format: 'docx'}
    );
    expect(cmd.getUrl()).toBe(PREVIOUS_URL);
    expect(cmd.getWithAuthorization()).toBe(true);
  });

  test('a session token without a document url (issued before it carried one): the url from the client is not an authorized request', async () => {
    const token = await mintSessionToken();
    const cmd = await sendAuth({jwtSession: token}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'});
    expect(cmd.getUrl()).toBe(OTHER_URL);
    expect(cmd.getWithAuthorization()).toBeFalsy();
  });

  test('an opening token without a document url (tokenRequiredParams off): the url from the client is not an authorized request', async () => {
    tenantConfig = {services: {CoAuthoring: {server: {tokenRequiredParams: false}}}};
    const token = await mintOpenToken({document: {key: 'doc1', fileType: 'docx'}, editorConfig: {mode: 'view'}});
    const cmd = await sendAuth({jwtOpen: token}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'});
    expect(cmd.getUrl()).toBe(OTHER_URL);
    expect(cmd.getWithAuthorization()).toBeFalsy();
  });

  test('a session token with the signed url: that url and type are opened as an authorized request, not the client url', async () => {
    const token = await mintSessionToken({signedUrl: DOCUMENT_URL, signedFileType: 'docx'});
    const cmd = await sendAuth({jwtSession: token}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'});
    expect(cmd.getUrl()).toBe(DOCUMENT_URL);
    expect(cmd.getFormat()).toBe('docx');
    expect(cmd.getWithAuthorization()).toBe(true);
  });

  test('open, reconnect, reconnect again: every session token of the connection keeps the signed url and type', async () => {
    // Let each open go past the task row, so the connection takes its fields.
    canvasService.commandOpenStartPromise.mockResolvedValue({insertId: 1, isInsert: false});
    const openToken = await mintOpenToken({document: {key: 'doc1', url: DOCUMENT_URL, fileType: 'docx'}, editorConfig: {mode: 'view'}});
    const opened = await sendAuthOn({jwtOpen: openToken}, {c: 'open', id: 'doc1', url: DOCUMENT_URL, format: 'docx'}, true);
    expect(opened.user).toBeDefined();
    const firstSession = await docsCoServer.fillJwtByConnection(new operationContext.Context(), opened);

    openCommands = [];
    const reconnected = await sendAuthOn({jwtSession: firstSession}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'}, true);
    expect(openCommands).toHaveLength(1);
    expect(openCommands[0].getUrl()).toBe(DOCUMENT_URL);
    expect(openCommands[0].getFormat()).toBe('docx');
    expect(openCommands[0].getWithAuthorization()).toBe(true);

    const secondSession = await docsCoServer.fillJwtByConnection(new operationContext.Context(), reconnected);
    openCommands = [];
    const cmd = await sendAuth({jwtSession: secondSession}, {c: 'open', id: 'doc1', url: OTHER_URL, format: 'txt'});
    expect(cmd.getUrl()).toBe(DOCUMENT_URL);
    expect(cmd.getFormat()).toBe('docx');
    expect(cmd.getWithAuthorization()).toBe(true);
  });
});
