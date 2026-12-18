/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, expect, test} = require('@jest/globals');
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const sessionAccess = require('../../DocService/sources/sessionAccess');

const ctx = {tenant: 'session-access-test', getCfg: (_key, fallback) => fallback, logger: {debug() {}, warn() {}, error() {}}};

const connection = (user, extra = {}) => ({
  docId: 'session-access-doc',
  permissions: {edit: true},
  user: {idOriginal: 'u1', id: 'u11', username: 'User', indexUser: 1, ...user},
  ...extra
});

const constants = require('../../Common/sources/constants');

const stored = (...entries) => entries.map(([userIndex, callback]) => constants.CHAR_DELIMITER + JSON.stringify({userIndex, callback})).join('');
const wopiAuth = token => JSON.stringify({wopiSrc: 'https://wopi.example/files/1', access_token: token});

describe('what a session token fixes for a reconnect', () => {
  test('a viewer stays a viewer', () => {
    expect(sessionAccess.getSessionAccess(connection({view: true})).mode).toBe('view');
  });

  test('an editor stays an editor', () => {
    expect(sessionAccess.getSessionAccess(connection({view: false})).mode).toBe('edit');
  });

  test('the signed session token carries the mode and the hash of the callback, not the callback', async () => {
    const callback = 'https://host.example/track?u=1';
    const conn = connection({view: true}, {sessionTimeConnect: 1, callbackHash: sessionAccess.hashCallback(callback)});
    const decoded = jwt.decode(await docsCoServer.fillJwtByConnection(ctx, conn));
    expect(decoded.editorConfig.mode).toBe('view');
    expect(decoded.editorConfig.ds_sessionTimeConnect).toBe(1);
    expect(decoded.editorConfig.ds_callbackHash).toBe(sessionAccess.hashCallback(callback));
    expect(decoded.editorConfig).not.toHaveProperty('callbackUrl');
    expect(JSON.stringify(decoded)).not.toContain('host.example');
  });

  test('a connection without a callback gets the hash of none', () => {
    expect(sessionAccess.getSessionAccess(connection({view: true})).ds_callbackHash).toBe(sessionAccess.hashCallback(undefined));
  });
});

