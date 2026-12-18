// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

'use strict';

const {describe, expect, test} = require('@jest/globals');
const sessionAccess = require('../../DocService/sources/sessionAccess');
const constants = require('../../Common/sources/constants');

const ctx = {logger: {warn() {}}};
const own = 'https://host.example/track?u=own';
const other = 'https://host.example/track?u=other';

describe('checkSessionCallback', () => {
  test('the stored callback is used when it is the one of the session', () => {
    expect(sessionAccess.checkSessionCallback(ctx, own, sessionAccess.hashCallback(own))).toEqual({ok: true, callback: own});
  });

  test("another user's callback under the same index is refused", () => {
    expect(sessionAccess.checkSessionCallback(ctx, other, sessionAccess.hashCallback(own))).toEqual({ok: false, callback: undefined});
  });

  test('no stored callback is refused when the session had one', () => {
    expect(sessionAccess.checkSessionCallback(ctx, '', sessionAccess.hashCallback(own)).ok).toBe(false);
    expect(sessionAccess.checkSessionCallback(ctx, undefined, sessionAccess.hashCallback(own)).ok).toBe(false);
  });

  test('a session without a callback gets none', () => {
    expect(sessionAccess.checkSessionCallback(ctx, '', sessionAccess.hashCallback(undefined))).toEqual({ok: true, callback: undefined});
    expect(sessionAccess.checkSessionCallback(ctx, undefined, sessionAccess.hashCallback(undefined))).toEqual({ok: true, callback: undefined});
  });

  test('a session without a callback is refused when its index holds a callback', () => {
    expect(sessionAccess.checkSessionCallback(ctx, other, sessionAccess.hashCallback(undefined))).toEqual({ok: false, callback: undefined});
  });

  test('a session token without the hash is refused', () => {
    expect(sessionAccess.checkSessionCallback(ctx, own, undefined).ok).toBe(false);
    expect(sessionAccess.checkSessionCallback(ctx, own, 42).ok).toBe(false);
  });
});

describe('isWopiDocument', () => {
  const stored = (...entries) => entries.map(([userIndex, callback]) => constants.CHAR_DELIMITER + JSON.stringify({userIndex, callback})).join('');
  const wopiAuth = token => JSON.stringify({wopiSrc: 'https://wopi.example/files/1', access_token: token});

  test('a row with WOPI entries is a WOPI document', () => {
    expect(sessionAccess.isWopiDocument(stored([1, own], [2, wopiAuth('token-of-2')]))).toBe(true);
  });

  test('a row with addresses only is not', () => {
    expect(sessionAccess.isWopiDocument(stored([1, own], [2, other]))).toBe(false);
  });

  test('the old format counts by its one value', () => {
    expect(sessionAccess.isWopiDocument(wopiAuth('token'))).toBe(true);
    expect(sessionAccess.isWopiDocument(own)).toBe(false);
  });

  test('no row or a broken entry is not', () => {
    expect(sessionAccess.isWopiDocument(undefined)).toBe(false);
    expect(sessionAccess.isWopiDocument(constants.CHAR_DELIMITER + 'not json')).toBe(false);
  });
});
