// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect} = require('@jest/globals');
const spawnAsync = require('../../FileConverter/node_modules/@expo/spawn-async');
const {getChildEnv} = require('../../FileConverter/sources/childEnv');

const workerEnv = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/ds',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  LC_CTYPE: 'C.UTF-8',
  TMPDIR: '/var/tmp',
  LD_LIBRARY_PATH: '/opt/converter/bin',
  APPLICATION_NAME: 'euro-office',
  X2T_MEMORY_LIMIT: '4GiB',
  NODE_ENV: 'production-linux',
  NODE_CONFIG_DIR: '/etc/euro-office/documentserver',
  NODE_CONFIG: '{"services":{"CoAuthoring":{"secret":{"inbox":{"string":"from-node-config"}}}}}',
  JWT_SECRET: 'jwt-secret',
  DB_PWD: 'db-password',
  AMQP_URI: 'amqp://guest:broker-password@rabbitmq',
  REDIS_SERVER_PWD: 'redis-password',
  AWS_ACCESS_KEY_ID: 'storage-key',
  AWS_SECRET_ACCESS_KEY: 'storage-secret'
};
const secretValues = ['jwt-secret', 'db-password', 'broker-password', 'redis-password', 'storage-key', 'storage-secret', 'from-node-config'];

describe('getChildEnv', () => {
  test('keeps what the converter needs and nothing else', () => {
    expect(getChildEnv(workerEnv)).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/ds',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      LC_CTYPE: 'C.UTF-8',
      TMPDIR: '/var/tmp',
      LD_LIBRARY_PATH: '/opt/converter/bin',
      APPLICATION_NAME: 'euro-office',
      X2T_MEMORY_LIMIT: '4GiB'
    });
  });

  test('configured spawnOptions.env is passed on and wins over the worker value', () => {
    const env = getChildEnv(workerEnv, {X2T_MEMORY_LIMIT: '16GB', SIGNING_KEYSTORE_PASSPHRASE: 'configured'});
    expect(env.X2T_MEMORY_LIMIT).toBe('16GB');
    expect(env.SIGNING_KEYSTORE_PASSPHRASE).toBe('configured');
  });

  test('does not modify its inputs', () => {
    const parent = {...workerEnv};
    const configured = {X2T_MEMORY_LIMIT: '16GB'};
    const env = getChildEnv(parent, configured);
    env.PATH = 'changed';
    expect(parent).toEqual(workerEnv);
    expect(configured).toEqual({X2T_MEMORY_LIMIT: '16GB'});
  });

  test('a spawned child sees none of the worker secrets', async () => {
    const env = getChildEnv({...workerEnv, PATH: process.env.PATH});
    const res = await spawnAsync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {env});
    const childEnv = JSON.parse(res.stdout);
    expect(childEnv.APPLICATION_NAME).toBe('euro-office');
    for (const value of secretValues) {
      expect(res.stdout).not.toContain(value);
    }
    expect(childEnv.JWT_SECRET).toBeUndefined();
  });
});
