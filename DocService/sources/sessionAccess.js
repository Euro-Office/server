/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

// A reconnect takes back the callback stored under the user index of its
// session token. Indexes start again at 1 when the document row is created
// again, so the entry under that index can belong to another user. The session
// token therefore carries a hash of the connection's callback (not the callback
// itself, which holds the access token for WOPI), and a reconnect gets the
// stored callback only when it matches.

const crypto = require('crypto');
const constants = require('../../Common/sources/constants');

/**
 * @param {string} [callback] - callback of a connection, undefined when it has none
 * @returns {string} hash for the session token
 */
function hashCallback(callback) {
  return crypto
    .createHash('sha256')
    .update('string' === typeof callback ? callback : '')
    .digest('base64url');
}

/**
 * Checks the callback a reconnect found under its user index against the hash
 * in its session token.
 * @param {object} ctx - operation context
 * @param {string} [storedCallback] - callback stored under the user index of the token
 * @param {*} expectedHash - ds_callbackHash of the session token
 * @returns {{ok: boolean, callback: (string|undefined)}} the callback to use when ok
 */
function checkSessionCallback(ctx, storedCallback, expectedHash) {
  if ('string' !== typeof expectedHash) {
    ctx.logger.warn('checkSessionCallback: session token without callback hash');
    return {ok: false, callback: undefined};
  }
  if (expectedHash === hashCallback(undefined)) {
    //the user opened the document without a callback, so an entry under its index is another user's
    const ok = !storedCallback;
    if (!ok) {
      ctx.logger.warn('checkSessionCallback: a callback is stored under the index of a session without one');
    }
    return {ok, callback: undefined};
  }
  if ('string' === typeof storedCallback && storedCallback && hashCallback(storedCallback) === expectedHash) {
    return {ok: true, callback: storedCallback};
  }
  ctx.logger.warn('checkSessionCallback: the stored callback is not the one of the session');
  return {ok: false, callback: undefined};
}

/**
 * Whether the stored callbacks of a document are WOPI entries, which hold the
 * WOPI parameters as JSON instead of an address.
 * @param {string} [callbacksStr] - callback column of the document row
 * @returns {boolean} true when an entry is a WOPI one
 */
function isWopiDocument(callbacksStr) {
  if (!callbacksStr || 'string' !== typeof callbacksStr) {
    return false;
  }
  const start = callbacksStr.indexOf(constants.CHAR_DELIMITER);
  if (-1 === start) {
    return callbacksStr.startsWith('{');
  }
  return callbacksStr
    .substring(start + 1)
    .split(constants.CHAR_DELIMITER)
    .some(entryStr => {
      try {
        const callback = JSON.parse(entryStr).callback;
        return 'string' === typeof callback && callback.startsWith('{');
      } catch (_err) {
        return false;
      }
    });
}

module.exports = {hashCallback, checkSessionCallback, isWopiDocument};
