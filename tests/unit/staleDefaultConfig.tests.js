/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterAll, beforeAll, describe, expect, test} = require('@jest/globals');
const {execFileSync} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_DIR = path.resolve(__dirname, '../../Common/config');
const DOC_SERVICE_DIR = path.resolve(__dirname, '../../DocService');

// Keys added after 9.3.8, read when the module loads.
const NEW_KEYS = [
  ['wopi', 'sendAuthorizationHeader'],
  ['wopi', 'requireIpFilterRule'],
  ['wopi', 'pinFirstHost'],
  ['services', 'CoAuthoring', 'server', 'docbuilderEnable'],
  ['services', 'CoAuthoring', 'server', 'convertServiceEnable'],
  ['services', 'CoAuthoring', 'token', 'purposeCheck'],
  ['services', 'CoAuthoring', 'token', 'requireOperationForUnsignedSource']
];

// server.js starts listening on load, so it is covered through its sibling reads in routes/meta.js.
const MODULES = ['wopiUtils', 'wopiEgress', 'jwtService', 'routes/meta'];

describe('default.json kept from an older release', () => {
  let staleConfigDir;

  beforeAll(() => {
    staleConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-config-'));
    fs.cpSync(CONFIG_DIR, staleConfigDir, {recursive: true});
    const defaultsPath = path.join(staleConfigDir, 'default.json');
    const defaults = JSON.parse(fs.readFileSync(defaultsPath, 'utf8'));
    for (const keyPath of NEW_KEYS) {
      const parent = keyPath.slice(0, -1).reduce((node, key) => node[key], defaults);
      delete parent[keyPath[keyPath.length - 1]];
    }
    fs.writeFileSync(defaultsPath, JSON.stringify(defaults));
  });

  afterAll(() => {
    fs.rmSync(staleConfigDir, {recursive: true, force: true});
  });

  test.each(MODULES)('%s loads without the new keys', moduleName => {
    expect(() =>
      execFileSync(process.execPath, ['-e', `require('./sources/${moduleName}')`], {
        cwd: DOC_SERVICE_DIR,
        env: {...process.env, NODE_CONFIG_DIR: staleConfigDir},
        stdio: 'pipe'
      })
    ).not.toThrow();
  });
});
