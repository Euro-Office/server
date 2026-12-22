/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {describe, expect, jest, test} = require('@jest/globals');

const ENGINE = path.join(__dirname, '../../AdminPanel/client/src/pages/AiIntegration/ai/scripts/engine/engine.js');
const PROVIDER_URL = 'https://api.together.xyz';
const PROVIDER_ENDPOINT = `${PROVIDER_URL}/v1/chat/completions`;
const LOCAL_PROXY = 'https://docs.example.com/ai-proxy';

function loadEngine(serverSettings) {
  const fetched = [];
  const provider = {
    createInstance() {},
    url: PROVIDER_URL,
    addon: '',
    getEndpointUrl: () => '/v1/chat/completions',
    getRequestHeaderOptions: () => ({Authorization: 'Bearer provider-key'}),
    getRequestBodyOptions: () => ({}),
    isUseProxy: () => true,
    getChatCompletions: body => body,
    getChatCompletionsResult: () => ({content: ['ok']})
  };
  const sandbox = {
    AI: {
      serverSettings,
      Storage: {getProvider: () => provider},
      Endpoints: {Types: {v1: {Chat_Completions: 1, Completions: 2}}},
      InputMaxTokens: {'32k': 32000}
    },
    Asc: {plugin: {info: {jwt: 'session-jwt'}}},
    FormData,
    TextDecoder,
    fetch: async (url, init) => {
      fetched.push({url, body: JSON.parse(init.body)});
      return {body: null, json: async () => ({})};
    }
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(ENGINE, 'utf8'), sandbox);
  const request = Object.create(sandbox.AI.Request.prototype);
  request.modelUI = {provider: 'Together AI'};
  request.model = {endpoints: [1]};
  const chat = () => request._chatRequest([{role: 'user', content: 'hi'}], jest.fn());
  return {chat, fetched};
}

describe('AI engine requests for providers that need a proxy', () => {
  test('go straight to the provider when no document server proxy is configured', async () => {
    const {chat, fetched} = loadEngine(null);
    await chat();
    expect(fetched.length).toBe(2); // the streaming request, then the non-streaming fallback
    expect(fetched.map(f => f.url)).toEqual(fetched.map(() => PROVIDER_ENDPOINT));
  });

  test('go only to the document server proxy when it is configured', async () => {
    const {chat, fetched} = loadEngine({proxy: LOCAL_PROXY});
    await chat();
    expect(fetched.length).toBe(2); // the streaming request, then the non-streaming fallback
    expect(fetched.map(f => [f.url, f.body.target])).toEqual(fetched.map(() => [LOCAL_PROXY, PROVIDER_ENDPOINT]));
  });
});

describe('aiSettings.allowedCorsOrigins', () => {
  test('defaults to no extra origins', () => {
    const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '../../Common/config/default.json'), 'utf8'));
    expect(defaults.aiSettings.allowedCorsOrigins).toEqual([]);
  });

  test('the AI proxy sends no CORS headers to a foreign origin by default', async () => {
    jest.resetModules();
    jest.doMock('../../DocService/sources/DocsCoServer', () => ({checkJwtHeader: async () => ({err: 'no token'})}));
    const {proxyRequest} = require('../../DocService/sources/ai/aiProxyHandler');
    const headers = {};
    const res = {
      setHeader: (name, value) => (headers[name] = value),
      sendStatus: jest.fn(),
      status: jest.fn(() => res),
      json: jest.fn()
    };
    const req = {method: 'OPTIONS', headers: {origin: 'https://onlyoffice.github.io'}, query: {}, body: {}};
    await proxyRequest(req, res);
    expect(headers['Access-Control-Allow-Origin']).toBeUndefined();
    expect(res.sendStatus).not.toHaveBeenCalledWith(204);
  });
});
