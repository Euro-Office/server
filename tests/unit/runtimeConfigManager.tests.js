/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const {afterAll, afterEach, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const fsWatch = require('fs');
const fsPromises = require('fs/promises');
const os = require('os');
const path = require('path');
const operationContext = require('../../Common/sources/operationContext');
const runtimeConfigManager = require('../../Common/sources/runtimeConfigManager');
const utils = require('../../Common/sources/utils');

afterEach(() => {
  runtimeConfigManager.closeRuntimeConfigWatcher();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('closes a healthy native runtime config watcher', async () => {
  const nativeWatcher = {close: jest.fn(), on: jest.fn()};
  jest.spyOn(fsPromises, 'statfs').mockResolvedValue({type: 0xef53});
  const watch = jest.spyOn(fsWatch, 'watch').mockReturnValue(nativeWatcher);
  const watchFile = jest.spyOn(fsWatch, 'watchFile').mockReturnValue({});

  await runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  expect(watch).toHaveBeenCalledTimes(1);
  expect(nativeWatcher.close).not.toHaveBeenCalled();

  runtimeConfigManager.closeRuntimeConfigWatcher();

  expect(nativeWatcher.close).toHaveBeenCalledTimes(1);
  expect(watchFile).not.toHaveBeenCalled();
});

test('closes the runtime watcher and clears its pending reload timer', async () => {
  jest.useFakeTimers();
  let changeListener;
  const watcher = {close: jest.fn()};
  const watchWithFallback = jest.spyOn(utils, 'watchWithFallback').mockImplementation(async (_ctx, _dir, _file, listener) => {
    changeListener = listener;
    return watcher;
  });
  const cleanRuntimeConfigCache = jest.spyOn(operationContext.global, 'cleanRuntimeConfigCache');

  await runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  changeListener('change', 'runtime.json');
  expect(jest.getTimerCount()).toBe(1);
  expect(watcher.close).not.toHaveBeenCalled();

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(jest.getTimerCount()).toBe(0);
  jest.runOnlyPendingTimers();

  expect(watchWithFallback).toHaveBeenCalledTimes(1);
  expect(watcher.close).toHaveBeenCalledTimes(1);
  expect(cleanRuntimeConfigCache).not.toHaveBeenCalled();

  changeListener('change', 'runtime.json');
  expect(jest.getTimerCount()).toBe(0);
});

test('closes a watcher when shutdown races with watcher initialization', async () => {
  let resolveWatcher;
  const watcher = {close: jest.fn()};
  jest.spyOn(utils, 'watchWithFallback').mockImplementation(
    () =>
      new Promise(resolve => {
        resolveWatcher = () => resolve(watcher);
      })
  );

  const initialization = runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(watcher.close).not.toHaveBeenCalled();
  resolveWatcher();

  await initialization;

  expect(watcher.close).toHaveBeenCalledTimes(1);

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(watcher.close).toHaveBeenCalledTimes(1);
});

test('closes a stale watcher that resolves while the newer initialization is pending', async () => {
  let resolveFirst;
  let resolveSecond;
  const firstWatcher = {close: jest.fn()};
  const secondWatcher = {close: jest.fn()};
  jest.spyOn(utils, 'watchWithFallback').mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveFirst = () => resolve(firstWatcher);
      })
  );
  jest.spyOn(utils, 'watchWithFallback').mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveSecond = () => resolve(secondWatcher);
      })
  );

  const firstInitialization = runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  const secondInitialization = runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  resolveFirst();
  await firstInitialization;
  expect(firstWatcher.close).toHaveBeenCalledTimes(1);

  resolveSecond();
  await secondInitialization;
  expect(secondWatcher.close).not.toHaveBeenCalled();

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(firstWatcher.close).toHaveBeenCalledTimes(1);
  expect(secondWatcher.close).toHaveBeenCalledTimes(1);
});

