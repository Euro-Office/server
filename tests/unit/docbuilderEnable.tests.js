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

function makeRequest(body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {body: Buffer.from(raw), query: {}, headers, cookies: {}, get: name => headers[name.toLowerCase()]};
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

const SCRIPT_URL = 'https://host.example/script.docbuilder';
// A valid builder request with a script URL.
const scriptToken = () => signedToken({async: false, url: SCRIPT_URL});
// A valid builder request for a given document key.
const keyedScriptToken = () => signedToken({async: false, key: 'bld_key', url: SCRIPT_URL, argument: {name: 'value'}});
// A token an integration signs for the editors with a file URL (insert image, mail merge, requested document).
const fileUrlToken = () => signedToken({fileType: 'docx', url: 'https://host.example/a.docx'});

describe('POST /docbuilder', () => {
  let taskCreated;
  let jobStart;

  function useConfig(config) {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
      this.config = config;
    });
  }

  beforeEach(() => {
    taskCreated = false;
    jobStart = undefined;
    // Stop at the first step that would start a builder job: a request without key creates a random key task,
    // a request with key upserts its task.
    jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* () {
      taskCreated = true;
      jobStart = 'addRandomKeyTask';
      yield Promise.reject(new Error('builder job not started in this test'));
    });
    jest.spyOn(taskResult, 'upsert').mockImplementation(() => {
      taskCreated = true;
      jobStart = 'upsert';
      return Promise.reject(new Error('builder job not started in this test'));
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

  // Tokens an integration signs for the editors in the browser; each carries one field that no builder request has.
  const editorTokens = [
    ['fileType (a file URL token)', {fileType: 'docx', url: SCRIPT_URL}],
    ['images (an image list token)', {images: [{url: 'https://host.example/a.png'}], url: SCRIPT_URL}],
    ['version (a version history token)', {version: 2, url: SCRIPT_URL}],
    ['changesUrl (a version history token)', {changesUrl: 'https://host.example/changes.zip', url: SCRIPT_URL}],
    ['previous (a version history token)', {previous: {key: 'p', url: 'https://host.example/p.docx'}, url: SCRIPT_URL}],
    ['path (a reference token)', {path: 'Documents/a.xlsx', url: SCRIPT_URL}],
    ['referenceData (a reference token)', {referenceData: {fileKey: '1', instanceId: 'i'}, url: SCRIPT_URL}],
    ['fileType in its payload', {payload: {fileType: 'docx'}, url: SCRIPT_URL}],
    ['version in its query', {query: {version: 2}, url: SCRIPT_URL}]
  ];

  test.each(editorTokens)('answers a token with %s like an invalid token when the Document Builder API is on', async (_name, payload) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: signedToken(payload)}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  test.each(editorTokens)('answers a token with %s and a key like an invalid token', async (_name, payload) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: signedToken({...payload, key: 'bld_key'})}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  test('answers an editor token in the Authorization header with a script body like an invalid token', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    const token = signedToken({images: [{url: 'https://host.example/a.png'}]});
    await converterService.builder(makeRequest('builder.CreateFile("docx");', {authorization: 'Bearer ' + token}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  test('starts a job for a builder token in the Authorization header with a script body', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    const token = signedToken({async: false});
    await converterService.builder(makeRequest('builder.CreateFile("docx");', {authorization: 'Bearer ' + token}), res);
    expect(jobStart).toBe('addRandomKeyTask');
  });

  test('answers a URL hash token without expiry in the Authorization header with a script body like an invalid token', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    // An integration signs such a token into the download and callback URLs of the editor config.
    const token = jwt.sign({action: 'download', fileId: 1, userId: 'u'}, CONFIGURED_SECRET, {algorithm: 'HS256', noTimestamp: true});
    await converterService.builder(makeRequest('builder.CreateFile("docx");', {authorization: 'Bearer ' + token}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  // Tokens with a field that a builder request does not use, at the top level or in a merged part.
  const nonBuilderTokens = [
    ['a URL hash (action, fileId, userId)', {action: 'track', fileId: 1, userId: 'u', url: SCRIPT_URL}],
    ['action as its only other field', {action: 'download', url: SCRIPT_URL}],
    ['an unknown field in its payload', {payload: {url: SCRIPT_URL, name: 'value'}}],
    ['an unknown field in its query', {query: {url: SCRIPT_URL, name: 'value'}}]
  ];

  test.each(nonBuilderTokens)('answers a token with %s like an invalid token', async (_name, payload) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: signedToken(payload)}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  test.each(nonBuilderTokens)('answers a token with %s and a key like an invalid token', async (_name, payload) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: signedToken({...payload, key: 'bld_key'})}), res);
    expect(taskCreated).toBe(false);
    expect(JSON.parse(res.body).error).toBe(-8);
  });

  // Builder requests that use every field a builder request may carry, including the registered claims.
  const registeredClaims = () => ({iss: 'integration', sub: 'builder', aud: 'documentserver', nbf: Math.floor(Date.now() / 1000) - 10, jti: 'id'});
  const builderTokens = [
    [
      'with a key and every registered claim',
      () => ({async: false, key: 'bld_key', url: SCRIPT_URL, argument: {name: 'value'}, ...registeredClaims()}),
      'upsert'
    ],
    [
      'without a key and with every registered claim',
      () => ({async: false, url: SCRIPT_URL, argument: {name: 'value'}, ...registeredClaims()}),
      'addRandomKeyTask'
    ],
    ['in its payload', () => ({payload: {async: false, key: 'bld_key', url: SCRIPT_URL, argument: {name: 'value'}}}), 'upsert'],
    ['in its query', () => ({query: {async: false, url: SCRIPT_URL, argument: {name: 'value'}}}), 'addRandomKeyTask']
  ];

  test.each(builderTokens)('starts a job for a builder request %s', async (_name, payload, expectedJobStart) => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    // signedToken adds iat and exp.
    await converterService.builder(makeRequest({token: signedToken(payload())}), res);
    expect(jobStart).toBe(expectedJobStart);
  });

  test('starts a job for a builder token with a payload in the Authorization header with a script body', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    const token = signedToken({payload: {async: false}});
    await converterService.builder(makeRequest('builder.CreateFile("docx");', {authorization: 'Bearer ' + token}), res);
    expect(jobStart).toBe('addRandomKeyTask');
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
    await converterService.builder(makeRequest({token: scriptToken()}), res);
    expect(jobStart).toBe('addRandomKeyTask');
    expect(res.statusCode).not.toBe(404);
  });

  test('handles a builder request with a key when an admin switched it on', async () => {
    useConfig(tenantConfig({enable: true}));
    const res = makeResponse();
    await converterService.builder(makeRequest({token: keyedScriptToken()}), res);
    expect(jobStart).toBe('upsert');
    expect(res.statusCode).not.toBe(404);
  });
});
