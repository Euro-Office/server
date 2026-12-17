/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, expect, test} = require('@jest/globals');
const {getPluginSettings} = require('../../DocService/sources/ai/aiProxyHandler');

describe('AI plugin settings', () => {
  test('version comes from the tenant config', async () => {
    const ctx = {getCfg: (key, fallback) => (key === 'aiSettings.version' ? 4 : fallback)};
    expect((await getPluginSettings(ctx)).version).toBe(4);
  });

  test('version defaults to 3', async () => {
    const ctx = {getCfg: (_key, fallback) => fallback};
    expect((await getPluginSettings(ctx)).version).toBe(3);
  });
});
