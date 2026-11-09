// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, beforeEach, afterEach, jest} = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('../../DocService/node_modules/jsonwebtoken');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const tenantManager = require('../../Common/sources/tenantManager');
const taskResult = require('../../DocService/sources/taskresult');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const canvasService = require('../../DocService/sources/canvasservice');

const SESSION_SECRET = 'session-secret-for-tests';
const DOC_ID = '26445993';
const ISSUED_KEY = '_4242';

let baseDir; // a few levels above the storage folder, so writes that leave it are still seen
let storageRoot;
let docDir;

function sessionToken() {
  return jwt.sign(
    {document: {key: DOC_ID, permissions: {edit: false, download: true}}, editorConfig: {user: {id: 'viewer', index: 1}}},
    utils.getJwtHsKey(SESSION_SECRET),
    {algorithm: 'HS256', expiresIn: '1h'}
  );
}

async function downloadAs(cmd, body) {
  const req = {
    method: 'POST',
    url: '/downloadas/' + DOC_ID,
    query: {cmd: JSON.stringify({id: DOC_ID, tokenSession: sessionToken(), ...cmd})},
    params: {docid: DOC_ID},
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
  jest.spyOn(taskResult, 'select').mockResolvedValue([]);
  jest.spyOn(taskResult, 'addRandomKeyTask').mockImplementation(function* (_ctx, key) {
    return yield Promise.resolve({key: key + ISSUED_KEY});
  });
  jest.spyOn(docsCoServer, 'addTask').mockImplementation(function* () {});
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(baseDir, {recursive: true, force: true});
});

describe('downloadAs save parts', () => {
  test('a multipart save continues under the key the server issued', async () => {
    const first = await downloadAs({c: 'save', savetype: 0, saveindex: 1}, 'part1');
    expect(first).toEqual({status: 200, data: ISSUED_KEY});
    const last = await downloadAs({c: 'save', savetype: 2, saveindex: 2, savekey: first.data}, 'part2');
    expect(last).toEqual({status: 200, data: ISSUED_KEY});
    expect(fs.readFileSync(path.join(storageRoot, 'data', DOC_ID + ISSUED_KEY, 'Editor1.bin'), 'utf8')).toBe('part1');
    expect(fs.readFileSync(path.join(storageRoot, 'data', DOC_ID + ISSUED_KEY, 'Editor2.bin'), 'utf8')).toBe('part2');
  });

  test('a single-request save gets a fresh key', async () => {
    const res = await downloadAs({c: 'save', savetype: 3, format: 'bin'}, 'whole');
    expect(res).toEqual({status: 200, data: ISSUED_KEY});
    expect(fs.readFileSync(path.join(storageRoot, 'data', DOC_ID + ISSUED_KEY, 'Editor.bin'), 'utf8')).toBe('whole');
  });

  test.each([
    ['/', 3],
    ['/.', 3],
    ['/./', 3],
    ['/../../../outside', 2],
    ['_other/sub', 2],
    ['_1/../..', 2],
    ['_12x', 2],
    [42, 2],
    [['_1'], 2]
  ])('rejects savekey %j (savetype %d) without writing', async (savekey, savetype) => {
    const res = await downloadAs({c: 'save', savetype, saveindex: 1, format: 'bin', savekey}, 'TAMPERED');
    expect(res.status).toBe(400);
    expect(listFiles()).toEqual([path.join('data', DOC_ID, 'Editor.bin')]);
    expect(fs.readFileSync(path.join(docDir, 'Editor.bin'), 'utf8')).toBe('ORIGINAL');
    expect(docsCoServer.addTask).not.toHaveBeenCalled();
  });

  test.each([
    ['x/../../../../../escape/evil.txt', 3, undefined],
    ['x\\..\\..\\..\\..\\..\\escape\\evil.txt', 3, undefined],
    ['x/../../../../../escape/evil.txt', 3, ISSUED_KEY],
    ['x\\..\\..\\..\\..\\..\\escape\\evil.txt', 2, ISSUED_KEY],
    ['bin/sub', 3, undefined]
  ])('rejects format %j (savetype %d, savekey %j) without writing', async (format, savetype, savekey) => {
    const res = await downloadAs({c: 'save', savetype, saveindex: 1, format, savekey}, 'TAMPERED');
    expect(res.status).toBe(400);
    expect(listFiles()).toEqual([path.join('data', DOC_ID, 'Editor.bin')]);
    expect(docsCoServer.addTask).not.toHaveBeenCalled();
  });

  test.each(['savefromorigin', 'sendmm'])('%s rejects a savekey the server did not issue', async c => {
    const res = await downloadAs({c, savetype: 3, savekey: '/', mailmergesend: {}}, 'TAMPERED');
    expect(res.status).toBe(400);
    expect(listFiles()).toEqual([path.join('data', DOC_ID, 'Editor.bin')]);
    expect(fs.readFileSync(path.join(docDir, 'Editor.bin'), 'utf8')).toBe('ORIGINAL');
  });
});
