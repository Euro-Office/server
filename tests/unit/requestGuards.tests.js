// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {afterEach, describe, expect, jest, test} = require('@jest/globals');
const {Readable} = require('stream');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');
const wopiClient = require('../../DocService/sources/wopiClient');
const wopiUtils = require('../../DocService/sources/wopiUtils');
const wopiEgress = require('../../DocService/sources/wopiEgress');

const ctx = operationContext.global;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('WOPI uploads opened by a function', () => {
  function setup() {
    jest.spyOn(wopiUtils, 'fillStandardHeaders').mockResolvedValue(undefined);
    const post = jest.spyOn(wopiEgress, 'post').mockResolvedValue({response: {headers: {}}, body: '{}'});
    const readStream = Readable.from(['x']);
    const openStream = jest.fn().mockResolvedValue({readStream});
    return {post, readStream, openStream};
  }

  test('putFile sends the opened stream', async () => {
    const {post, readStream, openStream} = setup();
    const wopiParams = {
      userAuth: {wopiSrc: 'https://wopi.example/wopi/files/1', access_token: 't'},
      commonInfo: {lockId: 'l', fileInfo: {SupportsUpdate: true, BaseFileName: 'a.docx'}}
    };
    await wopiClient.putFile(ctx, wopiParams, undefined, openStream, 1, 'u', true, false, false);
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][2].dataStream).toBe(readStream);
  });

  test('putRelativeFile sends the opened stream', async () => {
    const {post, readStream, openStream} = setup();
    await wopiClient.putRelativeFile(ctx, 'https://wopi.example/wopi/files/1', {access_token: 't'}, undefined, openStream, 1, '.docx');
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][2].dataStream).toBe(readStream);
  });
});

describe('printFile document key', () => {
  function print(docid) {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
    jest.spyOn(docsCoServer, 'checkJwt').mockResolvedValue({decoded: {document: {key: 'abc'}, ds_tokenType: 'printfile'}});
    const createReadStream = jest.spyOn(storage, 'createReadStream').mockRejectedValue(new Error('stop'));
    const res = {sendStatus: jest.fn(), setHeader: jest.fn(), headersSent: false};
    const req = {params: {docid}, query: {token: 't', filename: 'a.pdf'}, headers: {}, get: () => undefined};
    return canvasService.printFile(req, res).then(() => ({res, createReadStream}));
  }

  test('a token for a prefix of the document id is refused', async () => {
    const {res, createReadStream} = await print('abcd');
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(createReadStream).not.toHaveBeenCalled();
  });

  test('a token for the same document id reads it', async () => {
    const {createReadStream} = await print('abc');
    expect(createReadStream).toHaveBeenCalledTimes(1);
  });
});
