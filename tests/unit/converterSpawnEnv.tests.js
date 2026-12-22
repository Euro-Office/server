// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, jest, beforeEach, afterEach} = require('@jest/globals');

jest.mock('../../FileConverter/node_modules/@expo/spawn-async', () => jest.fn());

const os = require('os');
const co = require('../../FileConverter/node_modules/co');
const spawnAsync = require('../../FileConverter/node_modules/@expo/spawn-async');
const operationContext = require('../../Common/sources/operationContext');
const converter = require('../../FileConverter/sources/converter');

const ctx = operationContext.global;
const SECRETS = {DB_PWD: 'db-password', JWT_SECRET: 'jwt-secret', NODE_CONFIG: '{"secret":"from-node-config"}'};

function fakeChild() {
  const promise = Promise.resolve({status: 0, stdout: '', stderr: ''});
  promise.child = {stdin: {end() {}}, stdout: {destroy() {}}, stderr: {destroy() {}}, kill() {}};
  return promise;
}

async function runSpawnProcess(builderParams, authorProps = {}) {
  const dataConvert = {serialize: jest.fn(), serializeHidden: jest.fn(async () => null), serializeOptions: jest.fn(() => '{}'), fileFrom: 'in'};
  const task = {getVisibilityTimeout: () => 60};
  await co(converter.spawnProcess(ctx, builderParams, {temp: os.tmpdir(), result: os.tmpdir()}, dataConvert, authorProps, new Date(), task, false));
  expect(spawnAsync).toHaveBeenCalledTimes(1);
  return spawnAsync.mock.calls[0][2].env;
}

let savedEnv;
beforeEach(() => {
  savedEnv = {...process.env};
  Object.assign(process.env, SECRETS, {APPLICATION_NAME: 'euro-office'});
  spawnAsync.mockImplementation(fakeChild);
});
afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in savedEnv)) {
      delete process.env[name];
    }
  }
  Object.assign(process.env, savedEnv);
  jest.restoreAllMocks();
});

describe('spawnProcess environment', () => {
  test('x2t gets the allowlisted environment, not the worker secrets', async () => {
    const env = await runSpawnProcess(null, {lastModifiedBy: 'Jane', modified: '2026-11-09T00:00:00Z'});
    for (const name of Object.keys(SECRETS)) {
      expect(env).not.toHaveProperty(name);
    }
    expect(env.APPLICATION_NAME).toBe('euro-office');
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.LAST_MODIFIED_BY).toBe('Jane');
    expect(env.MODIFIED).toBe('2026-11-09T00:00:00Z');
  });

  test('docbuilder gets the same environment', async () => {
    jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => {});
    const env = await runSpawnProcess({});
    for (const name of Object.keys(SECRETS)) {
      expect(env).not.toHaveProperty(name);
    }
    expect(env.APPLICATION_NAME).toBe('euro-office');
  });
});
