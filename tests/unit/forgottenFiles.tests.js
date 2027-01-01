/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const {afterEach, describe, expect, jest, test} = require('@jest/globals');
const config = require('../../DocService/node_modules/config');
const commonDefines = require('../../Common/sources/commondefines');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const storage = require('../../Common/sources/storage/storage-base');
const storageFs = require('../../Common/sources/storage/storage-fs');
const sqlBase = require('../../DocService/sources/databaseConnectors/baseConnector');
const taskResult = require('../../DocService/sources/taskresult');
const canvasService = require('../../DocService/sources/canvasservice');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const forgottenFiles = require('../../DocService/sources/forgottenFiles');

const ctx = {tenant: 'localhost', getCfg: (_key, fallback) => fallback, logger: {debug() {}, info() {}, warn() {}, error() {}}};
const docId = 'document-id';
const forgottenDir = config.get('services.CoAuthoring.server.forgottenfiles');
const forgottenName = config.get('services.CoAuthoring.server.forgottenfilesname');
const forgottenFile = `${docId}/${forgottenName}.docx`;
const forgottenPartialFile = `${docId}/${utils.getForgottenPartialName(forgottenName)}.docx`;

afterEach(() => jest.restoreAllMocks());

function mockDeletion() {
  return {
    deletePath: jest.spyOn(storage, 'deletePath').mockResolvedValue(undefined),
    deleteObject: jest.spyOn(storage, 'deleteObject').mockResolvedValue(undefined)
  };
}

describe('save on close of the last editor', () => {
  test.each([
    ['an empty forgotten folder', [], false],
    ['only the partial output in forgotten', [forgottenPartialFile], false],
    ['a regular forgotten file', [forgottenFile], true],
    ['a regular forgotten file and the partial output', [forgottenPartialFile, forgottenFile], true]
  ])('without changes and with %s', async (_name, forgottenList, expected) => {
    const listObjects = jest.spyOn(storage, 'listObjects').mockResolvedValue(forgottenList);

    await expect(forgottenFiles.needSaveOnClose(ctx, docId, false)).resolves.toBe(expected);
    expect(listObjects).toHaveBeenCalledWith(ctx, docId, forgottenDir);
  });

  test('with changes, without looking at forgotten', async () => {
    const listObjects = jest.spyOn(storage, 'listObjects');

    await expect(forgottenFiles.needSaveOnClose(ctx, docId, true)).resolves.toBe(true);
    expect(listObjects).not.toHaveBeenCalled();
  });
});