test('closeRuntimeConfigWatcher is idempotent', async () => {
  const watcher = {close: jest.fn()};
  jest.spyOn(utils, 'watchWithFallback').mockResolvedValue(watcher);

  await runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  expect(watcher.close).not.toHaveBeenCalled();

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(watcher.close).toHaveBeenCalledTimes(1);

  runtimeConfigManager.closeRuntimeConfigWatcher();

  expect(watcher.close).toHaveBeenCalledTimes(1);
});

test('closes the previous watcher when initialization runs again', async () => {
  const firstWatcher = {close: jest.fn()};
  const secondWatcher = {close: jest.fn()};
  jest.spyOn(utils, 'watchWithFallback').mockResolvedValueOnce(firstWatcher).mockResolvedValueOnce(secondWatcher);

  await runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  expect(firstWatcher.close).not.toHaveBeenCalled();

  await runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});

  expect(firstWatcher.close).toHaveBeenCalledTimes(1);
  expect(secondWatcher.close).not.toHaveBeenCalled();

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(firstWatcher.close).toHaveBeenCalledTimes(1);
  expect(secondWatcher.close).toHaveBeenCalledTimes(1);
});

test('a stale native initialization does not remove the active polling listener', async () => {
  const pending = [];
  let pollingListener;
  jest.useFakeTimers();
  const cleanRuntimeConfigCache = jest.spyOn(operationContext.global, 'cleanRuntimeConfigCache');
  jest.spyOn(fsPromises, 'statfs').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const unwatchFile = jest.spyOn(fsWatch, 'unwatchFile').mockImplementation(() => {});
  const watchFile = jest.spyOn(fsWatch, 'watchFile').mockImplementation((_file, _opts, listener) => {
    pollingListener = listener;
    return {};
  });
  const nativeWatcher = {
    close: jest.fn(),
    on: jest.fn()
  };
  const watch = jest.spyOn(fsWatch, 'watch').mockReturnValue(nativeWatcher);

  const older = runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  const newer = runtimeConfigManager.initRuntimeConfigWatcher({logger: {info: jest.fn()}});
  pending[1]({type: 0x6969});
  await newer;

  pending[0]({type: 0xef53});
  await older;

  expect(unwatchFile).not.toHaveBeenCalled();
  expect(watch).toHaveBeenCalledTimes(1);
  expect(nativeWatcher.close).toHaveBeenCalledTimes(1);
  expect(watchFile).toHaveBeenCalledTimes(1);

  // Deliver a polling event after the stale native watcher has been closed.
  pollingListener({isFile: true, mtime: 2}, {mtime: 1});
  jest.runOnlyPendingTimers();

  expect(cleanRuntimeConfigCache).toHaveBeenCalledTimes(1);

  runtimeConfigManager.closeRuntimeConfigWatcher();
  expect(unwatchFile).toHaveBeenCalledTimes(1);
  expect(unwatchFile).toHaveBeenCalledWith(watchFile.mock.calls[0][0], pollingListener);
  expect(nativeWatcher.close).toHaveBeenCalledTimes(1);
});

