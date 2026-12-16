/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

// What a connection may do is settled by the token it opens the document with.
// The helpers here keep a later reconnect and a save within that.

const constants = require('../../Common/sources/constants');

// The auth messages that were filled from a session token. Kept here and not
// as a field of the message, because the message comes from the client.
const sessionAuthMessages = new WeakSet();

/**
 * The part of a connection's rights that its session token has to carry.
 * A reconnect is authorised by the session token alone, so without the mode in
 * it the client would decide on its own whether it comes back as an editor.
 * @param {object} conn - connection
 * @returns {{mode: string}} fields for editorConfig of the session token
 */
function getSessionAccess(conn) {
  return {mode: conn.user?.view ? 'view' : 'edit'};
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
    sessionAuthMessages.add(data);
  }
}

/**
 * Finds the callback that was stored for one user of a document.
 * Each user that opens a document adds an entry. For a WOPI document the entry
 * holds that user's access token, so only the user's own entry will do there.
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
  let last;
  for (const entryStr of callbacksStr.substring(start + 1).split(constants.CHAR_DELIMITER)) {
    let entry;
    try {
      entry = JSON.parse(entryStr);
    } catch (_err) {
      continue;
    }
    if (entry.userIndex === userIndex) {
      return entry.callback;
    }
    last = entry.callback;
  }
  //an integrator's address is the same for every user; an access token is not
  return 'string' === typeof last && last && !last.startsWith('{') ? last : undefined;
}

/**
 * Gives a reconnect the callback its user opened the document with.
 * Only for a message that setCallbackUrlFromToken saw with a session token:
 * the user index is then the one of that token, not one the client names.
 * @param {object} ctx - operation context
 * @param {object} data - auth message, already filled from the session token
 * @param {object} [row] - document row
 */
function restoreCallbackUrl(ctx, data, row) {
  if (!sessionAuthMessages.has(data)) {
    return;
  }
  data.documentCallbackUrl = findStoredCallbackUrl(row?.callback, data.user?.indexUser);
  ctx.logger.debug('restoreCallbackUrl: userIndex = %s found = %s', data.user?.indexUser, !!data.documentCallbackUrl);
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

module.exports = {getSessionAccess, setCallbackUrlFromToken, findStoredCallbackUrl, restoreCallbackUrl, mayStartSave};
