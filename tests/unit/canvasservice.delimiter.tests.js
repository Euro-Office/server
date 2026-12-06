/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {afterEach, describe, expect, jest, test} = require('@jest/globals');
const canvasService = require('../../DocService/sources/canvasservice');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const operationContext = require('../../Common/sources/operationContext');
const taskResult = require('../../DocService/sources/taskresult');

const {Tab, Semicolon} = commonDefines.c_oAscCsvDelimiter;
const STATUS_INFO = 42;

// A document opened from originFormat; returns the save tasks put on the queue
function openedFrom(originFormat) {
  const row = {
    change_id: originFormat,
    callback: '',
    password: null,
    additional: null,
    status: commonDefines.FileStatus.SaveVersion,
    status_info: STATUS_INFO
  };
  jest.spyOn(taskResult, 'select').mockResolvedValue([row]);
  jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (_ctx, docId) {
    yield Promise.resolve();
    return {key: docId + '_random'};
  });
  jest.spyOn(docsCoServer, 'getIsShutdown').mockReturnValue(false);
  const queued = [];
  jest.spyOn(docsCoServer, 'addTask').mockImplementation(function* (queueData) {
    queued.push(queueData.getCmd());
    yield Promise.resolve();
  });
  return queued;
}

function newContext() {
  const ctx = new operationContext.Context();
  ctx.initDefault();
  return ctx;
}

describe('delimiter of final saves from changes', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['tsv', constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_TSV, Tab],
    ['scsv', constants.AVS_OFFICESTUDIO_FILE_SPREADSHEET_SCSV, Semicolon]
  ])('%s', async (_ext, format, delimiter) => {
    const queued = openedFrom(format);
    await canvasService.saveFromChanges(newContext(), 'doc1', STATUS_INFO, null);
    expect(queued[0].getOutputFormat()).toBe(format);
    expect(queued[0].getDelimiter()).toBe(delimiter);
  });
});
