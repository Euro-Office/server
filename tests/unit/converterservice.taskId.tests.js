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
    const docId = queueData.getCmd().getDocId();
    queued.push(docId);
    rows.get(docId).status = commonDefines.FileStatus.Ok;
  });
  jest.spyOn(storage, 'getSignedUrl').mockImplementation(async (ctx, baseUrl, path) => `signed/${path}`);
  jest.spyOn(utils, 'sleep').mockResolvedValue();
  jest.spyOn(utils, 'getBaseUrlByRequest').mockReturnValue('http://ds');
  jest.spyOn(utils, 'fillResponse').mockImplementation((req, res, status) => responses.push(status));
});

describe('convertRequest task id', () => {
  test('requests without key get a random task id', async () => {
    const first = await convert({url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf'});
    const second = await convert({url: 'http://example.com/b.docx', filetype: 'docx', outputtype: 'pdf'});

    expect(first.err).toBe(constants.NO_ERROR);
    expect(second.err).toBe(constants.NO_ERROR);
    expect(queued).toEqual(['conv_random1', 'conv_random2']);
    expect(first.url).toBe('signed/conv_random1/output.pdf');
    expect(second.url).toBe('signed/conv_random2/output.pdf');
  });

  test('requests without key are converted synchronously even with async', async () => {
    const status = await convert({url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf', async: true});

    expect(queued).toEqual(['conv_random1']);
    expect(status.err).toBe(constants.NO_ERROR);
    expect(status.end).toBe(true);
    expect(status.url).toBe('signed/conv_random1/output.pdf');
  });

  test('rejected requests without key create no task', async () => {
    const tooLong = 'p'.repeat(constants.PASSWORD_MAX_LENGTH + 1);
    const base = {url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf'};
    const password = await convert({...base, password: tooLong});
    const thumbnail = await convert({...base, outputtype: 'png', thumbnail: '{not json'});
    const renderer = await convert({...base, documentRenderer: '{not json'});

    expect(password.err).toBe(constants.CONVERT_PARAMS);
    expect(thumbnail.err).toBe(constants.UNKNOWN);
    expect(renderer.err).toBe(constants.UNKNOWN);
    expect(taskResult.addRandomKeyTask).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
    expect(queued).toEqual([]);
  });

  test('requests with key keep conv_<key>_<format> and reuse the stored result', async () => {
    const params = {key: 'abc123', url: 'http://example.com/a.docx', filetype: 'docx', outputtype: 'pdf', async: true};
    const first = await convert(params);
    const repeated = await convert(params);

    expect(first.err).toBe(constants.NO_ERROR);
    expect(first.end).toBeFalsy();
    expect(queued).toEqual([`conv_abc123_${PDF}`]);
    expect(taskResult.addRandomKeyTask).not.toHaveBeenCalled();
    expect(repeated.err).toBe(constants.NO_ERROR);
    expect(repeated.end).toBe(true);
    expect(repeated.url).toBe(`signed/conv_abc123_${PDF}/output.pdf`);
  });
});
