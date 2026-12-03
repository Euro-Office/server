// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, beforeEach, afterEach, jest} = require('@jest/globals');
// The jsonwebtoken instance DocsCoServer uses.
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const constants = require('../../Common/sources/constants');
const commonDefines = require('../../Common/sources/commondefines');
const tenantManager = require('../../Common/sources/tenantManager');
const storage = require('../../Common/sources/storage/storage-base');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');
const wopiClient = require('../../DocService/sources/wopiClient');
const wopiUtils = require('../../DocService/sources/wopiUtils');

const INBOX_SECRET = 'inbox-secret-for-tests';
const SESSION_SECRET = 'session-secret-for-tests';
const OUTBOX_SECRET = 'outbox-secret-for-tests';
const WOPI_SECRET = 'wopi-secret-for-tests';
const ctx = operationContext.global;

// Signs a token as the integration does. Tokens the document server signs for its own outgoing requests
// (utils.fillJwtForRequest) are not accepted as input.
const sign = (payload, secret = INBOX_SECRET) => jwt.sign(payload, utils.getJwtHsKey(secret), {algorithm: 'HS256', expiresIn: '5m'});

function createReq({body, query = {}, headers = {}, params = {}} = {}) {
  const lowerHeaders = {};
  for (const name in headers) {
    lowerHeaders[name.toLowerCase()] = headers[name];
  }
  return {
    method: body ? 'POST' : 'GET',
    url: '/',
    body: body ? Buffer.from(JSON.stringify(body), 'utf8') : undefined,
    query,
    params,
    headers: lowerHeaders,
    get(name) {
      return this.headers[name.toLowerCase()];
    }
  };
}

function createRes() {
  const res = {headersSent: false};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.set = jest.fn(() => res);
  res.setHeader = jest.fn();
  res.sendStatus = jest.fn(() => res);
  res.sendFile = jest.fn();
  return res;
}

/**
 * Overrides the given config keys for every Context and stubs tenant secrets.
 * @param {object} overrides - config key -> value
 */
function mockConfig(overrides = {}) {
  const getCfg = operationContext.Context.prototype.getCfg;
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, def) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      return overrides[key];
    }
    return getCfg.call(this, key, def);
  });
  jest.spyOn(tenantManager, 'getTenantSecret').mockImplementation(async (_ctx, type) => {
    switch (type) {
      case commonDefines.c_oAscSecretType.Session:
        return SESSION_SECRET;
      case commonDefines.c_oAscSecretType.Outbox:
        return OUTBOX_SECRET;
      case commonDefines.c_oAscSecretType.Wopi:
        return WOPI_SECRET;
      default:
        return INBOX_SECRET;
    }
  });
}

const INBOX_OFF = {'services.CoAuthoring.token.enable.request.inbox': false};
const OUTBOX_ON = {'services.CoAuthoring.token.enable.request.outbox': true};

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getRequestParams with inbox JWT disabled', () => {
  beforeEach(() => {
    mockConfig(INBOX_OFF);
  });

  test('no token: params are passed through unverified', async () => {
    const res = await docsCoServer.getRequestParams(ctx, createReq({body: {url: 'https://storage.example/f.docx'}}));
    expect(res.code).toBe(constants.NO_ERROR);
    expect(res.isDecoded).toBe(false);
    expect(res.params.url).toBe('https://storage.example/f.docx');
  });

  test('valid body token is verified and its claims win', async () => {
    const token = sign({url: 'https://storage.example/signed.docx'});
    const req = createReq({body: {token, url: 'https://attacker.example/x'}});
    const res = await docsCoServer.getRequestParams(ctx, req);
    expect(res.code).toBe(constants.NO_ERROR);
    expect(res.isDecoded).toBe(true);
    expect(res.params.url).toBe('https://storage.example/signed.docx');
  });

  test('valid header token is verified', async () => {
    const token = sign({url: 'https://storage.example/signed.docx'});
    const res = await docsCoServer.getRequestParams(ctx, createReq({headers: {Authorization: `Bearer ${token}`}}));
    expect(res.code).toBe(constants.NO_ERROR);
    expect(res.isDecoded).toBe(true);
    expect(res.params.url).toBe('https://storage.example/signed.docx');
  });

  test('forged body token is rejected instead of being ignored', async () => {
    const token = sign({fileInfo: {FileUrl: 'http://169.254.169.254/'}}, 'wrong-secret');
    const res = await docsCoServer.getRequestParams(ctx, createReq({body: {token}}));
    expect(res.code).toBe(constants.VKEY);
    expect(res.isDecoded).toBe(false);
  });

  test('forged header token is rejected instead of being ignored', async () => {
    const token = sign({url: 'http://169.254.169.254/'}, 'wrong-secret');
    const res = await docsCoServer.getRequestParams(ctx, createReq({headers: {Authorization: `Bearer ${token}`}}));
    expect(res.code).toBe(constants.VKEY);
    expect(res.isDecoded).toBe(false);
  });
});

