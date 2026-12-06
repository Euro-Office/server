/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterEach, describe, expect, jest, test} = require('@jest/globals');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const utils = require('../../Common/sources/utils');
const converterService = require('../../DocService/sources/converterservice');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const taskResult = require('../../DocService/sources/taskresult');

const {Tab, Semicolon, Comma} = commonDefines.c_oAscCsvDelimiter;

async function delimiterFor(params) {
  jest
    .spyOn(docsCoServer, 'getRequestParams')
    .mockResolvedValue({code: constants.NO_ERROR, params: {key: 'key1', url: 'https://example.com/f', ...params}});
  const setDelimiter = jest.spyOn(commonDefines.InputCommand.prototype, 'setDelimiter');
  // stop right after the command is built
  jest.spyOn(taskResult, 'upsert').mockRejectedValue(new Error('stop'));
  jest.spyOn(utils, 'fillResponse').mockImplementation(() => {});
  await converterService.convertJson({query: {}, headers: {}, body: {}}, {});
  return setDelimiter.mock.calls.at(-1)?.[0];
}

describe('convert service default delimiter', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['tsv source', {filetype: 'tsv', outputtype: 'xlsx'}, Tab],
    ['scsv source', {filetype: 'scsv', outputtype: 'xlsx'}, Semicolon],
    ['tsv target', {filetype: 'xlsx', outputtype: 'tsv'}, Tab],
    ['scsv target', {filetype: 'xlsx', outputtype: 'scsv'}, Semicolon],
    ['csv', {filetype: 'csv', outputtype: 'xlsx'}, Comma],
    ['explicit delimiter wins over tsv', {filetype: 'tsv', outputtype: 'xlsx', delimiter: String(Semicolon)}, Semicolon]
  ])('%s', async (_name, params, expected) => {
    expect(await delimiterFor(params)).toBe(expected);
  });
});
