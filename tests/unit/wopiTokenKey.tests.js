/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
// The jsonwebtoken instance DocsCoServer uses.
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const utils = require('../../Common/sources/utils');
const taskResult = require('../../DocService/sources/taskresult');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');
const converterService = require('../../DocService/sources/converterservice');
const wopiClient = require('../../DocService/sources/wopiClient');
const wopiUtils = require('../../DocService/sources/wopiUtils');

const {Browser, Inbox, Session, Wopi, WopiConvert} = commonDefines.c_oAscSecretType;
// The tests use one value for every configured secret.
const CONFIGURED_SECRET = 'secret';
const WOPI_SRC = 'https://host.example/wopi/files/1';

const TENANT_CONFIG = {services: {CoAuthoring: {token: {enable: {browser: true, request: {inbox: true}}}}}};

function makeCtx() {
  const ctx = new operationContext.Context();
  ctx.config = TENANT_CONFIG;
  return ctx;
}

function sign(payload, key) {
  return jwt.sign(payload, key, {algorithm: 'HS256', expiresIn: 60});
}

// What a WOPI editor gets from the document server.
function wopiEditorPayload() {
  return {
    key: 'doc1',
    fileInfo: {BaseFileName: 'a.docx', Size: 100, UserId: 'u1'},
    userAuth: {wopiSrc: WOPI_SRC, access_token: 'host-token', mode: 'edit'},
    queryParams: {}
  };
}

function makeResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    sendStatus(code) {
      this.statusCode = code;
    },
    setHeader() {},
    send(data) {
      this.body = data;
    },
    sendFile() {},
    end() {}
  };
}

function useTenantConfig() {
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
    this.config = TENANT_CONFIG;
  });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('keys of the tokens the document server signs for WOPI', () => {
  test('differ from the configured secret, from each other and from the session key', async () => {
    const ctx = makeCtx();
    const wopiKey = await tenantManager.getTenantSecret(ctx, Wopi);
    const convertKey = await tenantManager.getTenantSecret(ctx, WopiConvert);
    expect(wopiKey).toBe(tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi'));
    expect(convertKey).toBe(tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi-convert'));
    const others = [CONFIGURED_SECRET, await tenantManager.getTenantSecret(ctx, Session)];
    expect(others).not.toContain(wopiKey);
    expect(others).not.toContain(convertKey);
    expect(wopiKey).not.toBe(convertKey);
  });
});

// A WOPI host that answers CheckFileInfo with wopiEditorPayload().fileInfo; nothing is cached or locked.
function mockWopiHost() {
  // A generator that allows the host at once (0).
  jest.spyOn(utils, 'checkHostFilter').mockImplementation(() => ({
    [Symbol.iterator]() {
      return this;
    },
    next: () => ({done: true, value: 0})
  }));
  jest.spyOn(wopiUtils, 'fillStandardHeaders').mockImplementation(async () => {});
  jest.spyOn(utils, 'downloadUrlPromise').mockImplementation(async () => ({
    response: {headers: {}},
    body: JSON.stringify(wopiEditorPayload().fileInfo)
  }));
  jest.spyOn(taskResult, 'select').mockImplementation(async () => []);
  wopiClient.setIsShutdown(true);
}

function wopiPageRequest(params) {
  const headers = {host: 'ds.example'};
  return {
    query: {wopisrc: WOPI_SRC},
    params,
    body: {access_token: 'host-token', access_token_ttl: '3600000'},
    headers,
    cookies: {},
    url: '/hosting/wopi',
    get: name => headers[name.toLowerCase()]
  };
}

function renderedParams() {
  const res = makeResponse();
  res.render = jest.fn();
  return res;
}

describe('WOPI editor token from refreshFile', () => {
  beforeEach(() => {
    useTenantConfig();
    mockWopiHost();
  });
  afterEach(() => {
    wopiClient.setIsShutdown(false);
  });

  async function refreshedToken(ctx) {
    const res = await wopiClient.refreshFile(ctx, {userAuth: wopiEditorPayload().userAuth}, 'https://ds.example');
    expect(res?.token).toBeDefined();
    return res.token;
  }

  test('is signed with the WOPI key, not with the configured secret', async () => {
    const ctx = makeCtx();
    const token = await refreshedToken(ctx);
    expect(() => jwt.verify(token, CONFIGURED_SECRET)).toThrow();
    expect(jwt.verify(token, await tenantManager.getTenantSecret(ctx, Wopi)).fileInfo.BaseFileName).toBe('a.docx');
  });

  test('is refused where a request from the integration is expected', async () => {
    const ctx = makeCtx();
    const token = await refreshedToken(ctx);
    const res = await docsCoServer.checkJwt(ctx, token, Inbox);
    expect(res.decoded).toBeNull();
    const params = await docsCoServer.getRequestParams(ctx, {body: Buffer.from(JSON.stringify({token})), query: {}, get: () => undefined});
    expect(params.code).toBe(constants.VKEY);
  });

  test('is accepted as a WOPI token where the editor sends it', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, await refreshedToken(ctx), Browser, true);
    expect(res.decoded?.key).toBeDefined();
    expect(res.isWopi).toBe(true);
  });
});