describe('where the callback address of a connection comes from', () => {
  const clientUrl = 'https://client.example/track';

  test('a reconnect cannot name one', () => {
    const data = {docid: 'd', documentCallbackUrl: clientUrl};
    sessionAccess.setCallbackUrlFromToken(data, {ds_sessionTimeConnect: 1});
    expect(data).not.toHaveProperty('documentCallbackUrl');
    expect(data.docid).toBe('d');
  });

  test('opening a document takes it from the token', () => {
    const data = {documentCallbackUrl: clientUrl};
    sessionAccess.setCallbackUrlFromToken(data, {callbackUrl: 'https://host.example/track'});
    expect(data.documentCallbackUrl).toBe('https://host.example/track');
  });

  test('opening a document is left to validateAuthToken when the token names none', () => {
    const data = {documentCallbackUrl: 'https://host.example/track'};
    sessionAccess.setCallbackUrlFromToken(data, {});
    expect(data.documentCallbackUrl).toBe('https://host.example/track');
  });

  const reconnect = (user, ownCallback, extra = {}) => {
    const data = {user, ...extra};
    sessionAccess.setCallbackUrlFromToken(data, {ds_sessionTimeConnect: 1, ds_callbackHash: sessionAccess.hashCallback(ownCallback)});
    return data;
  };
  const wopiRow = {callback: stored([1, JSON.stringify({fileInfo: {}})], [2, wopiAuth('token-of-2')], [3, wopiAuth('token-of-3')])};

  test('a reconnect gets back the one its user opened the document with', () => {
    const data = reconnect({indexUser: 2}, 'https://host.example/track?u=2');
    const row = {callback: stored([1, 'https://host.example/track?u=1'], [2, 'https://host.example/track?u=2'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(true);
    expect(data.documentCallbackUrl).toBe('https://host.example/track?u=2');
  });

  test('a reconnect is refused when its index belongs to another user after the row was created again', () => {
    // user A had index 1; the row was created again and user B opened the document as index 1
    const data = reconnect({indexUser: 1}, 'https://host.example/track?u=A', {documentCallbackUrl: clientUrl});
    const row = {callback: stored([1, 'https://host.example/track?u=B'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a reconnect is refused when the fallback entry is not its own', () => {
    const data = reconnect({indexUser: 5}, 'https://host.example/track?u=A');
    const row = {callback: stored([1, 'https://host.example/track?u=B'], [2, 'https://host.example/track?u=C'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a reconnect is refused when only another index holds the same callback', () => {
    // a restore keeps the index of its token, so its saves would look up index 5 again
    const data = reconnect({indexUser: 5}, 'https://host.example/track?u=A', {sessionId: 's'});
    const row = {callback: stored([1, 'https://host.example/track?u=B'], [2, 'https://host.example/track?u=A'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a reconnect to a document without a stored one is refused', () => {
    const data = reconnect({indexUser: 2}, 'https://host.example/track?u=2', {documentCallbackUrl: clientUrl});
    expect(sessionAccess.restoreCallbackUrl(ctx, data, null)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a session token from before the callback hash is refused', () => {
    const data = {user: {indexUser: 2}, documentCallbackUrl: clientUrl};
    sessionAccess.setCallbackUrlFromToken(data, {ds_sessionTimeConnect: 1});
    const row = {callback: stored([2, 'https://host.example/track?u=2'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a user who opened the document without a callback reconnects without one', () => {
    const data = reconnect({indexUser: 3}, undefined, {documentCallbackUrl: clientUrl});
    const row = {callback: stored([1, 'https://host.example/track?u=1'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(true);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('a user who opened the document without a callback is refused when its index now holds one', () => {
    // the row was created again: index 3 is now another user's
    const data = reconnect({indexUser: 3}, undefined, {documentCallbackUrl: clientUrl});
    const row = {callback: stored([3, 'https://host.example/track?u=other'])};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, row)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });

  test('opening a document keeps the one from its token', () => {
    const data = {user: {indexUser: 2}, documentCallbackUrl: 'https://host.example/new'};
    sessionAccess.setCallbackUrlFromToken(data, {callbackUrl: 'https://host.example/new'});
    expect(sessionAccess.restoreCallbackUrl(ctx, data, {callback: stored([1, 'https://host.example/old'])})).toBe(true);
    expect(data.documentCallbackUrl).toBe('https://host.example/new');
  });

  test('a message that only claims to be a reconnect gets nothing stored', () => {
    // sessionTimeConnect and the user index come from the client here, as in the WOPI branch
    const own = wopiAuth('own-token');
    const data = {sessionTimeConnect: 1, user: {indexUser: 3}, documentCallbackUrl: own};
    expect(sessionAccess.restoreCallbackUrl(ctx, data, wopiRow)).toBe(true);
    expect(data.documentCallbackUrl).toBe(own);
  });

  test('a WOPI reconnect gets back its own access token', () => {
    const data = reconnect({indexUser: 2}, wopiAuth('token-of-2'));
    expect(sessionAccess.restoreCallbackUrl(ctx, data, wopiRow)).toBe(true);
    expect(data.documentCallbackUrl).toBe(wopiAuth('token-of-2'));
  });

  test('a WOPI reconnect never gets the access token now stored under its index for another user', () => {
    const data = reconnect({indexUser: 3}, wopiAuth('own-token'));
    expect(sessionAccess.restoreCallbackUrl(ctx, data, wopiRow)).toBe(false);
    expect(data.documentCallbackUrl).toBeUndefined();
  });
});

describe('the callback stored for a user', () => {
  test.each([
    ['the entry of the user', stored([1, 'https://a.example/1'], [2, 'https://a.example/2']), 1, 'https://a.example/1'],
    ['nothing when the user has no entry', stored([1, 'https://a.example/1'], [2, 'https://a.example/2']), 7, undefined],
    ['the single address of the old format', 'https://a.example/old', 3, 'https://a.example/old'],
    ['entries after an address of the old format', 'https://a.example/old' + stored([2, 'https://a.example/2']), 2, 'https://a.example/2'],
    ['nothing for an empty column', '', 1, undefined],
    ['nothing for a missing column', undefined, 1, undefined],
    ['nothing for an entry that is no address', stored([1, 123]), 1, undefined]
  ])('%s', (_name, callbacks, userIndex, expected) => {
    expect(sessionAccess.findStoredCallbackUrl(callbacks, userIndex)).toBe(expected);
  });

  test('a WOPI user gets the own access token', () => {
    const callbacks = stored([1, JSON.stringify({fileInfo: {}})], [2, wopiAuth('token-of-2')], [3, wopiAuth('token-of-3')]);
    expect(sessionAccess.findStoredCallbackUrl(callbacks, 2)).toBe(wopiAuth('token-of-2'));
  });

  test('a WOPI user without an entry never gets the access token of another user', () => {
    const callbacks = stored([1, JSON.stringify({fileInfo: {}})], [2, wopiAuth('token-of-2')]);
    expect(sessionAccess.findStoredCallbackUrl(callbacks, 9)).toBeUndefined();
  });
});

describe('who may start a forced save or submit a form', () => {
  test.each([
    ['an editor', connection({view: false}), true],
    ['a form filler', connection({view: false}, {permissions: {edit: false, fillForms: true}}), true],
    ['a viewer', connection({view: true}), false],
    ['a viewer with download and print denied', connection({view: true}, {permissions: {edit: false, download: false, print: false}}), false],
    ['a connection without a user', {docId: 'd'}, false]
  ])('%s', (_name, conn, expected) => {
    expect(sessionAccess.mayStartSave(ctx, conn)).toBe(expected);
  });
});

describe('isWopiDocument', () => {
  test('a row with WOPI entries is a WOPI document', () => {
    expect(sessionAccess.isWopiDocument(stored([1, 'https://host.example/track'], [2, wopiAuth('token-of-2')]))).toBe(true);
  });

  test('a row with addresses only is not', () => {
    expect(sessionAccess.isWopiDocument(stored([1, 'https://host.example/track'], [2, 'https://host.example/track']))).toBe(false);
  });

  test('the old format counts by its one value', () => {
    expect(sessionAccess.isWopiDocument(wopiAuth('token'))).toBe(true);
    expect(sessionAccess.isWopiDocument('https://host.example/track')).toBe(false);
  });

  test('no row or a broken entry is not', () => {
    expect(sessionAccess.isWopiDocument(undefined)).toBe(false);
    expect(sessionAccess.isWopiDocument(constants.CHAR_DELIMITER + 'not json')).toBe(false);
  });
});
