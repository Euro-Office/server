/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const http = require('http');
const config = require('../../Common/node_modules/config');
const express = require('express');
const {describe, test, expect, jest, beforeAll, beforeEach, afterAll, afterEach} = require('@jest/globals');

const {isDocbuilderEnabled} = require('../../DocService/sources/docbuilderEnable');
const {createCheckEnable} = require('../../DocService/sources/middleware/checkEnable');
const operationContext = require('../../Common/sources/operationContext');

function serverConfig(server) {
  return {services: {CoAuthoring: {server}}};
}

function contextWith(cfg) {
  const ctx = new operationContext.Context();
  ctx.config = cfg;
  jest.spyOn(ctx.logger, 'warn').mockImplementation(() => {});
  return ctx;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('isDocbuilderEnabled', () => {
  test('is off with the shipped config', () => {
    expect(config.get('services.CoAuthoring.server.docbuilderEnable')).toBe(false);
    expect(config.has('services.CoAuthoring.server.docbuilder.enable')).toBe(false);
    expect(isDocbuilderEnabled(contextWith(null))).toBe(false);
  });

  test.each([
    ['docbuilderEnable', {docbuilderEnable: true}],
    ['docbuilder.enable, the key of 9.3.9 and 9.3.10', {docbuilder: {enable: true}}],
    ['docbuilder.enable while docbuilderEnable is false', {docbuilderEnable: false, docbuilder: {enable: true}}]
  ])('is on with %s set to true', (_name, server) => {
    const ctx = contextWith(serverConfig(server));
    expect(isDocbuilderEnabled(ctx)).toBe(true);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['the string "true"', 'true'],
    ['the string "false"', 'false'],
    ['the number 1', 1]
  ])('stays off and warns when a key is %s', (_name, value) => {
    for (const server of [{docbuilderEnable: value}, {docbuilder: {enable: value}}]) {
      const ctx = contextWith(serverConfig(server));
      expect(isDocbuilderEnabled(ctx)).toBe(false);
      expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
    }
  });

  test('does not warn when both keys are false', () => {
    const ctx = contextWith(serverConfig({docbuilderEnable: false, docbuilder: {enable: false}}));
    expect(isDocbuilderEnabled(ctx)).toBe(false);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});

describe('POST /docbuilder gate', () => {
  let server;
  let url;
  let tenantConfig;
  let handlerCalls;

  beforeAll(async () => {
    const app = express();
    app.post('/docbuilder', createCheckEnable('checkDocbuilderEnable', 403, isDocbuilderEnabled), (req, res) => {
      handlerCalls++;
      res.sendStatus(200);
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/docbuilder`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    handlerCalls = 0;
    jest.spyOn(operationContext.Context.prototype, 'initFromRequest').mockImplementation(() => {});
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
      this.config = tenantConfig;
    });
  });

  test('refuses the request with the shipped config', async () => {
    tenantConfig = null;
    expect((await fetch(url, {method: 'POST', body: 'x'})).status).toBe(403);
    expect(handlerCalls).toBe(0);
  });

  test('passes the request for a tenant that switched it on', async () => {
    tenantConfig = serverConfig({docbuilder: {enable: true}});
    expect((await fetch(url, {method: 'POST', body: 'x'})).status).toBe(200);
    expect(handlerCalls).toBe(1);
  });
});
