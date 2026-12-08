// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, beforeEach, afterEach, jest} = require('@jest/globals');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const constants = require('../../Common/sources/constants');
const tenantManager = require('../../Common/sources/tenantManager');
const taskResult = require('../../DocService/sources/taskresult');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');

const SESSION_SECRET = 'session-secret-for-tests';
const DOC_ID = '26445993';
const OTHER_DOC_ID = DOC_ID + '_7';
const SAVE_KEY_SHAPE = /^_[0-9a-f]{64}$/;

let baseDir; // a few levels above the storage folder, so writes that leave it are still seen
let storageRoot;
let docDir;

function sessionToken(docId = DOC_ID, userId = 'viewer') {
  return jwt.sign(
    {
      document: {key: docId, permissions: {edit: false, download: true}},
      editorConfig: {user: {id: userId, index: 1}, ds_sessionTimeConnect: Date.now()}
    },
    //session tokens are signed with the key derived for their purpose
    utils.getJwtHsKey(utils.deriveSecret(SESSION_SECRET, constants.JWT_PURPOSE_EDITOR_SESSION)),
    {algorithm: 'HS256', expiresIn: '1h'}
  );
}

async function downloadAs(cmd, body, {docId = DOC_ID, userId} = {}) {
  const req = {
    method: 'POST',
    url: '/downloadas/' + docId,
    query: {cmd: JSON.stringify({id: docId, tokenSession: sessionToken(docId, userId), ...cmd})},
    params: {docid: docId},
    headers: {},
    body: Buffer.from(body),
    get() {
      return undefined;
    }
  };
  const res = {};
  res.sendStatus = jest.fn(() => res);
  res.setHeader = jest.fn();
  res.send = jest.fn(() => res);
  await canvasService.downloadAs(req, res);
  const sent = res.send.mock.calls[0];
  return {status: res.sendStatus.mock.calls[0]?.[0] ?? 200, data: sent ? JSON.parse(sent[0]).data : undefined};
}

// files under baseDir, relative to the storage folder ('../..' for anything written outside it)
function listFiles() {
  return fs
    .readdirSync(baseDir, {recursive: true})
    .map(name => path.join(baseDir, name))
    .filter(name => fs.statSync(name).isFile())
    .map(name => path.relative(storageRoot, name));
}

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'downloadas-'));
  storageRoot = path.join(baseDir, 'a', 'b', 'storage');
  docDir = path.join(storageRoot, 'data', DOC_ID);
  fs.mkdirSync(docDir, {recursive: true});
  fs.writeFileSync(path.join(docDir, 'Editor.bin'), 'ORIGINAL');

  const getCfg = operationContext.Context.prototype.getCfg;
  jest.spyOn(operationContext.Context.prototype, 'initTenantCache').mockResolvedValue();
  jest.spyOn(operationContext.Context.prototype, 'getCfg').mockImplementation(function (key, def) {
    const value = getCfg.call(this, key, def);
    if ('storage' === key) {
      return {...value, name: 'storage-fs', cacheFolderName: 'data', fs: {...value.fs, folderPath: storageRoot}};
    }
    if ('services.CoAuthoring.token.enable.browser' === key) {
      return true;
    }
    return value;
  });
  jest.spyOn(tenantManager, 'getTenantSecret').mockResolvedValue(SESSION_SECRET);
  jest.spyOn(tenantManager, 'getTenantDerivedSecret').mockImplementation(async (_ctx, purpose) => utils.deriveSecret(SESSION_SECRET, purpose));
  jest.spyOn(taskResult, 'select').mockResolvedValue([]);
  //same key as the real one, without the database row
  jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (_ctx, key, opt_prefix, opt_size) {
    const id = undefined !== opt_prefix ? opt_prefix + crypto.randomBytes(opt_size).toString('hex') : key + '_' + 4242;
    return yield Promise.resolve({key: id});
  });
  jest.spyOn(docsCoServer, 'addTask').mockImplementation(function* () {});
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(baseDir, {recursive: true, force: true});
});

// start a save in parts and return the key the server issued for it
async function issueKey(opts) {
  const first = await downloadAs({c: 'save', savetype: 0, saveindex: 1}, 'part1', opts);
  expect(first.status).toBe(200);
  expect(first.data).toMatch(SAVE_KEY_SHAPE);
  docsCoServer.addTask.mockClear();
  return first.data;
}

async function expectRejected(cmd, opts) {
  const before = listFiles();
  const res = await downloadAs({c: 'save', saveindex: 1, format: 'bin', ...cmd}, 'REJECTED', opts);
  expect(res.status).toBe(400);
  expect(listFiles()).toEqual(before);
  expect(fs.readFileSync(path.join(docDir, 'Editor.bin'), 'utf8')).toBe('ORIGINAL');
  expect(docsCoServer.addTask).not.toHaveBeenCalled();
}

