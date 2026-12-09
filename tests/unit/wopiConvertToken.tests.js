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

const {describe, test, expect} = require('@jest/globals');
const wopiClient = require('../../DocService/sources/wopiClient');
const {signToken, checkJwt} = require('../../DocService/sources/DocsCoServer');
const constants = require('../../Common/sources/constants');
const operationContext = require('../../Common/sources/operationContext');
const config = require('../../Common/node_modules/config');

const tokenCtx = operationContext.global;
const cfgTokenAlgorithm = config.get('services.CoAuthoring.token.session.algorithm');

// the convert-and-edit status token is signed with a key derived for its own purpose,
// so it must not verify as an inbox/browser/session token on the shared secret.
// and it is verified through the shared checkJwt, where the key and the payload rule come from one policy.
describe('convert-and-edit status token purpose binding', () => {
  test('its own handler accepts it and carries the signed callback target', async () => {
    const token = await wopiClient.signConvertStatusToken(tokenCtx, 'doc-83205', 'https://host/wopi/files/1');
    const res = await checkJwt(tokenCtx, token, constants.JWT_PURPOSE_WOPI_CONVERT);
    expect(res.decoded.docId).toBe('doc-83205');
    expect(res.decoded.wopiSrc).toBe('https://host/wopi/files/1');
  });

  test('the inbox path rejects it, so it cannot reach /docbuilder', async () => {
    const token = await wopiClient.signConvertStatusToken(tokenCtx, 'doc-83205', 'https://host/wopi/files/1');
    for (const purpose of [constants.JWT_PURPOSE_CONVERTER, constants.JWT_PURPOSE_BROWSER_OPEN, constants.JWT_PURPOSE_EDITOR_SESSION]) {
      const res = await checkJwt(tokenCtx, token, purpose);
      expect(res.decoded).toBe(null);
      // the derived key is what rejects it, so the failure must be a signature failure and not a policy mismatch
      expect(res.description).toMatch(/signature/i);
    }
  });

  test('a missing token is rejected, so the handler has no tokenless branch left', async () => {
    for (const token of [undefined, '', 'not-a-jwt']) {
      const res = await checkJwt(tokenCtx, token, constants.JWT_PURPOSE_WOPI_CONVERT);
      expect(res.decoded).toBe(null);
      expect(res.code).toBe(constants.JWT_ERROR_CODE);
    }
  });

  test('an inbox token is rejected by the convert-and-edit handler', async () => {
    const token = await signToken(tokenCtx, constants.JWT_PURPOSE_CONVERTER, {docId: 'doc-83205'}, cfgTokenAlgorithm, 300);
    const res = await checkJwt(tokenCtx, token, constants.JWT_PURPOSE_WOPI_CONVERT);
    expect(res.decoded).toBe(null);
  });
});
