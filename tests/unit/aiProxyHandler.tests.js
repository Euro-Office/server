/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * This program is a free software product. You can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License (AGPL)
 * version 3 as published by the Free Software Foundation, together with the
 * additional terms provided in the LICENSE file.
 *
 * This program is distributed WITHOUT ANY WARRANTY; without even the implied
 * warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. For
 * details, see the GNU AGPL at: https://www.gnu.org/licenses/agpl-3.0.html
 *
 * You can contact Ascensio System SIA by email at info@onlyoffice.com
 * or by postal mail at 20A-6 Ernesta Birznieka-Upisha Street, Riga,
 * LV-1050, Latvia, European Union.
 *
 * The interactive user interfaces in modified versions of the Program
 * are required to display Appropriate Legal Notices in accordance with
 * Section 5 of the GNU AGPL version 3.
 *
 * No trademark rights are granted under this License.
 *
 * All non-code elements of the Product, including illustrations,
 * icon sets, and technical writing content, are licensed under the
 * Creative Commons Attribution-ShareAlike 4.0 International License:
 * https://creativecommons.org/licenses/by-sa/4.0/legalcode
 *
 * This license applies only to such non-code elements and does not
 * modify or replace the licensing terms applicable to the Program's
 * source code, which remains licensed under the GNU Affero General
 * Public License v3.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */
const {describe, test, expect, beforeAll, afterAll, afterEach, jest} = require('@jest/globals');
const http = require('http');
const express = require('express');
const {Readable} = require('stream');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const jwtLib = require('../../DocService/node_modules/jsonwebtoken');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const aiProxyHandler = require('../../DocService/sources/ai/aiProxyHandler');

const HANDLER_PORT = 3478;
const HANDLER_URL = `http://127.0.0.1:${HANDLER_PORT}`;

// Collect the request body into a Buffer, mirroring the server rawFileParser.
function rawBody(req, _res, next) {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    req.body = Buffer.concat(chunks);
    next();
  });
}

function postJson(path, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(HANDLER_URL + path, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}}, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
describe('aiProxyHandler mergeProviderHeaders', () => {
  test('mergeProviderHeaders drops client case-variants so the injected value wins', () => {
    const out = aiProxyHandler.mergeProviderHeaders(
      {Authorization: 'junk', authorization: '', 'content-type': 'application/json'},
      {Authorization: 'Bearer sk-server'}
    );
    const authKeys = Object.keys(out).filter(k => k.toLowerCase() === 'authorization');
    expect(authKeys).toEqual(['Authorization']);
    expect(out['Authorization']).toBe('Bearer sk-server');
    expect(out['content-type']).toBe('application/json');
  });
});

