// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, afterEach, jest} = require('@jest/globals');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const aiProxyHandler = require('../../DocService/sources/ai/aiProxyHandler');

const providerUrl = 'https://provider.example/v1';

function createReq(target) {
  return {
    method: 'POST',
    headers: {authorization: 'Bearer token'},
    query: {},
    params: {},
    body: JSON.stringify({target, method: 'POST', headers: {}, data: '{}'}),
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
  return res;
}

function mockProvider(url) {
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  const getCfg = operationContext.Context.prototype.getCfg;
  jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, def) {
    if (key === 'aiSettings') {
      return {...def, providers: {test: {url, key: 'k'}}};
    }
    return getCfg.call(this, key, def);
  });
  jest.spyOn(docsCoServer, 'checkJwtHeader').mockResolvedValue({decoded: {document: {key: 'doc'}}});
  return jest.spyOn(utils, 'httpRequest').mockRejectedValue(new Error('stop'));
}

describe('ai-proxy outgoing request', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('does not follow redirects from a matched provider', async () => {
    const httpRequest = mockProvider(providerUrl);

    await aiProxyHandler.proxyRequest(createReq(`${providerUrl}/chat`), createRes());

    expect(httpRequest).toHaveBeenCalledTimes(1);
    expect(httpRequest.mock.calls[0][8]).toMatchObject({maxRedirects: 0});
  });

  // null = refused with 403 before any request is made
  test.each([
    ['plain path', `${providerUrl}/chat`, 'https://provider.example/v1/chat'],
    ['backslash as separator', 'https://provider.example/v1\\chat', 'https://provider.example/v1/chat'],
    ['backslash dot-dot escape', 'https://provider.example/v1\\..\\admin', null],
    ['backslash before userinfo', 'https://provider.example\\@attacker.example/v1/chat', null],
    ['%2e%2e segment', 'https://provider.example/v1/%2e%2e/admin', null],
    ['%2E%2E segment', 'https://provider.example/v1/%2E%2E/admin', null],
    ['%2e%2e%2f in one segment', 'https://provider.example/v1/%2e%2e%2fadmin', null],
    ['..%2f', 'https://provider.example/v1/..%2fadmin', null],
    ['%2F inside the base', 'https://provider.example/v1/chat%2Fcompletions', null],
    ['..%5c', 'https://provider.example/v1/..%5cadmin', null],
    ['tab in a dot-dot segment', 'https://provider.example/v1/.\t./admin', null],
    ['newline in a dot-dot segment', 'https://provider.example/v1/.\n./admin', null],
    ['carriage return in a dot-dot segment', 'https://provider.example/v1/.\r./admin', null],
    ['tab inside the base path', 'https://provider.example/v\t1/chat', 'https://provider.example/v1/chat'],
    ['newline inside the base path', 'https://provider.example/v1/ch\nat', 'https://provider.example/v1/chat']
  ])('%s', async (_name, target, expected) => {
    const httpRequest = mockProvider(providerUrl);
    const res = createRes();

    await aiProxyHandler.proxyRequest(createReq(target), res);

    if (expected === null) {
      expect(res.status).toHaveBeenCalledWith(403);
      expect(httpRequest).not.toHaveBeenCalled();
      return;
    }
    expect(httpRequest).toHaveBeenCalledTimes(1);
    const sentUri = httpRequest.mock.calls[0][2];
    // the provider key query param is not added for this provider, so this is exactly the checked string
    expect(sentUri).toBe(expected);
    // httpRequest normalizes again; that pass must not change what was checked
    expect(utils.normalizeRequestUri(sentUri)).toBe(sentUri);
    expect(new URL(sentUri).href).toBe(sentUri);
  });

  test('backslash before userinfo under a root provider still goes to the provider host', async () => {
    const httpRequest = mockProvider('https://provider.example');

    await aiProxyHandler.proxyRequest(createReq('https://provider.example\\@attacker.example/v1'), createRes());

    expect(httpRequest).toHaveBeenCalledTimes(1);
    expect(new URL(httpRequest.mock.calls[0][2]).host).toBe('provider.example');
  });
});
