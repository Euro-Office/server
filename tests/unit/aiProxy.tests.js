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

describe('ai-proxy outgoing request', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('does not follow redirects from a matched provider', async () => {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
    const getCfg = operationContext.Context.prototype.getCfg;
    jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, def) {
      if (key === 'aiSettings') {
        return {...def, providers: {test: {url: providerUrl, key: 'k'}}};
      }
      return getCfg.call(this, key, def);
    });
    jest.spyOn(docsCoServer, 'checkJwtHeader').mockResolvedValue({decoded: {document: {key: 'doc'}}});
    const httpRequest = jest.spyOn(utils, 'httpRequest').mockRejectedValue(new Error('stop'));

    await aiProxyHandler.proxyRequest(createReq(`${providerUrl}/chat`), createRes());

    expect(httpRequest).toHaveBeenCalledTimes(1);
    expect(httpRequest.mock.calls[0][8]).toMatchObject({maxRedirects: 0});
  });
});
