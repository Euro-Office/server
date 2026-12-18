/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

// What a connection may do is settled by the token it opens the document with.
// The helpers here keep a later reconnect and a save within that.

const crypto = require('crypto');
const constants = require('../../Common/sources/constants');

// The auth messages that were filled from a session token, with the callback
// hash of that token. Kept here and not as a field of the message, because the
// message comes from the client.
const sessionAuthMessages = new WeakMap();

/**
 * Hash of the callback a connection uses, for its session token.
 * For WOPI the callback holds the user's access token, so the token carries
 * only the hash and never the callback itself.
 * @param {string} [callback] - callback of the connection
 * @returns {string} hash, also for a connection without a callback
 */
function hashCallback(callback) {
  return crypto
    .createHash('sha256')
    .update('string' === typeof callback ? callback : '')
    .digest('base64url');
}

/**
 * The part of a connection's rights that its session token has to carry.
 * A reconnect is authorised by the session token alone, so without the mode in
 * it the client would decide on its own whether it comes back as an editor.
 * The callback hash lets a reconnect check that the callback stored under its
 * user index is still the one of its user (indexes start again at 1 when the
 * document row is created again).
 * @param {object} conn - connection
 * @returns {{mode: string, ds_callbackHash: string}} fields for editorConfig of the session token
 */
function getSessionAccess(conn) {
  return {mode: conn.user?.view ? 'view' : 'edit', ds_callbackHash: conn.callbackHash ?? hashCallback(undefined)};
}

/**
 * Takes the callback address for a connection from its token.
 * A session token names none, and the client is not to name one in its place:
 * restoreCallbackUrl puts back the one stored when the document was opened.
 * The token a document is opened with is checked before (validateAuthToken).
 * @param {object} data - auth message from the client
 * @param {object} editorConfig - editorConfig of the decoded token
 */
function setCallbackUrlFromToken(data, editorConfig) {
  if (null != editorConfig.callbackUrl) {
    data.documentCallbackUrl = editorConfig.callbackUrl;
  } else if (undefined !== editorConfig.ds_sessionTimeConnect) {
    delete data.documentCallbackUrl;
  }
  if (undefined !== editorConfig.ds_sessionTimeConnect) {
    sessionAuthMessages.set(data, editorConfig.ds_callbackHash);
  }
}

/**
 * Finds the callback that was stored for one user of a document.
 * Each user that opens a document adds an entry, under the user's index. Only
 * the user's own entry will do: another one holds another user's callback (for
 * WOPI, that user's access token), and a reconnect that restores its session
 * keeps its index, so its later saves look up this entry again.
 * @param {string} callbacksStr - callback column of the document row
 * @param {number} userIndex - index of the user
 * @returns {string|undefined} callback of the user
 */
function findStoredCallbackUrl(callbacksStr, userIndex) {
  if (!callbacksStr || 'string' !== typeof callbacksStr) {
    return undefined;
  }
  const start = callbacksStr.indexOf(constants.CHAR_DELIMITER);
  if (-1 === start) {
    //old format: one address for the document
    return callbacksStr.startsWith('{') ? undefined : callbacksStr;
  }
  for (const entryStr of callbacksStr.substring(start + 1).split(constants.CHAR_DELIMITER)) {
    let entry;
    try {
      entry = JSON.parse(entryStr);
    } catch (_err) {
      continue;
    }
    if (entry.userIndex === userIndex) {
      return 'string' === typeof entry.callback ? entry.callback : undefined;
    }
  }
  return undefined;
}

/**
 * Gives a reconnect the callback its user opened the document with.
 * Only for a message that setCallbackUrlFromToken saw with a session token:
 * the user index is then the one of that token, not one the client names.
 * The stored callback must match the hash in the session token. When the
 * document row was created again, the index can belong to another user now;
 * the reconnect is then refused, and the client opens the document again.
 * @param {object} ctx - operation context
 * @param {object} data - auth message, already filled from the session token
 * @param {object} [row] - document row
 * @returns {boolean} false when the reconnect has to be refused
 */
function restoreCallbackUrl(ctx, data, row) {
  if (!sessionAuthMessages.has(data)) {
    return true;
  }
  const expected = sessionAuthMessages.get(data);
  delete data.documentCallbackUrl;
  if (expected === hashCallback(undefined)) {
    //the user opened the document without a callback, so an entry under its index is another user's
    const res = !findStoredCallbackUrl(row?.callback, data.user?.indexUser);
    if (!res) {
      ctx.logger.warn('restoreCallbackUrl: a callback is stored under the index of a session without one, userIndex = %s', data.user?.indexUser);
    }
    return res;
  }
  const callback = findStoredCallbackUrl(row?.callback, data.user?.indexUser);
  const res = 'string' === typeof expected && hashCallback(callback) === expected;
  if (res) {
    data.documentCallbackUrl = callback;
  } else {
    ctx.logger.warn('restoreCallbackUrl: the stored callback is not the one of the session, userIndex = %s', data.user?.indexUser);
  }
  return res;
}

/**
 * A forced save and a form submit assemble the document and send it to the
 * callback address, which hands the document out. A view-only connection must
 * not start either.
 * @param {object} ctx - operation context
 * @param {object} conn - connection
 * @returns {boolean} true when the connection may start a save
 */
function mayStartSave(ctx, conn) {
  const res = !!conn.user && !conn.user.view;
  if (!res) {
    ctx.logger.warn('save access deny: view = %s', conn.user?.view);
  }
  return res;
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

module.exports = {hashCallback, getSessionAccess, setCallbackUrlFromToken, findStoredCallbackUrl, restoreCallbackUrl, isWopiDocument, mayStartSave};
