// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, beforeEach, afterEach, jest} = require('@jest/globals');
const crypto = require('crypto');
const operationContext = require('../../Common/sources/operationContext');
const {createCacheMiddleware} = require('../../DocService/sources/routes/static');

const SECRET = 'cache-secret-for-tests';
// configKey that no tenant config has, so the middleware falls back to this storage config
const CONFIG_KEY = 'tests.staticCache.storage';
const cfgStorage = {name: 'storage-fs', storageFolderName: 'files', fs: {secretString: SECRET, folderPath: '/nonexistent'}};

function signedReq(uri) {
  const expires = Math.floor(Date.now() / 1000) + 600;
  const fullPath = `/cache/files/storage${uri}`;
  const md5 = crypto
    .createHash('md5')
    .update(expires + fullPath + SECRET)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return {
    method: 'GET',
    url: `${uri}?md5=${md5}&expires=${expires}`,
    query: {},
    headers: {},
    get(name) {
      return this.headers[name.toLowerCase()];
    }
  };
}

function createRes(error, headersSent) {
  const res = {headersSent: false};
  res.status = jest.fn(() => res);
  res.end = jest.fn();
  res.sendStatus = jest.fn();
  res.destroy = jest.fn();
  res.sendFile = jest.fn((_path, _options, callback) => {
    res.headersSent = headersSent;
    callback(error);
  });
  return res;
}

function errorWithCode(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

describe('cache route sendFile errors', () => {
  const middleware = createCacheMiddleware('cache', cfgStorage, 'storage', CONFIG_KEY);

  beforeEach(() => {
    jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a signed request reaches sendFile', async () => {
    const res = createRes(undefined, true);
    await middleware(signedReq('/doc/output.bin'), res);
    expect(res.sendFile).toHaveBeenCalledTimes(1);
    expect(res.sendStatus).not.toHaveBeenCalled();
  });

  test('an error before any data is sent answers 400', async () => {
    const res = createRes(errorWithCode('ENOENT'), false);
    await middleware(signedReq('/doc/output.bin'), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.end).toHaveBeenCalled();
    expect(res.destroy).not.toHaveBeenCalled();
  });

  test.each(['EIO', 'ECONNRESET'])('after the headers were sent, %s closes the connection', async code => {
    const res = createRes(errorWithCode(code), true);
    await middleware(signedReq('/doc/output.bin'), res);
    expect(res.destroy).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
