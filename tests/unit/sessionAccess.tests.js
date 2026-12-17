// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {afterEach, describe, expect, jest, test} = require('@jest/globals');
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');
const taskResult = require('../../DocService/sources/taskresult');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');

afterEach(() => {
  jest.restoreAllMocks();
});

function connection(user, mode) {
  return {docId: 'doc', mode, user: {idOriginal: 'u', username: 'U', indexUser: 1, ...user}, sessionTimeConnect: 1};
}

describe('session token mode', () => {
  test('a view-only connection gets mode view even when it asked for edit', async () => {
    const token = await docsCoServer.fillJwtByConnection(operationContext.global, connection({view: true}, 'edit'));
    expect(jwt.decode(token).editorConfig.mode).toBe('view');
  });

  test('an editor keeps the mode it opened with', async () => {
    const token = await docsCoServer.fillJwtByConnection(operationContext.global, connection({view: false}, 'edit'));
    expect(jwt.decode(token).editorConfig.mode).toBe('edit');
  });
});

describe('saveFile for an encrypted document', () => {
  function saveWith(editorConfig) {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
    jest.spyOn(docsCoServer, 'checkJwt').mockResolvedValue({decoded: {document: {key: 'doc', ds_encrypted: true}, editorConfig}});
    // eslint-disable-next-line require-yield
    jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (_ctx, docId) {
      return {key: docId + '_save'};
    });
    const putObject = jest.spyOn(storage, 'putObject').mockRejectedValue(new Error('stop'));
    const res = {sendStatus: jest.fn()};
    const req = {
      query: {cmd: JSON.stringify({id: 'doc', tokenSession: 't', outputpath: 'output.docx'})},
      body: Buffer.from('x'),
      headers: {},
      get: () => undefined
    };
    return canvasService.saveFile(req, res).then(() => ({res, putObject}));
  }

  test('a session token with mode view is refused', async () => {
    const {res, putObject} = await saveWith({mode: 'view'});
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(putObject).not.toHaveBeenCalled();
  });

  test('an editor session token reaches storage', async () => {
    const {putObject} = await saveWith({mode: 'edit'});
    expect(putObject).toHaveBeenCalledTimes(1);
  });
});