describe('forgotten files after a successful save', () => {
  function mockCleanup(forgottenList) {
    jest.spyOn(docsCoServer.editorData, 'cleanDocumentOnExit').mockResolvedValue(true);
    jest.spyOn(taskResult, 'restoreInitialPassword').mockResolvedValue(undefined);
    jest.spyOn(taskResult, 'select').mockResolvedValue([]);
    jest.spyOn(sqlBase, 'deleteChanges').mockReturnValue(undefined);
    jest.spyOn(sqlBase, 'deleteChangesPromise').mockResolvedValue(undefined);
    jest.spyOn(storage, 'listObjects').mockResolvedValue(forgottenList);
    return mockDeletion();
  }

  test('deletes the forgotten folder when it has no partial output', async () => {
    const {deletePath, deleteObject} = mockCleanup([forgottenFile]);

    await docsCoServer.cleanDocumentOnExitPromise(ctx, docId, true);

    // The listing must report storage errors, so a failed listing never looks like a folder without the partial output.
    expect(storage.listObjects).toHaveBeenCalledWith(ctx, docId, forgottenDir, true);
    expect(deletePath).toHaveBeenCalledWith(ctx, docId, forgottenDir);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  test('fails without deleting anything when the folder cannot be listed', async () => {
    const {deletePath, deleteObject} = mockCleanup([]);
    storage.listObjects.mockRejectedValue(new Error('list failed'));

    await expect(docsCoServer.cleanDocumentOnExitPromise(ctx, docId, true)).rejects.toThrow('list failed');

    expect(deleteObject).not.toHaveBeenCalled();
    expect(deletePath).not.toHaveBeenCalled();
  });

  test('keeps the partial output and deletes the regular file', async () => {
    const {deletePath, deleteObject} = mockCleanup([forgottenPartialFile, forgottenFile]);

    await docsCoServer.cleanDocumentOnExitPromise(ctx, docId, true);

    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(ctx, forgottenFile, forgottenDir);
    expect(deletePath).not.toHaveBeenCalled();
  });

  test('keeps the partial output when it is the only file', async () => {
    const {deletePath, deleteObject} = mockCleanup([forgottenPartialFile]);

    await docsCoServer.cleanDocumentOnExitPromise(ctx, docId, true);

    expect(deleteObject).not.toHaveBeenCalled();
    expect(deletePath).not.toHaveBeenCalled();
  });

  test('does not touch forgotten when the changes are kept', async () => {
    const {deletePath, deleteObject} = mockCleanup([forgottenPartialFile, forgottenFile]);

    await docsCoServer.cleanDocumentOnExitPromise(ctx, docId, false);

    expect(storage.listObjects).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(deletePath).not.toHaveBeenCalled();
  });
});

describe('forgotten files when an open takes over an accepted save', () => {
  // An accepted save whose cleanup was interrupted: no changes are left, so the open reloads the host file.
  const acceptedRow = {
    status: commonDefines.FileStatus.UpdateVersion,
    status_info: commonDefines.CALLBACK_ACCEPTED_STATUS_INFO,
    additional: null
  };

  function mockTakeover(forgottenList) {
    jest.spyOn(taskResult, 'updateIf').mockResolvedValue({affectedRows: 1});
    jest.spyOn(taskResult, 'withCleanupOwnership').mockImplementation(async (_ctx, _mask, action) => {
      await action();
      return true;
    });
    jest.spyOn(docsCoServer, 'hasChanges').mockResolvedValue(false);
    jest.spyOn(storage, 'listObjects').mockResolvedValue(forgottenList);
    return mockDeletion();
  }

  test('deletes the forgotten folder when it has no partial output', async () => {
    const {deletePath, deleteObject} = mockTakeover([forgottenFile]);

    await expect(canvasService.takeOverAbandonedSaveForOpen(ctx, docId, acceptedRow)).resolves.toBe(commonDefines.FileStatus.None);

    expect(deletePath).toHaveBeenCalledWith(ctx, docId, forgottenDir);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  test('keeps the partial output and deletes the regular file', async () => {
    const {deletePath, deleteObject} = mockTakeover([forgottenPartialFile, forgottenFile]);

    await expect(canvasService.takeOverAbandonedSaveForOpen(ctx, docId, acceptedRow)).resolves.toBe(commonDefines.FileStatus.None);

    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(ctx, forgottenFile, forgottenDir);
    expect(deletePath).not.toHaveBeenCalled();
  });

  test('keeps the partial output when it is the only file', async () => {
    const {deletePath, deleteObject} = mockTakeover([forgottenPartialFile]);

    await expect(canvasService.takeOverAbandonedSaveForOpen(ctx, docId, acceptedRow)).resolves.toBe(commonDefines.FileStatus.None);

    expect(deleteObject).not.toHaveBeenCalled();
    expect(deletePath).not.toHaveBeenCalled();
  });

  test('fails without deleting anything when the folder cannot be listed', async () => {
    const {deletePath, deleteObject} = mockTakeover([]);
    storage.listObjects.mockRejectedValue(new Error('list failed'));

    await expect(canvasService.takeOverAbandonedSaveForOpen(ctx, docId, acceptedRow)).rejects.toThrow('list failed');

    expect(deleteObject).not.toHaveBeenCalled();
    expect(deletePath).not.toHaveBeenCalled();
  });
});

describe('storage listing errors', () => {
  test('return an empty list by default and are rethrown when the caller asks', async () => {
    jest.spyOn(storageFs, 'listObjects').mockRejectedValue(new Error('list failed'));

    await expect(storage.listObjects(ctx, docId, forgottenDir)).resolves.toEqual([]);
    await expect(storage.listObjects(ctx, docId, forgottenDir, true)).rejects.toThrow('list failed');
  });
});

describe('forgotten file commands', () => {
  async function command(c) {
    const req = {query: {c, key: docId}, headers: {}, get: () => undefined};
    const res = {setHeader: jest.fn(), send: jest.fn()};
    await docsCoServer.commandFromServer(req, res);
    return JSON.parse(res.send.mock.calls[0][0]);
  }

  test('retrieves and deletes one copy at a time, regular file first', async () => {
    const {deleteObject, deletePath} = mockDeletion();
    const partial = `${docId}/${forgottenName}-partial-0123456789abcdef0123456789abcdef.docx`;
    const files = [partial, forgottenPartialFile, forgottenFile];
    const getCfg = operationContext.Context.prototype.getCfg;
    jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, fallback) {
      return key === 'services.CoAuthoring.token.enable.request.inbox' ? false : getCfg.call(this, key, fallback);
    });
    jest.spyOn(storage, 'listObjects').mockImplementation(async () => files.slice().reverse());
    jest.spyOn(storage, 'getSignedUrl').mockImplementation(async (_ctx, _base, file) => file);
    jest.spyOn(utils, 'getBaseUrlByRequest').mockReturnValue('https://host.test');

    for (const expected of [forgottenFile, partial, forgottenPartialFile]) {
      await expect(command('getForgotten')).resolves.toMatchObject({error: 0, url: expected});
      files.reverse();
      await expect(command('deleteForgotten')).resolves.toMatchObject({error: 0});
      expect(deleteObject).toHaveBeenLastCalledWith(expect.anything(), expected, forgottenDir);
      files.splice(files.indexOf(expected), 1);
    }
    files.push(`${docId}-other/${forgottenName}.docx`);
    await expect(command('getForgotten')).resolves.toMatchObject({error: commonDefines.c_oAscServerCommandErrors.DocumentIdError});
    expect(deletePath).not.toHaveBeenCalled();
  });
});
