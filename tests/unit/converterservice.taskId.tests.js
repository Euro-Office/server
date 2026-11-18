/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {beforeEach, describe, expect, jest, test} = require('@jest/globals');
const converterService = require('../../DocService/sources/converterservice');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');
const taskResult = require('../../DocService/sources/taskresult');
const utils = require('../../Common/sources/utils');

const PDF = constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDF;

let rows;
let queued;
let responses;
let randomCount;

function addRow(key) {
  rows.set(key, {id: key, status: commonDefines.FileStatus.WaitQueue, last_open_date: new Date()});
}
function finishAll() {
  for (const row of rows.values()) {
    row.status = commonDefines.FileStatus.Ok;
  }
}
async function convert(params) {
  jest.spyOn(docsCoServer, 'getRequestParams').mockResolvedValueOnce({code: constants.NO_ERROR, params});
  await converterService.convertJson({query: {}, headers: {}}, {});
  return responses.at(-1);
}

beforeEach(() => {
  rows = new Map();
  queued = [];
  responses = [];
  randomCount = 0;
  jest.spyOn(operationContext.Context.prototype, 'initFromRequest').mockImplementation(() => {});
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  jest.spyOn(taskResult, 'upsert').mockImplementation(async (ctx, task) => {
    const isInsert = !rows.has(task.key);
    if (isInsert) {
      addRow(task.key);
    }
    return {isInsert};
  });
  jest.spyOn(taskResult, 'select').mockImplementation(async (ctx, key) => (rows.has(key) ? [rows.get(key)] : []));
  jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (ctx, key, prefix) {
    yield Promise.resolve();
    const task = {key: `${prefix}random${++randomCount}`};
    addRow(task.key);
    return task;
  });
  jest.spyOn(docsCoServer, 'addTask').mockImplementation(function* (queueData) {
    yield Promise.resolve();
    queued.push(queueData.getCmd().getDocId());
  });
  jest.spyOn(storage, 'getSignedUrl').mockImplementation(async (ctx, baseUrl, path) => `signed/${path}`);
  jest.spyOn(utils, 'getBaseUrlByRequest').mockReturnValue('http://ds');
  jest.spyOn(utils, 'fillResponse').mockImplementation((req, res, status) => responses.push(status));
});

describe('convertRequest task id', () => {
  test('requests without key get a random task id', async () => {
    const first = await convert({url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf', async: true});
    finishAll();
    const second = await convert({url: 'http://example.com/b.docx', filetype: 'docx', outputtype: 'pdf', async: true});

    expect(first.err).toBe(constants.NO_ERROR);
    expect(second.err).toBe(constants.NO_ERROR);
    expect(queued).toHaveLength(2);
    expect(queued[0]).not.toBe(queued[1]);
    expect(queued.every(id => id.startsWith('conv_random'))).toBe(true);
    expect(second.end).toBeFalsy();
    expect(second.url).toBeUndefined();
  });

  test('requests with key keep conv_<key>_<format> and reuse the stored result', async () => {
    const params = {key: 'abc123', url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf', async: true};
    await convert(params);
    finishAll();
    const repeated = await convert(params);

    expect(queued).toEqual([`conv_abc123_${PDF}`]);
    expect(taskResult.addRandomKeyTask).not.toHaveBeenCalled();
    expect(repeated.err).toBe(constants.NO_ERROR);
    expect(repeated.end).toBe(true);
    expect(repeated.url).toBe(`signed/conv_abc123_${PDF}/output.pdf`);
  });
});