describe('aiProxyHandler proxyRequest (matched provider)', () => {
  let server;

  beforeAll(async () => {
    const app = express();
    app.use('/ai-proxy', rawBody, aiProxyHandler.proxyRequest);
    await new Promise(resolve => {
      server = app.listen(HANDLER_PORT, resolve);
    });
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Stub the per-request context so getCfg returns the test config and tenant init is a no-op.
  function mockContext(cfg) {
    const base = {aiSettings: {}, 'aiSettings.proxy': '', 'aiSettings.timeout': '5m', 'services.CoAuthoring.token.enable.request.outbox': false};
    const merged = {...base, ...cfg};
    jest.spyOn(operationContext.Context.prototype, 'initFromRequest').mockImplementation(() => {});
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue(undefined);
    jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation((key, fallback) => (key in merged ? merged[key] : fallback));
  }

  function mockAuthOk() {
    jest.spyOn(docsCoServer, 'checkJwtHeader').mockResolvedValue({decoded: {document: {key: 'doc'}, editorConfig: {user: {id: 'user'}}}});
  }

  test('a token that does not verify is refused before any egress', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    jest.spyOn(docsCoServer, 'checkJwtHeader').mockResolvedValue({decoded: null, code: 'jwt', description: 'invalid signature'});
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/chat', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(403);
    expect(httpSpy).not.toHaveBeenCalled();
  });

  test('path escape via ".." is rejected: no match, no key, no egress', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/../admin', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(403);
    expect(httpSpy).not.toHaveBeenCalled();
  });

  test('path escape via encoded "%2e%2e" is rejected', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/%2e%2e/admin', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(403);
    expect(httpSpy).not.toHaveBeenCalled();
  });

  test.each(['/v1/..%2fadmin', '/v1/..%5Cadmin', '/v1/%2e%2e%2fadmin', '/v1/chat%2Fcompletions'])(
    'encoded separator or dot below a path-scoped base is rejected: %s',
    async path => {
      mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
      mockAuthOk();
      const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
      const res = await postJson('/ai-proxy', {target: 'https://api.example.com' + path, method: 'POST', headers: {}, data: '{}'});
      expect(res.status).toBe(403);
      expect(httpSpy).not.toHaveBeenCalled();
    }
  );

  test('sibling-prefix "/v1beta" is not matched by base "/v1"', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1beta/models', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(403);
    expect(httpSpy).not.toHaveBeenCalled();
  });

  test('legitimate "/v1/chat" under base "/v1" matches, injects key, stays trusted', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com/v1', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/chat', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(200);
    const args = httpSpy.mock.calls[0];
    expect(args[7]).toBe(true);
    expect(args[3]['Authorization']).toBe('Bearer sk-server');
  });

  test('matched path disables redirect following (maxRedirects: 0)', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/chat', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(200);
    const args = httpSpy.mock.calls[0];
    expect(args[8]).toMatchObject({maxRedirects: 0});
  });

  test('auth case-shadow cannot suppress the injected key', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {
      target: 'https://api.example.com/v1/chat',
      method: 'POST',
      headers: {Authorization: 'junk', authorization: ''},
      data: '{}'
    });
    expect(res.status).toBe(200);
    const args = httpSpy.mock.calls[0];
    const authKeys = Object.keys(args[3]).filter(k => k.toLowerCase() === 'authorization');
    expect(authKeys).toHaveLength(1);
    expect(args[3][authKeys[0]]).toBe('Bearer sk-server');
    expect(Object.values(args[3])).not.toContain('junk');
  });

  test('proxy without explicit port does not inherit the provider port', async () => {
    mockContext({
      aiSettings: {providers: {p1: {url: 'http://127.0.0.1:11434', key: 'sk-server'}}},
      'aiSettings.proxy': 'https://egress.internal',
      'aiSettings.allowBrowserProxy': false
    });
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {target: 'http://127.0.0.1:11434/api/x', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(200);
    const args = httpSpy.mock.calls[0];
    expect(args[2]).toBe('https://egress.internal/api/x');
    expect(args[2]).not.toContain('11434');
  });

  test('proxy with explicit port keeps that port', async () => {
    mockContext({
      aiSettings: {providers: {p1: {url: 'http://127.0.0.1:11434', key: 'sk-server'}}},
      'aiSettings.proxy': 'https://egress.internal:9443',
      'aiSettings.allowBrowserProxy': false
    });
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {target: 'http://127.0.0.1:11434/api/x', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(200);
    const args = httpSpy.mock.calls[0];
    expect(args[2]).toBe('https://egress.internal:9443/api/x');
  });

  test('proxy with outbox tokens on signs the request for the ai operation', async () => {
    const outboxSecret = 'ai-proxy-outbox-test-secret';
    mockContext({
      aiSettings: {providers: {p1: {url: 'https://api.example.com', key: 'sk-server'}}},
      'aiSettings.proxy': 'https://egress.internal',
      'aiSettings.allowBrowserProxy': false,
      'services.CoAuthoring.token.enable.request.outbox': true,
      'services.CoAuthoring.token.outbox.header': 'X-Outbox-Token',
      'services.CoAuthoring.token.outbox.prefix': 'Bearer '
    });
    jest
      .spyOn(docsCoServer, 'checkJwtHeader')
      .mockResolvedValue({decoded: {document: {key: 'doc'}, editorConfig: {user: {id: 'user', name: 'User Name'}}}});
    jest.spyOn(tenantManager, 'getTenantLicense').mockResolvedValue([{customerId: 'customer'}]);
    jest.spyOn(tenantManager, 'getTenantSecret').mockResolvedValue(outboxSecret);
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({
      response: {status: 200, headers: {'content-type': 'application/json'}},
      stream: Readable.from(['{"ok":true}'])
    });
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/chat', method: 'POST', headers: {}, data: '{}'});
    expect(res.status).toBe(200);
    const header = httpSpy.mock.calls[0][3]['X-Outbox-Token'];
    expect(header.startsWith('Bearer ')).toBe(true);
    const decoded = jwtLib.verify(header.substring('Bearer '.length), outboxSecret);
    expect(decoded.operation).toBe(constants.JWT_OUTBOUND_OPERATION_AI);
    expect(decoded.payload).toEqual({key: 'doc', user: {id: 'user', name: 'User Name', customerId: 'customer'}});
  });

  test('matched path rejects forbidden method TRACE with 400', async () => {
    mockContext({aiSettings: {providers: {p1: {url: 'https://api.example.com', key: 'sk-server'}}}, 'aiSettings.allowBrowserProxy': false});
    mockAuthOk();
    const httpSpy = jest.spyOn(utils, 'httpRequest').mockResolvedValue({response: {status: 200, headers: {}}, stream: Readable.from([])});
    const res = await postJson('/ai-proxy', {target: 'https://api.example.com/v1/chat', method: 'TRACE', headers: {}, data: '{}'});
    expect(res.status).toBe(400);
    expect(httpSpy).not.toHaveBeenCalled();
  });
});
