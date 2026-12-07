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
