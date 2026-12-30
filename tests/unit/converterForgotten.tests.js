// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {test, expect, jest, afterEach} = require('@jest/globals');

jest.mock('../../FileConverter/node_modules/@expo/spawn-async', () => jest.fn());

const fs = require('fs');
const path = require('path');
const co = require('../../FileConverter/node_modules/co');
const spawnAsync = require('../../FileConverter/node_modules/@expo/spawn-async');
const commonDefines = require('../../Common/sources/commondefines');
const constants = require('../../Common/sources/constants');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');
const utils = require('../../Common/sources/utils');
const converter = require('../../FileConverter/sources/converter');

afterEach(() => {
  jest.restoreAllMocks();
  spawnAsync.mockReset();
});

async function openForgotten(files) {
  const ctx = new operationContext.Context();
  const docId = 'forgotten-open';
  ctx.setDocId(docId);
  const task = new commonDefines.TaskQueueData({
    ctx: {tenant: 'localhost', docId},
    cmd: {c: 'open', id: docId, format: 'docx', forgotten: docId},
    visibilityTimeout: 60
  });

  jest.spyOn(storage, 'listObjects').mockResolvedValue(files.map(file => `${docId}/${file}`));
  jest.spyOn(storage, 'getObject').mockResolvedValue(Buffer.from('docx'));
  jest.spyOn(storage, 'uploadObject').mockResolvedValue(undefined);
  // Keep the partial file first regardless of the filesystem's directory order.
  jest.spyOn(utils, 'listObjects').mockImplementationOnce(async dir => files.map(file => path.join(dir, file)));
  return co(converter.ExecuteTask(ctx, task));
}

test('opens the regular forgotten file even when the partial output is listed first', async () => {
  let params;
  spawnAsync.mockImplementation((binary, args) => {
    params = fs.readFileSync(args[0], 'utf8');
    const promise = Promise.resolve({status: 0, signal: null, stdout: '', stderr: ''});
    promise.child = {stdin: {end() {}}};
    return promise;
  });

  const result = await openForgotten(['output-partial.docx', 'output.docx']);

  expect(result.getCmd().getStatusInfo()).toBe(constants.NO_ERROR);
  expect(params).toContain('output.docx</m_sFileFrom>');
});

test('does not run x2t when only the partial output is present', async () => {
  const result = await openForgotten(['output-partial.docx']);

  expect(spawnAsync).not.toHaveBeenCalled();
  expect(result.getCmd().getStatusInfo()).toBe(constants.UNKNOWN);
});
