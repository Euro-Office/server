// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const co = require('co');
const commonDefines = require('../../Common/sources/commondefines');
const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');
const docsCoServer = require('../../DocService/sources/DocsCoServer');
const {EditorStat} = require('../../DocService/sources/editorDataMemory');
const wopiClient = require('../../DocService/sources/wopiClient');
const wopiUtils = require('../../DocService/sources/wopiUtils');
const wopiEgress = require('../../DocService/sources/wopiEgress');
const converter = require('../../FileConverter/sources/converter');

const HOST_A = 'https://a.example';
const HOST_B = 'https://b.example:8443';
const STAR_ONLY = [{address: '*', allowed: true}];

let tenantSeq = 0;
let originalStat;
let store;
let download;

function makeCtx(cfg = {}) {
  const ctx = new operationContext.Context();
  ctx.setTenant(`pin-tenant-${++tenantSeq}`);
  const values = {
    'FileConverter.converter.downloadAttemptMaxCount': 1,
    'FileConverter.converter.downloadAttemptDelay': 0,
    'wopi.requireIpFilterRule': true,
    'wopi.pinFirstHost': true,
    'services.CoAuthoring.ipfilter.rules': STAR_ONLY,
    ...cfg
  };
  const getCfg = ctx.getCfg.bind(ctx);
  ctx.getCfg = (key, def) => (key in values ? values[key] : getCfg(key, def));
  return ctx;
}

// a launch: CheckFileInfo with the access token the WOPI host handed out
function launch(ctx, host, accessToken = 'tok') {
  return wopiClient._checkFileInfoForTesting(ctx, `${host}/wopi/files/1`, {access_token: accessToken}, undefined, true);
}

beforeEach(() => {
  originalStat = docsCoServer.editorStat;
  store = new EditorStat();
  docsCoServer.editorStat = store;
  jest.spyOn(utils, 'dnsLookup').mockResolvedValue([{address: '93.184.216.34', family: 4}]);
  jest.spyOn(wopiUtils, 'fillStandardHeaders').mockResolvedValue(undefined);
  download = jest.spyOn(utils, 'downloadUrlPromise').mockImplementation(async () => ({response: {headers: {}}, body: '{"BaseFileName":"a.docx"}'}));
});

afterEach(() => {
  docsCoServer.editorStat = originalStat;
  jest.restoreAllMocks();
});

describe('WOPI host pinning without an ipfilter rule', () => {
  test('the first host that opens a document is pinned', async () => {
    const ctx = makeCtx();
    const {fileInfo} = await launch(ctx, HOST_A);
    expect(fileInfo.error).toBeUndefined();
    expect(await store.getWopiPinnedHost(ctx)).toBe(HOST_A);
  });

  test('a second host is refused once a host is pinned', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    download.mockClear();
    const {fileInfo} = await launch(ctx, HOST_B);
    expect(fileInfo.error).toBe(true);
    await expect(wopiEgress.post(ctx, `${HOST_B}/wopi/files/1`, {})).rejects.toMatchObject({isWopiDestinationRefused: true});
    expect(download).not.toHaveBeenCalled();
    expect(await store.getWopiPinnedHost(ctx)).toBe(HOST_A);
  });

  test('a configured rule turns pinning off', async () => {
    const ctx = makeCtx({'services.CoAuthoring.ipfilter.rules': [{address: 'a.example', allowed: true}, ...STAR_ONLY]});
    expect((await launch(ctx, HOST_A)).fileInfo.error).toBeUndefined();
    expect((await launch(ctx, HOST_B)).fileInfo.error).toBe(true);
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });

  test('the flag turns pinning off', async () => {
    const ctx = makeCtx({'wopi.pinFirstHost': false});
    expect((await launch(ctx, HOST_A)).fileInfo.error).toBe(true);
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });

  test('a request without an access token never pins', async () => {
    const ctx = makeCtx();
    expect((await launch(ctx, HOST_A, '')).fileInfo.error).toBe(true);
    expect(download).not.toHaveBeenCalled();
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });

  test('a launch with access_header pins and sends the token as header only', async () => {
    const ctx = makeCtx();
    const auth = {access_token: '', access_header: 'X-Office-Access-Token: tok'};
    const {fileInfo} = await wopiClient._checkFileInfoForTesting(ctx, `${HOST_A}/wopi/files/1`, auth, undefined, true);
    expect(fileInfo.error).toBeUndefined();
    expect(download.mock.calls[0][1]).toBe(`${HOST_A}/wopi/files/1`);
    expect(download.mock.calls[0][2].headers).toHaveProperty('X-Office-Access-Token', 'tok');
    expect(await store.getWopiPinnedHost(ctx)).toBe(HOST_A);
  });

  test('a host that refuses the access token never pins', async () => {
    const ctx = makeCtx();
    download.mockRejectedValueOnce(Object.assign(new Error('401'), {statusCode: 401}));
    expect((await launch(ctx, HOST_A)).fileInfo.error).toBe(true);
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });

  test('a request that is not a launch never pins', async () => {
    const ctx = makeCtx();
    expect((await wopiClient._checkFileInfoForTesting(ctx, `${HOST_A}/wopi/files/1`, {access_token: 'tok'})).fileInfo.error).toBe(true);
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });

  test('the pin is cached in process instead of read from the store per request', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    const read = jest.spyOn(store, 'getWopiPinnedHost');
    for (let i = 0; i < 3; ++i) {
      expect((await wopiEgress.evaluateDestination(ctx, `${HOST_A}/wopi/files/1`)).status).toBe(0);
    }
    expect(read).not.toHaveBeenCalled();
  });

  test('two concurrent first launches end with one pin', async () => {
    const ctx = makeCtx();
    const [a, b] = await Promise.all([launch(ctx, HOST_A), launch(ctx, HOST_B)]);
    const pinned = await store.getWopiPinnedHost(ctx);
    expect([HOST_A, HOST_B]).toContain(pinned);
    expect([a.fileInfo.error, b.fileInfo.error].filter(Boolean)).toHaveLength(1);
    expect((pinned === HOST_A ? a : b).fileInfo.error).toBeUndefined();
  });

  test('a same-origin CheckFileInfo redirect before the first pin pins the host', async () => {
    const ctx = makeCtx();
    download.mockImplementationOnce(async (_ctx, _uri, opts) => opts.beforeRedirect({href: `${HOST_A}/wopi/files/2?access_token=tok`}));
    const {fileInfo, redirectedWopiSrc} = await launch(ctx, HOST_A);
    expect(fileInfo.error).toBeUndefined();
    expect(redirectedWopiSrc).toBe(`${HOST_A}/wopi/files/2`);
    expect(await store.getWopiPinnedHost(ctx)).toBe(HOST_A);
  });

  test('a cross-origin CheckFileInfo redirect before the first pin is refused', async () => {
    const ctx = makeCtx();
    download.mockImplementationOnce(async (_ctx, _uri, opts) => opts.beforeRedirect({href: `${HOST_B}/wopi/files/1?access_token=tok`}));
    expect((await launch(ctx, HOST_A)).fileInfo.error).toBe(true);
    expect(await store.getWopiPinnedHost(ctx)).toBeNull();
  });
});