describe('downloadAs save parts', () => {
  test('a multipart save continues under the key the server issued', async () => {
    const key = await issueKey();
    expect(taskResult.addRandomKeyTask).toHaveBeenCalledWith(expect.anything(), DOC_ID, DOC_ID + key, 0);
    const middle = await downloadAs({c: 'save', savetype: 1, saveindex: 2, savekey: key}, 'part2');
    expect(middle).toEqual({status: 200, data: key});
    expect(docsCoServer.addTask).not.toHaveBeenCalled();
    const last = await downloadAs({c: 'save', savetype: 2, saveindex: 3, savekey: key}, 'part3');
    expect(last).toEqual({status: 200, data: key});
    expect(docsCoServer.addTask).toHaveBeenCalledTimes(1);
    const saveDir = path.join(storageRoot, 'data', DOC_ID + key);
    expect(fs.readFileSync(path.join(saveDir, 'Editor1.bin'), 'utf8')).toBe('part1');
    expect(fs.readFileSync(path.join(saveDir, 'Editor2.bin'), 'utf8')).toBe('part2');
    expect(fs.readFileSync(path.join(saveDir, 'Editor3.bin'), 'utf8')).toBe('part3');
  });

  test('a single-request save gets a fresh key', async () => {
    const res = await downloadAs({c: 'save', savetype: 3, format: 'bin'}, 'whole');
    expect(res.status).toBe(200);
    expect(res.data).toMatch(SAVE_KEY_SHAPE);
    expect(fs.readFileSync(path.join(storageRoot, 'data', DOC_ID + res.data, 'Editor.bin'), 'utf8')).toBe('whole');
    const again = await downloadAs({c: 'save', savetype: 3, format: 'bin'}, 'whole');
    expect(again.data).toMatch(SAVE_KEY_SHAPE);
    expect(again.data).not.toBe(res.data);
  });

  test.each([
    ['/', 3],
    ['/.', 3],
    ['/./', 3],
    ['/../../../outside', 2],
    ['_other/sub', 2],
    ['_1/../..', 2],
    ['_12x', 2],
    ['_7', 2],
    ['_4242', 1],
    ['_' + 'a'.repeat(64), 2],
    [42, 2],
    [['_1'], 2]
  ])('rejects savekey %j (savetype %d) without writing', async (savekey, savetype) => {
    await expectRejected({savetype, savekey});
  });

  test.each([1, 2, undefined])('rejects savetype %j without savekey', async savetype => {
    await expectRejected({savetype});
  });

  test('rejects a key that was changed after it was issued', async () => {
    const key = await issueKey();
    const flip = c => ('0' === c ? '1' : '0');
    await expectRejected({savetype: 2, savekey: key.slice(0, -1) + flip(key.slice(-1))});
    await expectRejected({savetype: 2, savekey: '_' + flip(key[1]) + key.slice(2)});
    await expectRejected({savetype: 2, savekey: key.toUpperCase()});
  });

  test('rejects a key issued for another user', async () => {
    const key = await issueKey({userId: 'editor'});
    await expectRejected({savetype: 2, savekey: key}, {userId: 'viewer'});
  });

  test('rejects a key issued for another document', async () => {
    const key = await issueKey({docId: OTHER_DOC_ID});
    await expectRejected({savetype: 2, savekey: key});
    const own = await issueKey();
    await expectRejected({savetype: 2, savekey: own}, {docId: OTHER_DOC_ID});
  });

  test.each([
    ['x/../../../../../outside/other.txt', 3, false],
    ['x\\..\\..\\..\\..\\..\\outside\\other.txt', 3, false],
    ['x/../../../../../outside/other.txt', 3, true],
    ['x\\..\\..\\..\\..\\..\\outside\\other.txt', 2, true],
    ['bin/sub', 3, false]
  ])('rejects format %j (savetype %d, with issued key: %s) without writing', async (format, savetype, withKey) => {
    const savekey = withKey ? await issueKey() : undefined;
    await expectRejected({savetype, format, savekey});
  });

  test.each(['savefromorigin', 'sendmm'])('%s rejects a savekey the server did not issue', async c => {
    await expectRejected({c, savetype: 3, savekey: '/', mailmergesend: {}});
    await expectRejected({c, savetype: 3, savekey: '_7', mailmergesend: {}});
  });

  test.each(['savefromorigin', 'sendmm'])('%s rejects a continuation part without savekey', async c => {
    await expectRejected({c, savetype: 2, mailmergesend: {}});
  });
});
