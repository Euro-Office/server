/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
// The jsonwebtoken instance DocsCoServer uses.
const jwt = require('../../DocService/node_modules/jsonwebtoken');
// The config instance converterservice reads.
const config = require('../../DocService/node_modules/config');
const operationContext = require('../../Common/sources/operationContext');
const taskResult = require('../../DocService/sources/taskresult');
const converterService = require('../../DocService/sources/converterservice');

// The tests use one value for every configured secret.
const CONFIGURED_SECRET = 'secret';

function tenantConfig(docbuilder) {
  const server = {tokenRequiredParams: true};
  if (docbuilder !== undefined) {
    server.docbuilder = docbuilder;
  }
  return {services: {CoAuthoring: {server, token: {enable: {request: {inbox: true}}}}}};
}

function signedToken(payload) {
  return jwt.sign(payload, CONFIGURED_SECRET, {algorithm: 'HS256', expiresIn: 60});
}

function makeRequest(body) {
  return {body: Buffer.from(JSON.stringify(body)), query: {}, headers: {}, cookies: {}, get: () => undefined};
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
    }
  };
}

// A valid builder request with a script URL.
const scriptToken = () => signedToken({async: false, url: 'https://host.example/script.docbuilder'});
// A valid token with a file URL.
const fileUrlToken = () => signedToken({fileType: 'docx', url: 'https://host.example/a.docx'});

describe('POST /docbuilder', () => {
  let taskCreated;

  function useConfig(config) {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
      this.config = config;
    });
  }

  beforeEach(() => {
    taskCreated = false;
    // Stop at the first step that would start a builder job.
    jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* () {
      taskCreated = true;
      yield Promise.reject(new Error('builder job not started in this test'));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('is off by default', () => {
    expect(config.get('services.CoAuthoring.server.docbuilder.enable')).toBe(false);
  });

  test.each([
    ['a builder script token', scriptToken],
    ['a file URL token', fileUrlToken]
  ])('does not start a job for %s when the Document Builder API is off', async (_name, token) => {
    useConfig(tenantConfig({enable: false}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: token()}), res);
    expect(taskCreated).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  test.each([
    ['the string "false"', 'false'],
    ['the string "true"', 'true'],
    ['the number 1', 1]
  ])('does not start a job when the setting is %s', async (_name, value) => {
    useConfig(tenantConfig({enable: value}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: fileUrlToken()}), res);
    expect(taskCreated).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  test('does not start a job when the setting is missing from the tenant config', async () => {
    useConfig(tenantConfig(undefined));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: fileUrlToken()}), res);
    expect(taskCreated).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  test.each([
    ['document', {document: {key: 'k', url: 'https://host.example/a.docx'}, editorConfig: {mode: 'view'}}],
    ['editorConfig', {editorConfig: {mode: 'view'}, url: 'https://host.example/script.docbuilder'}],
    ['fileInfo', {fileInfo: {LastModifiedTime: '1'}, url: 'https://host.example/script.docbuilder'}],
    ['a ds_ field', {ds_sessionId: 's', url: 'https://host.example/script.docbuilder'}],
    ['document in its payload', {payload: {document: {key: 'k'}}, url: 'https://host.example/script.docbuilder'}],
    ['document in its query', {query: {document: {key: 'k'}}, url: 'https://host.example/script.docbuilder'}]
  ])('does not start a job for a token with %s when the Document Builder API is on', async (_name, payload) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: signedToken(payload)}), res);
    expect(taskCreated).toBe(false);
    expect(res.statusCode).not.toBe(404);
  });

  test('looks only at the token, not at fields sent next to it', async () => {
    const tenant = tenantConfig({enable: true});
    tenant.services.CoAuthoring.server.tokenRequiredParams = false;
    useConfig(tenant);
    const res = makeResponse();
    await converterService.builder(makeRequest({token: scriptToken(), document: {key: 'k'}}), res);
    expect(taskCreated).toBe(true);
  });

  test('handles requests when an admin switched it on', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: fileUrlToken()}), res);
    expect(taskCreated).toBe(true);
    expect(res.statusCode).not.toBe(404);
  });
});
