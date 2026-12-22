// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, afterEach, jest} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const operationContext = require('../../Common/sources/operationContext');
const commonDefines = require('../../Common/sources/commondefines');
const canvasService = require('../../DocService/sources/canvasservice');
const wopiUtils = require('../../DocService/sources/wopiUtils');
const wopiEgress = require('../../DocService/sources/wopiEgress');
const {mintWithSecretType} = require('./mintToken.helper');

const INBOX_OFF = {'services.CoAuthoring.token.enable.request.inbox': false};

function createReq({body, headers = {}, params = {}} = {}) {
  return {
    method: body ? 'POST' : 'GET',
    url: '/',
    body: body ? Buffer.from(JSON.stringify(body), 'utf8') : undefined,
    query: {},
    params,
    headers,
    get(name) {
      return this.headers[name.toLowerCase()];
    }
  };
}

function createRes() {
  const res = {headersSent: false};
  res.status = jest.fn(() => res);
  res.send = jest.fn(() => res);
  res.set = jest.fn(() => res);
  res.sendStatus = jest.fn(() => res);
  res.sendFile = jest.fn();
  return res;
}

function mockConfig(overrides) {
  const getCfg = operationContext.Context.prototype.getCfg;
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, def) {
    return Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : getCfg.call(this, key, def);
  });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('downloadFile WOPI source with inbox JWT off', () => {
  const fileInfo = {BaseFileName: 'a.docx', Size: 1, FileUrl: 'https://wopi.example/f'};
  const userAuth = {wopiSrc: 'https://wopi.example/wopi/files/1', access_token: 't', mode: 'edit'};

  function setup() {
    mockConfig(INBOX_OFF);
    const getWopiFileUrl = jest.spyOn(wopiUtils, 'getWopiFileUrl').mockResolvedValue({url: 'https://wopi.example/f', headers: {}});
    const download = jest.spyOn(wopiEgress, 'download').mockRejectedValue(new Error('stop'));
    return {getWopiFileUrl, download};
  }

  test('an unsigned fileInfo is refused before any request is built', async () => {
    const {getWopiFileUrl, download} = setup();
    const res = createRes();
    await canvasService.downloadFile(createReq({body: {fileInfo, userAuth}, params: {docid: 'doc'}}), res);
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(getWopiFileUrl).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  test('a fileInfo from a verified token is used', async () => {
    const {getWopiFileUrl, download} = setup();
    const token = await mintWithSecretType(new operationContext.Context(), {fileInfo, userAuth}, commonDefines.c_oAscSecretType.Inbox, {
      algorithm: config.get('services.CoAuthoring.token.session.algorithm'),
      expiresIn: config.get('services.CoAuthoring.token.outbox.expires')
    });
    const res = createRes();
    await canvasService.downloadFile(createReq({headers: {authorization: 'Bearer ' + token}, params: {docid: 'doc'}}), res);
    expect(getWopiFileUrl).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
  });
});
