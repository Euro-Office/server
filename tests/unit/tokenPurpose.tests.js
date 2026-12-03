/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, expect, test} = require('@jest/globals');
// The jsonwebtoken instance DocsCoServer uses.
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const utils = require('../../Common/sources/utils');
const docsCoServer = require('../../DocService/sources/DocsCoServer');

const {Browser, Inbox, Outbox, Session} = commonDefines.c_oAscSecretType;
// The tests use one value for every configured secret.
const CONFIGURED_SECRET = 'secret';

function makeCtx() {
  const ctx = new operationContext.Context();
  ctx.config = {services: {CoAuthoring: {token: {enable: {request: {inbox: true}}}}}};
  return ctx;
}

function makeRequest(body) {
  return {body: Buffer.from(JSON.stringify(body)), query: {}, get: () => undefined};
}

function integrationToken(payload) {
  return jwt.sign(payload, CONFIGURED_SECRET, {algorithm: 'HS256', expiresIn: 60});
}

function sessionToken(ctx) {
  const payload = {document: {key: 'doc1'}, editorConfig: {user: {id: 'u1'}}};
  return docsCoServer.signToken(ctx, payload, 'HS256', 60, Session);
}

describe('session tokens', () => {
  test('the configured secrets are equal in this setup', async () => {
    const ctx = makeCtx();
    expect(await tenantManager.getTenantSecret(ctx, Inbox)).toBe(CONFIGURED_SECRET);
    expect(await tenantManager.getTenantSecret(ctx, Browser)).toBe(CONFIGURED_SECRET);
  });

  test('are signed with a key that differs from the configured secret', async () => {
    const ctx = makeCtx();
    const key = await tenantManager.getTenantSecret(ctx, Session);
    expect(key).not.toBe(CONFIGURED_SECRET);
    expect(key).toBe(tenantManager.deriveSecret(CONFIGURED_SECRET, 'session'));
    expect(tenantManager.deriveSecret(CONFIGURED_SECRET, 'other')).not.toBe(key);
  });

  test('are accepted where a session token is expected', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, await sessionToken(ctx), Session);
    expect(res.decoded?.document?.key).toBe('doc1');
  });

  test('are not accepted as request tokens', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, await sessionToken(ctx), Inbox);
    expect(res.decoded).toBeNull();
    expect(res.code).toBe(constants.JWT_ERROR_CODE);
  });

  test('are not accepted as editor tokens', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, await sessionToken(ctx), Browser);
    expect(res.decoded).toBeNull();
  });

  test('do not authorize a request to the document server', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.getRequestParams(ctx, makeRequest({token: await sessionToken(ctx)}));
    expect(res.code).not.toBe(constants.NO_ERROR);
    expect(res.isDecoded).toBe(false);
  });

  test('a token signed by the integration is not accepted as a session token', async () => {
    const ctx = makeCtx();
    const token = integrationToken({document: {key: 'doc1'}, editorConfig: {user: {id: 'u1'}}});
    expect((await docsCoServer.checkJwt(ctx, token, Session)).decoded).toBeNull();
    expect((await docsCoServer.checkJwt(ctx, token, Browser)).decoded?.document?.key).toBe('doc1');
  });

  test('a token signed by the integration still authorizes a request', async () => {
    const ctx = makeCtx();
    const token = integrationToken({c: 'info', key: 'doc1'});
    const res = await docsCoServer.getRequestParams(ctx, makeRequest({token}));
    expect(res.code).toBe(constants.NO_ERROR);
    expect(res.params.key).toBe('doc1');
  });
});

describe('tokens for outgoing requests', () => {
  async function outboxToken(ctx, payload, inBody) {
    return utils.fillJwtForRequest(ctx, payload, await tenantManager.getTenantSecret(ctx, Outbox), inBody);
  }

  test('carry the purpose claim and still verify with the configured secret', async () => {
    const ctx = makeCtx();
    const decoded = jwt.verify(await outboxToken(ctx, {url: 'https://example.com/a.png'}, false), CONFIGURED_SECRET);
    expect(decoded.payload.url).toBe('https://example.com/a.png');
    expect(decoded[constants.JWT_PURPOSE_CLAIM]).toBe(constants.JWT_PURPOSE_OUTBOX);
  });

  test('keep the purpose claim when the payload sets the same name', async () => {
    const ctx = makeCtx();
    const decoded = jwt.verify(await outboxToken(ctx, {key: 'doc1', [constants.JWT_PURPOSE_CLAIM]: 'other'}, true), CONFIGURED_SECRET);
    expect(decoded.key).toBe('doc1');
    expect(decoded[constants.JWT_PURPOSE_CLAIM]).toBe(constants.JWT_PURPOSE_OUTBOX);
  });

  test('are not accepted as request tokens', async () => {
    const ctx = makeCtx();
    for (const token of [await outboxToken(ctx, {url: 'https://example.com/a.png'}, false), await outboxToken(ctx, {key: 'doc1', status: 2}, true)]) {
      const res = await docsCoServer.checkJwt(ctx, token, Inbox);
      expect(res.decoded).toBeNull();
      expect(res.code).toBe(constants.JWT_ERROR_CODE);
    }
  });

  test('are not accepted as editor tokens', async () => {
    const ctx = makeCtx();
    const res = await docsCoServer.checkJwt(ctx, await outboxToken(ctx, {url: 'https://example.com/a.png'}, false), Browser);
    expect(res.decoded).toBeNull();
  });

  test('do not authorize a request to the document server', async () => {
    const ctx = makeCtx();
    const token = await outboxToken(ctx, {url: 'https://example.com/a.js'}, false);
    for (const req of [makeRequest({token}), {body: Buffer.alloc(0), query: {}, get: h => ('Authorization' === h ? 'Bearer ' + token : undefined)}]) {
      const res = await docsCoServer.getRequestParams(ctx, req);
      expect(res.code).not.toBe(constants.NO_ERROR);
      expect(res.isDecoded).toBe(false);
    }
  });
});
