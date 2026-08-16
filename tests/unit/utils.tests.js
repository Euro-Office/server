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

const {describe, test, expect} = require('@jest/globals');
const config = require('../../Common/node_modules/config');

const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');

const ctx = new operationContext.Context();
const minimumIterationsByteLength = 4;

describe('AES encryption & decryption', () => {
  test('Iterations range', async () => {
    const configuration = config.util.cloneDeep(config.get('aesEncrypt.config'));
    const encrypted = await utils.encryptPassword(ctx, 'secretstring');
    const {iterationsByteLength = 5} = configuration;

    const [iterationsHex] = encrypted.split(':');
    const iterations = parseInt(iterationsHex, 16);

    const iterationsLength = iterationsByteLength < minimumIterationsByteLength ? minimumIterationsByteLength : iterationsByteLength;
    expect(iterations).toBeGreaterThanOrEqual(Math.pow(10, iterationsLength - 1));
    expect(iterations).toBeLessThanOrEqual(Math.pow(10, iterationsLength) - 1);
  });

  test('Correct workflow', async () => {
    const encrypted = await utils.encryptPassword(ctx, 'secretstring');
    const decrypted = await utils.decryptPassword(ctx, encrypted);
    expect(decrypted).toEqual('secretstring');
  });
});

describe('getBaseUrlByRequest', () => {
  function makeRequest(headers, protocol = 'http') {
    const lowerCased = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    return {protocol, get: name => lowerCased[name.toLowerCase()]};
  }

  test('reports the external scheme and host', () => {
    const req = makeRequest({'x-forwarded-proto': 'https', 'x-forwarded-host': 'docs.example.com'});

    expect(utils.getBaseUrlByRequest(ctx, req)).toBe('https://docs.example.com');
  });

  // public proxy configs put the virtual path into X-Forwarded-Host itself, so a hostname-only check would break them
  test('keeps a virtual path encoded into X-Forwarded-Host', () => {
    const req = makeRequest({'x-forwarded-proto': 'https', 'x-forwarded-host': 'docs.example.com/documentserver-virtual-path'});

    expect(utils.getBaseUrlByRequest(ctx, req)).toBe('https://docs.example.com/documentserver-virtual-path');
  });

  test('keeps a virtual path passed as X-Forwarded-Prefix', () => {
    const req = makeRequest({
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'docs.example.com',
      'x-forwarded-prefix': '/documentserver-virtual-path'
    });

    expect(utils.getBaseUrlByRequest(ctx, req)).toBe('https://docs.example.com/documentserver-virtual-path');
  });

  test('keeps a host with an explicit port', () => {
    const req = makeRequest({'x-forwarded-host': 'docs.example.com:8443'});

    expect(utils.getBaseUrlByRequest(ctx, req)).toBe('http://docs.example.com:8443');
  });

  test('falls back to the Host header when no forwarded headers are sent', () => {
    const req = makeRequest({host: 'docs.example.com'});

    expect(utils.getBaseUrlByRequest(ctx, req)).toBe('http://docs.example.com');
  });
});