describe('WOPI editor page', () => {
  beforeEach(() => {
    useTenantConfig();
    mockWopiHost();
  });
  afterEach(() => {
    wopiClient.setIsShutdown(false);
  });

  test('gives the editor a token signed with the WOPI key', async () => {
    const res = renderedParams();
    await wopiClient.getEditorHtml(wopiPageRequest({documentType: 'word', mode: 'edit'}), res);
    expect(res.render).toHaveBeenCalledTimes(1);
    const token = res.render.mock.calls[0][1].token;
    expect(token).toBeDefined();
    expect(() => jwt.verify(token, CONFIGURED_SECRET)).toThrow();
    expect(jwt.verify(token, tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi')).userAuth.wopiSrc).toBe(WOPI_SRC);
    const ctx = makeCtx();
    expect((await docsCoServer.checkJwt(ctx, token, Inbox)).decoded).toBeNull();
    expect((await docsCoServer.checkJwt(ctx, token, Browser, true)).isWopi).toBe(true);
  });
});

describe('checkJwt', () => {
  test('sets isWopi only for a token signed with the WOPI key', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, sign(wopiEditorPayload(), CONFIGURED_SECRET), Browser, true);
    expect(res.decoded?.fileInfo).toBeDefined();
    expect(res.isWopi).toBe(false);
  });

  test('accepts the WOPI key only where it is asked for', async () => {
    const ctx = makeCtx();
    const token = sign(wopiEditorPayload(), await tenantManager.getTenantSecret(ctx, Wopi));
    expect((await docsCoServer.checkJwt(ctx, token, Browser)).decoded).toBeNull();
    expect((await docsCoServer.checkJwt(ctx, token, Session, false)).decoded).toBeNull();
    expect((await docsCoServer.checkJwt(ctx, token, Browser, true)).isWopi).toBe(true);
  });

  test('reports an expired WOPI token as expired', async () => {
    const ctx = makeCtx();
    const key = await tenantManager.getTenantSecret(ctx, Wopi);
    const token = jwt.sign({...wopiEditorPayload(), exp: Math.floor(Date.now() / 1000) - 60}, key, {algorithm: 'HS256'});
    const res = await docsCoServer.checkJwt(ctx, token, Browser, true);
    expect(res.decoded).toBeNull();
    expect(res.code).toBe(constants.JWT_EXPIRED_CODE);
  });
});