describe('WOPI host pinning in the converter', () => {
  // DocService queues the task, the converter runs it in another process with an empty memory store of its own
  async function queueAndConvert(ctx, fileUrl, redirectTo) {
    const cmd = new commonDefines.InputCommand();
    cmd.setDocId(`pin-conv-${tenantSeq}`);
    cmd.setFormat('docx');
    cmd.setUrl(`${HOST_A}/wopi/files/1`);
    cmd.setWithAuthorization(false);
    cmd.setWopiParams({
      commonInfo: {fileInfo: {FileUrl: fileUrl, Size: 100}},
      userAuth: {wopiSrc: `${HOST_A}/wopi/files/1`, access_token: 'tok'}
    });
    const queued = new commonDefines.TaskQueueData();
    queued.setCtx(ctx);
    queued.setCmd(cmd);
    queued.setToFile('out.docx');
    const queue = {addTask: jest.fn().mockResolvedValue(undefined)};
    await co(docsCoServer.addTask(queued, 0, queue));
    const task = new commonDefines.TaskQueueData(JSON.parse(JSON.stringify(queue.addTask.mock.calls[0][0])));

    const converterStore = new EditorStat();
    docsCoServer.editorStat = converterStore;
    const storeRead = jest.spyOn(converterStore, 'getWopiPinnedHost');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 2 * 60 * 1000);
    download.mockClear();
    download.mockRejectedValue(Object.assign(new Error('stop after the download'), {code: 'ETIMEDOUT'}));
    if (redirectTo) {
      download.mockImplementationOnce(async (_ctx, _uri, opts) => opts.beforeRedirect({href: redirectTo}));
    }
    try {
      await co(converter.ExecuteTask(ctx, task));
    } catch (_err) {
      // only whether the download was sent matters here
    }
    expect(storeRead).not.toHaveBeenCalled();
    return download.mock.calls.map(call => call[1]);
  }

  test('the converter downloads from the host DocService pinned', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    expect(await queueAndConvert(ctx, `${HOST_A}/file`)).toEqual([`${HOST_A}/file`]);
  });

  test('the converter refuses a host other than the pinned one', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    expect(await queueAndConvert(ctx, `${HOST_B}/file`)).toEqual([]);
  });

  test('the converter refuses every host while nothing is pinned', async () => {
    const ctx = makeCtx();
    expect(await queueAndConvert(ctx, `${HOST_A}/file`)).toEqual([]);
  });

  test('the converter follows a redirect to the pinned host', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    expect(await queueAndConvert(ctx, `${HOST_A}/file`, `${HOST_A}/moved`)).toEqual([`${HOST_A}/file`, `${HOST_A}/moved`]);
  });

  test('the converter refuses a redirect to another host', async () => {
    const ctx = makeCtx();
    await launch(ctx, HOST_A);
    expect(await queueAndConvert(ctx, `${HOST_A}/file`, `${HOST_B}/moved`)).toEqual([`${HOST_A}/file`]);
  });
});
