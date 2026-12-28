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

describe('forgotten partial output', () => {
  const name = 'output';

  test('has its own name next to the regular forgotten file', () => {
    expect(utils.getForgottenPartialName(name)).toEqual('output-partial');
  });

  test.each([
    ['docId/output-partial.docx', true],
    ['docId/output-partial', true],
    ['/tmp/source/output-partial.xlsx', true],
    ['docId/output.docx', false],
    ['docId/output', false],
    ['docId/output-partial.docx/other.docx', false],
    ['docId/custom.docx', false]
  ])('isForgottenPartial(%s) is %s', (file, expected) => {
    expect(utils.isForgottenPartial(file, name)).toEqual(expected);
  });

  test('follows the configured forgotten file name', () => {
    expect(utils.isForgottenPartial('docId/saved-partial.docx', 'saved')).toEqual(true);
    expect(utils.isForgottenPartial('docId/output-partial.docx', 'saved')).toEqual(false);
  });

  test('getForgottenRegular keeps every file except the partial output', () => {
    const list = ['docId/output-partial.docx', 'docId/output.docx', 'docId/custom.docx'];
    expect(utils.getForgottenRegular(list, name)).toEqual(['docId/output.docx', 'docId/custom.docx']);
    expect(utils.getForgottenRegular(['docId/output-partial.docx'], name)).toEqual([]);
    expect(utils.getForgottenRegular([], name)).toEqual([]);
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

describe('isUrlInAllowList', () => {
  test.each([
    // Exact origin
    ['https://nc.example.com', 'https://nc.example.com/index.php/f.docx'],
    ['https://nc.example.com/', 'https://nc.example.com/f.docx'],
    // Host case and default port are normalized on both sides
    ['https://NC.example.com:443', 'https://nc.example.com/f.docx'],
    ['https://nc.example.com', 'https://nc.example.com:443/f.docx'],
    ['http://nc.example.com:8080', 'http://nc.example.com:8080/f.docx'],
    ['http://[::1]:8080', 'http://[::1]:8080/f.docx'],
    // Path prefix on a segment boundary
    ['https://nc.example.com/apps', 'https://nc.example.com/apps'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/f.docx?x=1'],
    ['https://nc.example.com/apps/', 'https://nc.example.com/apps/sub/f.docx'],
    // Encoded characters elsewhere are fine when the whole origin is allowed
    ['https://nc.example.com', 'https://nc.example.com/a%2fb/f.docx'],
    ['https://nc.example.com', 'https://nc.example.com/a;b/100%25.docx'],
    // ";" and "%" in the query do not matter below a path-scoped entry
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/f.docx?a=1;b=100%25']
  ])('allows %s -> %s', (allowEntry, url) => {
    expect(utils.isUrlInAllowList(url, allowEntry)).toBe(true);
  });

  test.each([
    // Allowed host as userinfo, real host is 169.254.169.254
    ['https://nc.example.com', 'https://nc.example.com@169.254.169.254/'],
    ['https://nc.example.com', 'https://nc.example.com:443@169.254.169.254/'],
    // Userinfo on the allowed host itself
    ['https://nc.example.com', 'https://user:pass@nc.example.com/'],
    // Allowed host as prefix of an attacker domain
    ['https://nc.example.com', 'https://nc.example.com.attacker.net/'],
    ['https://nc.example.com', 'https://nc.example.comattacker.net/'],
    // Subdomain of the allowed host, and the other way round
    ['https://nc.example.com', 'https://sub.nc.example.com/'],
    ['https://example.com', 'https://nc.example.com/'],
    // Port mismatch, including a port that has the allowed port as prefix
    ['http://nc.example.com:4668', 'http://nc.example.com:46681/'],
    ['http://nc.example.com:4668', 'http://nc.example.com/'],
    ['https://nc.example.com', 'https://nc.example.com:8443/'],
    // Scheme mismatch
    ['https://nc.example.com', 'http://nc.example.com/'],
    ['http://nc.example.com', 'https://nc.example.com/'],
    // Allowed path as prefix of another path segment
    ['https://nc.example.com/apps', 'https://nc.example.com/appsevil'],
    ['https://nc.example.com/apps/', 'https://nc.example.com/apps'],
    // Path traversal out of the allowed path
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/../admin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/%2e%2e/admin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/%2E%2E/admin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/.%2e/admin'],
    // Encoded slash or backslash that a gateway may decode
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/..%2fadmin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps%2f..%2fadmin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/..%5cadmin'],
    // Double-encoded dot or slash that a gateway decoding twice turns into "../"
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/%252e%252e/admin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/..%252fadmin'],
    // Path parameters: Tomcat and Spring resolve "..;" to ".."
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/..;/admin'],
    ['https://nc.example.com/apps', 'https://nc.example.com/apps/..%3b/admin'],
    // Raw backslash is a path separator for http(s)
    ['https://nc.example.com/apps', 'https://nc.example.com/apps\\..\\admin'],
    // Entry without scheme is invalid and matches nothing
    ['nc.example.com', 'https://nc.example.com/'],
    ['nc.example.com:443', 'https://nc.example.com/'],
    ['//nc.example.com', 'https://nc.example.com/'],
    // Scheme-only prefix entries matched every URL before, now they match nothing
    ['https://', 'https://nc.example.com/'],
    ['http', 'http://nc.example.com/'],
    // An empty entry (e.g. from an unset template variable) matched every URL before
    ['', 'http://169.254.169.254/'],
    // Entry with userinfo, query or fragment is invalid
    ['https://user@nc.example.com', 'https://user@nc.example.com/'],
    ['https://nc.example.com/?a=1', 'https://nc.example.com/?a=1'],
    ['https://nc.example.com/#x', 'https://nc.example.com/'],
    // Non-http(s) schemes
    ['file:///etc', 'file:///etc/passwd'],
    ['https://nc.example.com', 'ftp://nc.example.com/'],
    // Unparsable or missing values
    ['https://nc.example.com', 'not a url'],
    ['https://nc.example.com', undefined],
    [undefined, 'https://nc.example.com/'],
    [null, 'https://nc.example.com/']
  ])('blocks %s -> %s', (allowEntry, url) => {
    expect(utils.isUrlInAllowList(url, allowEntry)).toBe(false);
  });
});

describe('isUrlUnderBase', () => {
  test.each([
    ['https://api.example.com/v1/chat', 'https://api.example.com', true],
    ['https://api.example.com/v1/chat', new URL('https://api.example.com/v1'), true],
    ['https://api.example.com/v1beta/models', 'https://api.example.com/v1', false],
    ['https://api.example.com/v1/..%2fadmin', 'https://api.example.com/v1', false],
    ['https://api.example.com@169.254.169.254/', 'https://api.example.com', false],
    ['https://user:pass@api.example.com/', 'https://api.example.com', false],
    // base is only parsed; callers validate their own config
    ['https://api.example.com/v1/chat', 'https://api.example.com/v1?ignored=1', true],
    ['ftp://api.example.com/', 'ftp://api.example.com', false],
    ['https://api.example.com/', 'not a url', false],
    ['not a url', 'https://api.example.com', false],
    [undefined, 'https://api.example.com', false],
    ['https://api.example.com/', undefined, false]
  ])('%s under %s -> %s', (target, base, expected) => {
    expect(utils.isUrlUnderBase(target, base)).toBe(expected);
  });
});

describe('isAllowDirectRequest', () => {
  function createDirectIfInContext(directIfIn) {
    const warnings = [];
    const mockCtx = {
      getCfg(key, defaultValue) {
        return key === 'externalRequest.directIfIn' ? directIfIn : defaultValue;
      },
      logger: {
        debug() {},
        warn(...args) {
          warnings.push(args);
        }
      }
    };
    return {mockCtx, warnings};
  }

  test('matches any valid entry of the allowList', () => {
    const {mockCtx, warnings} = createDirectIfInContext({
      allowList: ['https://other.example.com', 'https://nc.example.com/apps'],
      jwtToken: false
    });
    expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com/apps/f.docx', false)).toBe(true);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com@169.254.169.254/', false)).toBe(false);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com.attacker.net/apps/f.docx', false)).toBe(false);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://other.example.com@169.254.169.254/', false)).toBe(false);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://other.example.com.attacker.net/', false)).toBe(false);
    expect(warnings).toHaveLength(0);
  });

  test('ignores entries without scheme and warns about them', () => {
    const {mockCtx, warnings} = createDirectIfInContext({
      allowList: ['nc.example.com', 'https://other.example.com'],
      jwtToken: false
    });
    expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com/f.docx', false)).toBe(false);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://other.example.com/f.docx', false)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toEqual([0]);
  });

  test('warns once per allowList and does not log the entries', () => {
    const allowList = ['https://user:s3cret@nc.example.com', 'https://other.example.com'];
    const {mockCtx, warnings} = createDirectIfInContext({allowList, jwtToken: false});
    for (let i = 0; i < 3; ++i) {
      expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com/f.docx', false)).toBe(false);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toEqual([0]);
    expect(JSON.stringify(warnings)).not.toContain('s3cret');

    // A reloaded config is a new array and is checked again
    const reloaded = createDirectIfInContext({allowList: [...allowList], jwtToken: false});
    utils.isAllowDirectRequest(reloaded.mockCtx, 'https://nc.example.com/f.docx', false);
    expect(reloaded.warnings).toHaveLength(1);
  });

  test('an empty-string entry matches nothing', () => {
    const {mockCtx} = createDirectIfInContext({allowList: [''], jwtToken: false});
    expect(utils.isAllowDirectRequest(mockCtx, 'http://169.254.169.254/', false)).toBe(false);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://nc.example.com/f.docx', false)).toBe(false);
  });

  test('a non-empty allowList takes precedence over jwtToken', () => {
    const {mockCtx} = createDirectIfInContext({allowList: ['https://nc.example.com'], jwtToken: true});
    expect(utils.isAllowDirectRequest(mockCtx, 'https://evil.example.com/', true)).toBe(false);
  });

  test('falls back to the jwtToken flag when the allowList is empty', () => {
    const {mockCtx} = createDirectIfInContext({allowList: [], jwtToken: true});
    expect(utils.isAllowDirectRequest(mockCtx, 'https://evil.example.com/', true)).toBe(true);
    expect(utils.isAllowDirectRequest(mockCtx, 'https://evil.example.com/', false)).toBe(false);
  });
});
