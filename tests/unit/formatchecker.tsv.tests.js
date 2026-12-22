/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, expect, test} = require('@jest/globals');
const constants = require('../../Common/sources/constants');
const formatChecker = require('../../Common/sources/formatchecker');

describe('formatchecker delimited spreadsheet formats', () => {
  test.each([
    ['csv', constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_CSV],
    ['tsv', constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_TSV],
    ['scsv', constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_SCSV]
  ])('%s maps to its own format id and back', (ext, format) => {
    expect(format).toEqual(expect.any(Number));
    expect(formatChecker.getFormatFromString(ext)).toBe(format);
    expect(formatChecker.getStringFromFormat(format)).toBe(ext);
  });

  test('format ids match core', () => {
    expect(constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_TSV).toBe(0x0114);
    expect(constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_SCSV).toBe(0x0124);
  });
});