describe('POST /downloadfile', () => {
  let wopiFileUrlAsked;

  beforeEach(() => {
    useTenantConfig();
    wopiFileUrlAsked = false;
    // Stop at the first step that would fetch the file from the WOPI host.
    jest.spyOn(wopiUtils, 'getWopiFileUrl').mockImplementation(async () => {
      wopiFileUrlAsked = true;
      throw new Error('not fetched in this test');
    });
  });

  function download(token, opt_inHeader) {
    const headers = opt_inHeader ? {authorization: `Bearer ${token}`} : {};
    const req = {
      params: {docid: 'doc1'},
      body: Buffer.from(JSON.stringify(opt_inHeader ? {} : {token})),
      query: {},
      headers,
      cookies: {},
      get: name => headers[name.toLowerCase()]
    };
    const res = makeResponse();
    return canvasService.downloadFile(req, res).then(() => res);
  }

  test('fetches from the WOPI host with a token the document server signed for WOPI', async () => {
    await download(sign(wopiEditorPayload(), tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi')));
    expect(wopiFileUrlAsked).toBe(true);
  });

  test('answers 403 for a token signed with the configured secret', async () => {
    const res = await download(sign(wopiEditorPayload(), CONFIGURED_SECRET));
    expect(wopiFileUrlAsked).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  test('takes a token signed for WOPI from the Authorization header as well', async () => {
    await download(sign(wopiEditorPayload(), tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi')), true);
    expect(wopiFileUrlAsked).toBe(true);
  });

  test('answers 403 for a token in the Authorization header signed with the configured secret', async () => {
    const res = await download(sign(wopiEditorPayload(), CONFIGURED_SECRET), true);
    expect(wopiFileUrlAsked).toBe(false);
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /hosting/wopi/convert-and-edit-handler', () => {
  let selectedDocId;

  beforeEach(() => {
    useTenantConfig();
    selectedDocId = undefined;
    // Stop at the first step that reads the conversion.
    jest.spyOn(taskResult, 'select').mockImplementation(async (_ctx, docId) => {
      selectedDocId = docId;
      throw new Error('not read in this test');
    });
  });

  function handle(token) {
    const req = {
      query: {wopisrc: WOPI_SRC, access_token: 'host-token', targetext: 'docx', docid: 'from-query', token},
      headers: {},
      cookies: {},
      get: () => undefined,
      accepts: () => 'json'
    };
    return converterService.getConverterHtmlHandler(req, makeResponse());
  }

  test('takes the conversion from a token the document server signed for it', async () => {
    await handle(sign({docId: 'conv1'}, tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi-convert')));
    expect(selectedDocId).toBe('conv1');
  });

  test('refuses a token signed with the configured secret', async () => {
    await handle(sign({docId: 'conv1'}, CONFIGURED_SECRET));
    expect(selectedDocId).toBeUndefined();
  });

  test('refuses a WOPI editor token', async () => {
    await handle(sign({docId: 'conv1'}, tenantManager.deriveSecret(CONFIGURED_SECRET, 'wopi')));
    expect(selectedDocId).toBeUndefined();
  });

  test('accepts the token the convert-and-edit page hands out', async () => {
    mockWopiHost();
    // The page does not read the conversion; the handler does (recorded as in beforeEach).
    taskResult.select.mockImplementation(async (_ctx, docId) => {
      selectedDocId = docId;
      throw new Error('not read in this test');
    });
    jest.spyOn(converterService, 'convertAndEdit').mockImplementation(async () => 'conv1');
    const res = renderedParams();
    try {
      await wopiClient.getConverterHtml(wopiPageRequest({ext: 'doc', targetext: 'docx'}), res);
    } finally {
      wopiClient.setIsShutdown(false);
    }
    expect(res.render).toHaveBeenCalledTimes(1);
    const statusHandler = res.render.mock.calls[0][1].statusHandler;
    expect(statusHandler).toBeDefined();
    const token = new URL(statusHandler).searchParams.get('token');
    expect(() => jwt.verify(token, CONFIGURED_SECRET)).toThrow();
    selectedDocId = undefined;
    await handle(token);
    expect(selectedDocId).toBe('conv1');
  });
});
