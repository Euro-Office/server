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

'use strict';

const crypto = require('crypto');
const util = require('util');
const config = require('config');
const utils = require('./../../Common/sources/utils');
const commonDefines = require('./../../Common/sources/commondefines');

// Configuration constants
const cfgMaxDownloadBytes = config.get('FileConverter.converter.maxDownloadBytes');
const cfgWopiPrivateKey = config.get('wopi.privateKey');
const cfgWopiPrivateKeyOld = config.get('wopi.privateKeyOld');
const cfgWopiSendAuthorizationHeader = config.get('wopi.sendAuthorizationHeader');

const cryptoSign = util.promisify(crypto.sign);
const ACCESS_HEADER_NAME = /^x-[a-z0-9-]+$/i;
const WOPI_HEADER_NAME = /^x-(?:wopi|lool|cool)-/i;

/**
 * Generates a proof buffer for WOPI requests
 *
 * @param {string} url - The URL to generate proof for
 * @param {string} accessToken - The access token
 * @param {bigint} timeStamp - The timestamp in ticks
 * @returns {Buffer} - The proof buffer
 */
function generateProofBuffer(url, accessToken, timeStamp) {
  const accessTokenBytes = Buffer.from(accessToken, 'utf8');
  const urlBytes = Buffer.from(url.toUpperCase(), 'utf8');

  let offset = 0;
  const buffer = Buffer.alloc(4 + accessTokenBytes.length + 4 + urlBytes.length + 4 + 8);
  buffer.writeUInt32BE(accessTokenBytes.length, offset);
  offset += 4;
  accessTokenBytes.copy(buffer, offset, 0, accessTokenBytes.length);
  offset += accessTokenBytes.length;
  buffer.writeUInt32BE(urlBytes.length, offset);
  offset += 4;
  urlBytes.copy(buffer, offset, 0, urlBytes.length);
  offset += urlBytes.length;
  buffer.writeUInt32BE(8, offset);
  offset += 4;
  buffer.writeBigUInt64BE(timeStamp, offset);
  return buffer;
}

/**
 * Generates a proof signature for WOPI requests
 *
 * @param {string} url - The URL to generate proof for
 * @param {string} accessToken - The access token
 * @param {bigint} timeStamp - The timestamp in ticks
 * @param {string} privateKey - The private key for signing
 * @returns {string} - The base64-encoded signature
 */
async function generateProofSign(url, accessToken, timeStamp, privateKey) {
  const data = generateProofBuffer(url, accessToken, timeStamp);
  const sign = await cryptoSign('RSA-SHA256', data, privateKey);
  return sign.toString('base64');
}

/**
 * Fills standard WOPI headers for requests
 *
 * @param {Object} ctx - The operation context
 * @param {Object} headers - The headers object to fill
 * @param {string} url - The URL for the request
 * @param {string} access_token - The access token
 */
async function fillStandardHeaders(ctx, headers, url, access_token, withAuthorization = true) {
  const timeStamp = utils.getDateTimeTicks(new Date());
  const tenWopiPrivateKey = ctx.getCfg('wopi.privateKey', cfgWopiPrivateKey);
  const tenWopiPrivateKeyOld = ctx.getCfg('wopi.privateKeyOld', cfgWopiPrivateKeyOld);
  if (tenWopiPrivateKey && tenWopiPrivateKeyOld) {
    headers['X-WOPI-Proof'] = await generateProofSign(url, access_token, timeStamp, tenWopiPrivateKey);
    headers['X-WOPI-ProofOld'] = await generateProofSign(url, access_token, timeStamp, tenWopiPrivateKeyOld);
  }
  headers['X-WOPI-TimeStamp'] = timeStamp;
  headers['X-WOPI-ClientVersion'] = commonDefines.buildVersion + '.' + commonDefines.buildNumber;
  headers['X-WOPI-CorrelationId'] = crypto.randomUUID();
  headers['X-WOPI-SessionId'] = ctx.userSessionId;
  //Authorization header is optional, see https://learn.microsoft.com/en-us/microsoft-365/cloud-storage-partner-program/rest/common-headers#request-headers
  if (withAuthorization && ctx.getCfg('wopi.sendAuthorizationHeader', cfgWopiSendAuthorizationHeader)) {
    headers['Authorization'] = `Bearer ${access_token}`;
  }
}

/**
 * Parses the header lines a host posts as access_header (Collabora convention) to send instead of access_token in urls.
 * A posted access_token wins, so the result is empty then.
 * Only custom X- names are taken, never the WOPI ones, so a host cannot replace what DocService sends itself.
 *
 * @param {Object} auth - Object with access_token and access_header, like userAuth
 * @param {Object} [opt_ctx] - The operation context, to warn about dropped header names
 * @returns {Object} header name to value
 */
function getAccessHeaders(auth, opt_ctx) {
  const res = {};
  if (auth?.access_token || !auth?.access_header) {
    return res;
  }
  const seen = new Set();
  for (const line of auth.access_header.split(/[\r\n]+/)) {
    const pos = line.indexOf(':');
    if (pos < 0) {
      continue;
    }
    const name = line.substring(0, pos).trim();
    if (ACCESS_HEADER_NAME.test(name) && !WOPI_HEADER_NAME.test(name) && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      res[name] = line.substring(pos + 1).trim();
    } else {
      opt_ctx?.logger.warn('access_header: dropped header %s', name);
    }
  }
  return res;
}

