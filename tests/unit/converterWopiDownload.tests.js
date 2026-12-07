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

const {describe, test, expect, jest} = require('@jest/globals');
const co = require('co');
const utils = require('../../Common/sources/utils');
const commonDefines = require('../../Common/sources/commondefines');
const operationContext = require('../../Common/sources/operationContext');
const converter = require('../../FileConverter/sources/converter');

const DENIED_HOST = '127.0.0.2';

// Only an ipfilter rule naming the host lets a WOPI conversion reach a non-public address
function makeWopiCtx(rules) {
  const ctx = new operationContext.Context();
  ctx.config = {services: {CoAuthoring: {ipfilter: {rules, errorcode: 403}}}};
  return ctx;
}

describe('WOPI conversion download', () => {
  test('the download sink is reached only for a host the rules name, and never as a direct request', async () => {
    // Reject at the sink so the download fails fast before x2t is spawned; capture the args the production code passed.
    const spy = jest.spyOn(utils, 'downloadUrlPromise').mockRejectedValue(Object.assign(new Error('blocked'), {code: 'ETIMEDOUT'}));

    const ctx = makeWopiCtx([{address: DENIED_HOST, allowed: true}]);
    const fileUrl = `http://${DENIED_HOST}:1/file`;
    const cmd = new commonDefines.InputCommand();
    cmd.setDocId('wopi-download-allowed');
    cmd.setFormat('docx');
    cmd.setUrl(`http://${DENIED_HOST}:1/wopi`);
    cmd.setWithAuthorization(false);
    cmd.setWopiParams({
      commonInfo: {fileInfo: {FileUrl: fileUrl, Size: 100}},
      userAuth: {wopiSrc: `http://${DENIED_HOST}:1/wopi`, access_token: 'tok'}
    });
    const task = new commonDefines.TaskQueueData();
    task.setCtx(ctx);
    task.setCmd(cmd);
    task.setToFile('out.docx');

    try {
      await co(converter.ExecuteTask(ctx, task));
    } catch (_err) {
      // Post-download handling is irrelevant here; the sink args are already captured.
    }

    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls[0][1]).toBe(fileUrl);
    expect(spy.mock.calls[0][2]).toEqual(expect.objectContaining({isInJwtToken: false, filterAllowIPs: [DENIED_HOST]}));
    spy.mockRestore();
  });

  test('a WOPI conversion to a non-public host no ipfilter rule names never reaches the download sink', async () => {
    const spy = jest.spyOn(utils, 'downloadUrlPromise').mockRejectedValue(Object.assign(new Error('blocked'), {code: 'ETIMEDOUT'}));

    const ctx = makeWopiCtx([{address: '*', allowed: true}]);
    const fileUrl = `http://${DENIED_HOST}:1/file`;
    const cmd = new commonDefines.InputCommand();
    cmd.setDocId('wopi-download-refused');
    cmd.setFormat('docx');
    cmd.setUrl(`http://${DENIED_HOST}:1/wopi`);
    cmd.setWithAuthorization(false);
    cmd.setWopiParams({
      commonInfo: {fileInfo: {FileUrl: fileUrl, Size: 100}},
      userAuth: {wopiSrc: `http://${DENIED_HOST}:1/wopi`, access_token: 'tok'}
    });
    const task = new commonDefines.TaskQueueData();
    task.setCtx(ctx);
    task.setCmd(cmd);
    task.setToFile('out.docx');

    try {
      await co(converter.ExecuteTask(ctx, task));
    } catch (_err) {
      // the refusal happens before egress, so there is nothing to clean up here
    }

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