describe('downloadFile trust decisions', () => {
  let downloadUrlPromise;
  let checkHostFilter;
  let fillJwtForRequest;

  function setup(overrides = {}, hostFilterStatus = 0) {
    mockConfig({...INBOX_OFF, ...overrides});
    // stop after the trust decision; the arguments are what matters
    downloadUrlPromise = jest.spyOn(utils, 'downloadUrlPromise').mockRejectedValue(new Error('stop'));
    // checkHostFilter is consumed with yield*, so the stub has to be a generator
    // eslint-disable-next-line require-yield
    checkHostFilter = jest.spyOn(utils, 'checkHostFilter').mockImplementation(function* () {
      return hostFilterStatus;
    });
    fillJwtForRequest = jest.spyOn(utils, 'fillJwtForRequest');
  }

  const download = body => {
    const res = createRes();
    return canvasService.downloadFile(createReq({body, params: {docid: 'doc'}}), res).then(() => res);
  };

  test('unsigned url is fetched as untrusted and without our outbox token', async () => {
    setup(OUTBOX_ON);
    await download({url: 'https://attacker.example/f.docx', fileType: 'docx'});
    expect(downloadUrlPromise).toHaveBeenCalledTimes(1);
    const [, url, , , authorization, isInJwtToken] = downloadUrlPromise.mock.calls[0];
    expect(url).toBe('https://attacker.example/f.docx');
    expect(authorization).toBeUndefined();
    expect(isInJwtToken).toBe(false);
    expect(fillJwtForRequest).not.toHaveBeenCalled();
  });

  test('url from a verified token is trusted and carries the outbox token', async () => {
    const token = sign({url: 'https://storage.example/f.docx', fileType: 'docx'});
    setup(OUTBOX_ON);
    await download({token});
    expect(downloadUrlPromise).toHaveBeenCalledTimes(1);
    const [, url, , , authorization, isInJwtToken] = downloadUrlPromise.mock.calls[0];
    expect(url).toBe('https://storage.example/f.docx');
    expect(typeof authorization).toBe('string');
    expect(isInJwtToken).toBe(true);
  });

  test('no outbox token is signed when the host filter refuses the url', async () => {
    const token = sign({url: 'https://blocked.example/f.docx', fileType: 'docx'});
    setup(OUTBOX_ON, 403);
    const res = await download({token});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(checkHostFilter).toHaveBeenCalledTimes(1);
    expect(fillJwtForRequest).not.toHaveBeenCalled();
    expect(downloadUrlPromise).not.toHaveBeenCalled();
  });

  test('unsigned WOPI fileInfo is refused before any request is built', async () => {
    setup();
    const getWopiFileUrl = jest.spyOn(wopiUtils, 'getWopiFileUrl');
    const checkIpFilter = jest.spyOn(wopiClient, 'checkIpFilter');
    const res = await download({fileInfo: {FileUrl: 'http://169.254.169.254/latest', Size: 1}, userAuth: {}});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(getWopiFileUrl).not.toHaveBeenCalled();
    expect(checkIpFilter).not.toHaveBeenCalled();
    expect(downloadUrlPromise).not.toHaveBeenCalled();
  });

  test('WOPI fileInfo from a token signed with the WOPI key is used', async () => {
    setup();
    const fileInfo = {BaseFileName: 'a.docx', Size: 1, FileUrl: 'https://wopi.example/f'};
    const userAuth = {wopiSrc: 'https://wopi.example/wopi/files/1', access_token: 't'};
    jest.spyOn(wopiUtils, 'getWopiFileUrl').mockResolvedValue({url: 'https://wopi.example/f', headers: {}});
    jest.spyOn(wopiClient, 'checkIpFilter').mockResolvedValue(0);
    await download({token: sign({fileInfo, userAuth}, WOPI_SECRET)});
    expect(downloadUrlPromise).toHaveBeenCalledTimes(1);
    const [, url, , , , isInJwtToken] = downloadUrlPromise.mock.calls[0];
    expect(url).toBe('https://wopi.example/f');
    expect(isInJwtToken).toBe(true);
  });

  test('WOPI fileInfo from a token signed with the configured secret answers 403', async () => {
    setup();
    const getWopiFileUrl = jest.spyOn(wopiUtils, 'getWopiFileUrl');
    const checkIpFilter = jest.spyOn(wopiClient, 'checkIpFilter');
    const fileInfo = {BaseFileName: 'a.docx', Size: 1, FileUrl: 'https://wopi.example/f'};
    const res = await download({token: sign({fileInfo, userAuth: {}})});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(getWopiFileUrl).not.toHaveBeenCalled();
    expect(checkIpFilter).not.toHaveBeenCalled();
    expect(downloadUrlPromise).not.toHaveBeenCalled();
  });

  test('forged token is refused', async () => {
    setup();
    const res = await download({token: sign({url: 'https://storage.example/f.docx', fileType: 'docx'}, 'wrong-secret')});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(downloadUrlPromise).not.toHaveBeenCalled();
  });
});

describe('printFile document key check', () => {
  let createReadStream;

  beforeEach(() => {
    mockConfig();
    createReadStream = jest.spyOn(storage, 'createReadStream').mockRejectedValue(new Error('stop'));
  });

  const print = (docid, payload) => {
    const res = createRes();
    const token = sign(payload, SESSION_SECRET);
    const req = createReq({query: {token, filename: 'a.pdf'}, params: {docid}});
    return canvasService.printFile(req, res).then(() => res);
  };

  test('token without document is refused with 403', async () => {
    const res = await print('doc', {editorConfig: {}});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(createReadStream).not.toHaveBeenCalled();
  });

  test('token whose key is a prefix of the docid is refused', async () => {
    const res = await print('doc-other', {document: {key: 'doc'}});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(createReadStream).not.toHaveBeenCalled();
  });

  test('token for the same docid reads only that document', async () => {
    await print('doc', {document: {key: 'doc'}});
    expect(createReadStream).toHaveBeenCalledTimes(1);
    expect(createReadStream.mock.calls[0][1]).toBe(`doc/${constants.OUTPUT_NAME}.pdf`);
  });
});
