/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const {afterAll, describe, expect, jest, test} = require('@jest/globals');
const operationContext = require('../../Common/sources/operationContext');
const metaRouter = require('../../DocService/sources/routes/meta');

describe('GET /meta/config', () => {
  const webApps = fs.mkdtempSync(path.join(os.tmpdir(), 'web-apps-'));
  afterAll(() => fs.rmSync(webApps, {recursive: true, force: true}));

  test('returns canonical BCP 47 locale tags and keeps invalid ones', async () => {
    const localeDir = path.join(webApps, 'apps', 'documenteditor', 'main', 'locale');
    fs.mkdirSync(localeDir, {recursive: true});
    for (const name of ['en', 'zh-tw', 'sr-cyrl', 'pt-pt', 'not_a_tag']) {
      fs.writeFileSync(path.join(localeDir, name + '.json'), '{}');
    }
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockImplementation(async function () {
      this.config = {services: {CoAuthoring: {server: {static_content: {'/web-apps': {path: webApps}}}}}};
    });
    const app = express().use('/meta', metaRouter);
    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/meta/config`);
      expect((await res.json()).langs).toEqual(['en', 'not_a_tag', 'pt-PT', 'sr-Cyrl', 'zh-TW']);
    } finally {
      server.close();
    }
  });
});