/**
 * @param {Object} auth - Object with access_token and access_header, like userAuth
 * @returns {boolean} whether the request carries a credential, as token or as header
 */
function hasCredential(auth) {
  return !!auth?.access_token || Object.keys(getAccessHeaders(auth)).length > 0;
}

/**
 * Adds the access token to a WOPI url, unless the host asked for it to travel as headers
 *
 * @param {string} url - The WOPI url without access token
 * @param {Object} auth - Object with access_token and access_header, like userAuth
 * @returns {string} the url to request
 */
function getWopiUri(url, auth) {
  return Object.keys(getAccessHeaders(auth)).length > 0 ? url : `${url}?access_token=${encodeURIComponent(auth.access_token)}`;
}

/**
 * Fills the standard and credential headers of a WOPI request to an url that is final already
 *
 * @param {Object} ctx - The operation context
 * @param {Object} headers - The headers object to fill
 * @param {string} uri - The url as requested
 * @param {Object} auth - Object with access_token and access_header, like userAuth
 */
async function fillAuthHeaders(ctx, headers, uri, auth) {
  const accessHeaders = getAccessHeaders(auth, ctx);
  const names = Object.keys(accessHeaders);
  if (0 === names.length) {
    await module.exports.fillStandardHeaders(ctx, headers, uri, auth.access_token);
    return;
  }
  const present = new Set(Object.keys(headers).map(name => name.toLowerCase()));
  for (const name of names) {
    if (!present.has(name.toLowerCase())) {
      headers[name] = accessHeaders[name];
    }
  }
  // the host checks proofs against the first header value; no Bearer header, hosts throttle bearer tokens they do not know
  await module.exports.fillStandardHeaders(ctx, headers, uri, accessHeaders[names[0]], false);
}

/**
 * Builds a WOPI request: the url with or without access token, and its standard and credential headers
 *
 * @param {Object} ctx - The operation context
 * @param {string} url - The WOPI url without access token
 * @param {Object} auth - Object with access_token and access_header, like userAuth
 * @param {Object} headers - The headers object to fill
 * @returns {Promise<string>} the url to request
 */
async function prepareWopiRequest(ctx, url, auth, headers) {
  const uri = getWopiUri(url, auth);
  await fillAuthHeaders(ctx, headers, uri, auth);
  return uri;
}

/**
 * Gets a WOPI file URL with appropriate headers
 *
 * @param {Object} ctx - The operation context
 * @param {Object} fileInfo - Information about the file
 * @param {Object} userAuth - User authentication details
 * @returns {Object} - Object containing URL and headers
 */
async function getWopiFileUrl(ctx, fileInfo, userAuth) {
  const tenMaxDownloadBytes = ctx.getCfg('FileConverter.converter.maxDownloadBytes', cfgMaxDownloadBytes);
  let url;
  // the three sources carry credentials differently across a redirect, so the caller is told which one this is
  let kind;
  let access_token;
  let access_header;
  const headers = {'X-WOPI-MaxExpectedSize': tenMaxDownloadBytes};
  if (fileInfo?.FileUrl) {
    //Requests to the FileUrl can not be signed using proof keys. The FileUrl is used exactly as provided by the host, so it does not necessarily include the access token, which is required to construct the expected proof.
    url = fileInfo.FileUrl;
    kind = 'fileUrl';
  } else if (fileInfo?.TemplateSource) {
    url = fileInfo.TemplateSource;
    kind = 'templateSource';
  } else if (userAuth) {
    url = await prepareWopiRequest(ctx, `${userAuth.wopiSrc}/contents`, userAuth, headers);
    kind = 'contents';
    ({access_token, access_header} = userAuth);
  }
  ctx.logger.debug('getWopiFileUrl url=%s; headers=%j', url, headers);
  return {url, headers, kind, access_token, access_header};
}

// the headers a signed request carries are bound to its url, so a hop has to drop them before it can re-sign
const URL_BOUND_HEADERS = ['Authorization', 'X-WOPI-Proof', 'X-WOPI-ProofOld', 'X-WOPI-TimeStamp'];
function withoutUrlBoundHeaders(headers) {
  const res = {};
  const dropped = new Set(URL_BOUND_HEADERS.map(name => name.toLowerCase()));
  for (const name of Object.keys(headers ?? {})) {
    if (!dropped.has(name.toLowerCase())) {
      res[name] = headers[name];
    }
  }
  return res;
}
// a WOPI destination is only ever an http(s) URL, so reject every other scheme before egress
function isHttpScheme(url) {
  try {
    const protocol = new URL(url).protocol;
    return 'http:' === protocol || 'https:' === protocol;
  } catch {
    return false;
  }
}

/**
 * Standard beforeRedirect handler that blocks all redirects for WOPI requests
 */
function blockWopiRedirect(_options, responseDetails) {
  const err = new Error(`WOPI redirect ${responseDetails.statusCode} blocked`);
  err.statusCode = responseDetails.statusCode;
  throw err;
}

module.exports = {
  getWopiFileUrl,
  withoutUrlBoundHeaders,
  fillStandardHeaders,
  getAccessHeaders,
  hasCredential,
  getWopiUri,
  fillAuthHeaders,
  prepareWopiRequest,
  blockWopiRedirect,
  isHttpScheme
};