describe('changes of the file', () => {
  const dir = fsWatch.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-'));
  const file = path.join(dir, 'Data', 'runtime.json');
  const ctx = {logger: {error: jest.fn()}};
  const readFile = () => JSON.parse(fsWatch.readFileSync(file, 'utf8'));
  let manager;

  function write(text) {
    fsWatch.mkdirSync(path.dirname(file), {recursive: true});
    fsWatch.writeFileSync(file, text);
  }

  beforeEach(() => {
    fsWatch.rmSync(path.dirname(file), {force: true, recursive: true});
    const before = process.env.NODE_CONFIG;
    process.env.NODE_CONFIG = JSON.stringify({runtimeConfig: {filePath: file}});
    jest.isolateModules(() => {
      manager = require('../../Common/sources/runtimeConfigManager');
    });
    if (before === undefined) delete process.env.NODE_CONFIG;
    else process.env.NODE_CONFIG = before;
  });

  afterAll(() => {
    fsWatch.rmSync(dir, {force: true, recursive: true});
  });

  test('are merged into the settings, also those written by hand since they were read', async () => {
    expect(await manager.saveConfig(ctx, {wopi: {enable: true}})).toEqual({wopi: {enable: true}});
    expect(readFile()).toEqual({wopi: {enable: true}});
    write('{"wopi": {"enable": true, "other": 1}, "email": {}}');
    await manager.saveConfig(ctx, {wopi: {enable: false}});
    const saved = {wopi: {enable: false, other: 1}, email: {}};
    expect(readFile()).toEqual(saved);
    expect(await manager.getConfig(ctx)).toEqual(saved);
  });

  test('do not undo each other at the same time', async () => {
    write('{"adminPanel": {"passwordHash": "old"}}');
    const writeFile = fsPromises.writeFile;
    // the first change is the last one to reach the disk
    jest.spyOn(fsPromises, 'writeFile').mockImplementationOnce(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return writeFile(...args);
    });
    await Promise.all([
      manager.saveConfig(ctx, {wopi: {enable: true}}),
      manager.saveConfig(ctx, {adminPanel: {passwordHash: 'new'}}),
      manager.saveConfig(ctx, {email: {a: 1}})
    ]);
    const saved = {adminPanel: {passwordHash: 'new'}, wopi: {enable: true}, email: {a: 1}};
    expect(readFile()).toEqual(saved);
    expect(await manager.getConfig(ctx)).toEqual(saved);
  });

  test('are refused when the settings in the file cannot be read', async () => {
    for (const text of ['{"adminPanel": {"passwordHash": "hash"},}', '', '[]', 'null']) {
      write(text);
      await expect(manager.saveConfig(ctx, {wopi: {enable: true}})).rejects.toMatchObject({code: 'INVALID_CONFIG'});
      expect(fsWatch.readFileSync(file, 'utf8')).toBe(text);
    }
    jest.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('permission denied'), {code: 'EACCES'}));
    await expect(manager.saveConfig(ctx, {wopi: {enable: true}})).rejects.toMatchObject({code: 'EACCES'});

    // a reset does not keep anything, and later changes work again
    write('{');
    await expect(manager.updateConfig(ctx, current => current)).rejects.toMatchObject({code: 'INVALID_CONFIG'});
    await manager.replaceConfig(ctx, current => ({was: current}));
    await manager.saveConfig(ctx, {wopi: {enable: true}});
    expect(readFile()).toEqual({was: null, wopi: {enable: true}});
  });

  test('are refused when a part of them would get lost', async () => {
    for (const [text, change, name] of [
      ['{"adminPanel": "oops"}', {adminPanel: {passwordHash: 'new'}}, 'adminPanel is not'],
      ['{"wopi": {"a": [1]}}', {wopi: {b: 1, a: {c: 1}}}, 'wopi.a is not']
    ]) {
      write(text);
      await expect(manager.saveConfig(ctx, change)).rejects.toMatchObject({code: 'INVALID_CONFIG', message: expect.stringContaining(name)});
      expect(fsWatch.readFileSync(file, 'utf8')).toBe(text);
    }
    // nothing is lost here
    write('{"adminPanel": null, "wopi": {"a": 1, "b": {"c": 1}}, "email": {"a": 1}}');
    await manager.saveConfig(ctx, {adminPanel: {passwordHash: 'new'}, wopi: {a: 'x', b: [2]}, email: {}});
    expect(readFile()).toEqual({adminPanel: {passwordHash: 'new'}, wopi: {a: 'x', b: [2]}, email: {a: 1}});
  });

  test('are not undone in the cache by a slow read from before', async () => {
    write('{"a": 1}');
    const readFileAsync = fsPromises.readFile;
    let finish;
    jest.spyOn(fsPromises, 'readFile').mockImplementationOnce(async (...args) => {
      const text = await readFileAsync(...args);
      await new Promise(resolve => (finish = resolve));
      return text;
    });
    const read = manager.getConfig(ctx);
    await manager.saveConfig(ctx, {b: 2});
    finish();
    expect(await read).toEqual({a: 1, b: 2});
    expect(await manager.getConfig(ctx)).toEqual({a: 1, b: 2});
  });

  // The routes that do more than merging a change
  test('keep a new admin password when keys are rotated or settings are reset at the same time', async () => {
    const http = require('http');
    const express = require('../../AdminPanel/server/node_modules/express');
    const before = process.env.NODE_CONFIG;
    process.env.NODE_CONFIG = JSON.stringify({runtimeConfig: {filePath: file}});
    const app = express();
    jest.isolateModules(() => {
      jest.doMock('../../AdminPanel/server/sources/middleware/auth', () => ({
        validateJWT: (req, _res, next) => {
          const {Context} = require('../../Common/sources/operationContext');
          req.ctx = new Context();
          req.ctx.initTenantCache().then(() => next(), next);
        }
      }));
      manager = require('../../Common/sources/runtimeConfigManager');
      app.use('/config', require('../../AdminPanel/server/sources/routes/config/router'));
      app.use('/wopi', require('../../AdminPanel/server/sources/routes/wopi/router'));
    });
    if (before === undefined) delete process.env.NODE_CONFIG;
    else process.env.NODE_CONFIG = before;
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const post = async (route, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/${route}`, {
        method: 'POST',
        headers: {'content-type': 'application/json', connection: 'close'},
        body: JSON.stringify(body)
      });
      return {status: res.status, body: await res.json()};
    };
    try {
      const writeFile = fsPromises.writeFile;
      for (const [route, body, wopi] of [
        ['wopi/rotate-keys', {}, {enable: true, publicKey: expect.any(String)}],
        ['config/reset', {paths: ['wopi.enable']}, {}],
        ['config/reset', {paths: ['*']}, undefined]
      ]) {
        await manager.replaceConfig(ctx, () => ({adminPanel: {passwordHash: 'old'}, wopi: {enable: true}}));
        // the new password is still on its way to the disk when the other request comes
        jest.spyOn(fsPromises, 'writeFile').mockImplementationOnce(async (...args) => {
          await new Promise(resolve => setTimeout(resolve, 200));
          return writeFile(...args);
        });
        const password = manager.saveConfig(ctx, {adminPanel: {passwordHash: 'new'}});
        const answer = await post(route, body);
        await password;
        expect(answer.status).toBe(200);
        const saved = readFile();
        expect(saved.adminPanel).toEqual({passwordHash: 'new'});
        if (wopi) expect(saved.wopi).toEqual(route === 'config/reset' ? wopi : expect.objectContaining(wopi));
        else expect(saved.wopi).toBe(undefined);
        if (route === 'wopi/rotate-keys') expect(answer.body).toEqual(saved);
      }

      // settings that cannot be read are only replaced when all of them are reset
      write('{"adminPanel": ');
      await new Promise(resolve => setTimeout(resolve, 10));
      expect((await post('config/reset', {paths: ['wopi.enable']})).status).toBe(500);
      expect(fsWatch.readFileSync(file, 'utf8')).toBe('{"adminPanel": ');
      expect((await post('config/reset', {paths: ['*']})).status).toBe(200);
      expect(readFile()).toEqual({});
    } finally {
      await new Promise(resolve => server.close(resolve));
      jest.dontMock('../../AdminPanel/server/sources/middleware/auth');
    }
  });

  test('do not count when the file cannot be written', async () => {
    write('{"wopi": {"enable": true, "list": [1]}}');
    const before = await manager.getConfig(ctx);
    const readOnly = Object.assign(new Error('read-only file system'), {code: 'EROFS'});
    jest.spyOn(fsPromises, 'writeFile').mockRejectedValueOnce(readOnly).mockRejectedValueOnce(readOnly);
    await expect(manager.saveConfig(ctx, {wopi: {enable: false, list: []}})).rejects.toBe(readOnly);
    await expect(manager.replaceConfig(ctx, () => ({}))).rejects.toBe(readOnly);
    expect(await manager.getConfig(ctx)).toBe(before);
    expect(before).toEqual({wopi: {enable: true, list: [1]}});
    // the next change does not include the failed one
    await manager.saveConfig(ctx, {email: {a: 1}});
    expect(readFile()).toEqual({wopi: {enable: true, list: [1]}, email: {a: 1}});
  });
});
