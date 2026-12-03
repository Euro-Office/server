/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

'use strict';

require('./testSetup');

const assert = require('node:assert/strict');
const {describe, test} = require('@jest/globals');

const memoryStorage = require('../../DocService/sources/editorDataMemory');
const redisStorage = require('../../DocService/sources/editorDataRedis');
const redisKeys = require('../../DocService/sources/editorDataRedis/redisKeys');
const redisValueCodec = require('../../DocService/sources/editorDataRedis/redisValueCodec');
const {publicMethods} = require('./testHelpers');

const ctx = {tenant: 'tenant:世界'};

function clusterKeySlot(data, key) {
  return data._command(['CLUSTER', 'KEYSLOT', key]);
}

describe('editorDataRedis contract', () => {
  test('returns null for an absent saved state in the memory backend', async () => {
    const data = new memoryStorage.EditorData();

    assert.equal(await data.getdelSaved(ctx, 'document', 'operation-a'), null);
  });

  test('keeps the complete EditorData and EditorStat interfaces', async () => {
    const redisData = new redisStorage.EditorData();
    const memoryData = new memoryStorage.EditorData();
    const redisStat = new redisStorage.EditorStat();
    const memoryStat = new memoryStorage.EditorStat();

    try {
      assert.deepEqual(publicMethods(redisData), publicMethods(memoryData));
      assert.deepEqual(publicMethods(redisStat), publicMethods(memoryStat));

      for (const method of publicMethods(memoryData)) {
        assert.equal(redisData[method].length, memoryData[method].length, `EditorData.${method} arity changed`);
      }
      for (const method of publicMethods(memoryStat)) {
        assert.equal(redisStat[method].length, memoryStat[method].length, `EditorStat.${method} arity changed`);
      }
    } finally {
      await Promise.all([redisData.close(), redisStat.close()]);
    }
  });

  test('isolates document keys and co-locates one document for Redis Cluster', async () => {
    const data = new redisStorage.EditorData();
    const first = data._docKeys(ctx, 'doc:世界');
    const second = data._docKeys(ctx, 'other-doc');
    const otherTenant = data._docKeys({tenant: 'other'}, 'doc:世界');
    const indexKeys = data._indexKeys(ctx, 'doc:世界');
    const timerCleanupKey = redisKeys.forceSaveTimerCleanupKey(ctx, 'doc:世界');

    try {
      const firstHashTags = Object.values(first).map(key => key.match(/\{[^}]+\}/)?.[0]);
      assert.equal(new Set(firstHashTags).size, 1);
      assert.notEqual(first.presenceSet, second.presenceSet);
      assert.notEqual(first.presenceSet, otherTenant.presenceSet);
      assert.match(first.presenceSet, /[A-Za-z0-9_-]+$/);
      const shard = redisKeys.editorIndexShard(ctx, 'doc:世界');
      assert.deepEqual(
        Array.from({length: 3}, () => redisKeys.editorIndexShard(ctx, 'doc:世界')),
        [shard, shard, shard]
      );
      assert.equal(redisKeys.editorIndexTag(ctx, 'doc:世界'), `{editor:index:${shard}}`);
      assert.deepEqual(indexKeys, redisKeys.editorIndexKeys(ctx, 'doc:世界'));
      assert.deepEqual(indexKeys, redisKeys.editorIndexKeysForShard(shard));
      assert.deepEqual(indexKeys, redisKeys.editorIndexKeysForItem(JSON.parse(redisKeys.documentMember(ctx, 'doc:世界'))));
      assert.throws(() => redisKeys.editorIndexTagForShard(redisKeys.EDITOR_INDEX_SHARD_COUNT), /Invalid editor index shard/);
      assert.equal(indexKeys.documents.match(/\{[^}]+\}/)?.[0], indexKeys.forceSaveTimer.match(/\{[^}]+\}/)?.[0]);
      assert.equal(indexKeys.documents, `${redisKeys.cfgRedisPrefix}${redisKeys.editorIndexTag(ctx, 'doc:世界')}:documents`);
      assert.equal(indexKeys.forceSaveTimer, `${redisKeys.cfgRedisPrefix}${redisKeys.editorIndexTag(ctx, 'doc:世界')}:forcesavetimer`);
      assert.equal(timerCleanupKey.match(/\{[^}]+\}/)?.[0], indexKeys.forceSaveTimer.match(/\{[^}]+\}/)?.[0]);
      assert.notEqual(timerCleanupKey, redisKeys.forceSaveTimerCleanupKey(ctx, 'other-doc'));
      assert.notEqual(timerCleanupKey, redisKeys.forceSaveTimerCleanupKey({tenant: 'other'}, 'doc:世界'));
      if (process.env.TEST_REDIS_CLUSTER === 'true') {
        assert.equal(Number(await clusterKeySlot(data, timerCleanupKey)), Number(await clusterKeySlot(data, indexKeys.forceSaveTimer)));
      }
    } finally {
      await data.close();
    }
  });

  test('deterministically distributes different documents across index shards', async () => {
    const data = new redisStorage.EditorData();
    const documents = Array.from({length: redisKeys.EDITOR_INDEX_SHARD_COUNT * 4}, (_, index) => `distribution-document-${index}`);

    try {
      const shards = new Set(documents.map(docId => redisKeys.editorIndexShard(ctx, docId)));
      assert.ok(shards.size > 1);
      const tenantShards = new Set(['tenant-a', 'tenant-b', 'tenant-c'].map(tenant => redisKeys.editorIndexShard({tenant}, 'same-document')));
      assert.ok(tenantShards.size > 1);

      if (process.env.TEST_REDIS_CLUSTER === 'true') {
        const slots = await Promise.all(documents.map(docId => data._command(['CLUSTER', 'KEYSLOT', data._indexKeys(ctx, docId).documents])));
        assert.ok(new Set(slots.map(Number)).size > 1);

        for (const docId of documents.slice(0, 8)) {
          const keys = data._indexKeys(ctx, docId);
          const [documentSlot, forceSaveSlot] = await Promise.all([clusterKeySlot(data, keys.documents), clusterKeySlot(data, keys.forceSaveTimer)]);
          assert.equal(Number(documentSlot), Number(forceSaveSlot));
        }

        const allIndexSlots = await Promise.all(Object.values(data._indexKeys(ctx, documents[0])).map(key => clusterKeySlot(data, key)));
        assert.equal(new Set(allIndexSlots.map(Number)).size, 1);
      }
    } finally {
      await data.close();
    }
  });

  test('rejects unknown expiration queues instead of selecting a queue implicitly', async () => {
    const data = new redisStorage.EditorData();

    try {
      await assert.rejects(data._popExpiredAcrossShards('unknown', Date.now()), /Unknown expired editor-data queue/);
    } finally {
      await data.close();
    }
  });

  test('keeps statistics keys tenant-scoped and separate from document keys', async () => {
    const data = new redisStorage.EditorData();
    const stat = new redisStorage.EditorStat();

    try {
      assert.equal(stat._statBase(ctx), stat._statBase({...ctx}, 'ignored'));
      assert.notEqual(stat._statBase(ctx), stat._statBase({tenant: 'other'}));
      assert.notEqual(stat._statBase(ctx), data._docBase(ctx, 'doc'));
    } finally {
      await Promise.all([data.close(), stat.close()]);
    }
  });
});

describe('editorDataRedis value helpers', () => {
  test('encodes keys without leaving tenant or document separators ambiguous', () => {
    const encoded = redisKeys.encodePart('tenant:世界/doc');
    assert.ok(!encoded.includes(':'));
    assert.ok(!encoded.includes('/'));
    assert.equal(redisKeys.encodePart('same'), redisKeys.encodePart('same'));
  });

  test('round-trips document index members and rejects malformed values', () => {
    const member = redisKeys.documentMember(ctx, 'doc:世界');
    assert.deepEqual(redisKeys.decodeDocumentMember(Buffer.from(member)), ['tenant:世界', 'doc:世界']);
    assert.equal(redisKeys.decodeDocumentMember('not-json'), null);
    assert.equal(redisKeys.decodeDocumentMember(JSON.stringify(['only-one-part'])), null);
  });

  test('normalizes numeric and duration TTLs and rejects unusable ones', () => {
    assert.equal(redisValueCodec.ttlSeconds({getCfg: () => 1.2}, 'ttl', 0), 2);
    assert.equal(redisValueCodec.ttlSeconds({getCfg: () => '1500ms'}, 'ttl', 0), 2);
    assert.equal(redisValueCodec.ttlMilliseconds('1.5s'), 1500);
    // A tenant value Redis would reject falls back to the global value.
    for (const invalid of [0, -5, '', 'abc', 'P7D', '1e20', 1e17, NaN, null]) {
      assert.equal(redisValueCodec.ttlSeconds({getCfg: () => invalid}, 'ttl', 60), 60, `tenant value ${invalid}`);
      assert.throws(() => redisValueCodec.ttlSeconds({getCfg: () => invalid}, 'ttl', invalid), /ttl must be a positive duration/);
      assert.throws(() => redisValueCodec.ttlMilliseconds(invalid), /TTL must be a positive duration/);
    }
  });

  test('keeps ids that differ only in lone surrogates apart', () => {
    assert.notEqual(redisKeys.encodePart('a\ud800'), redisKeys.encodePart('a\udc00'));
    assert.notEqual(redisKeys.encodePart('a\ud800'), redisKeys.encodePart('a\ufffd'));
    assert.equal(redisKeys.encodePart('doc-1'), Buffer.from('doc-1').toString('base64url'));
    // Ids without lone surrogates keep their keys, JSON members included.
    const member = redisKeys.documentMember({tenant: 't'}, 'd');
    assert.equal(redisKeys.encodePart(member), Buffer.from(member).toString('base64url'));
    assert.equal(redisKeys.encodePart('CORP\\user'), Buffer.from('CORP\\user').toString('base64url'));
    assert.equal(redisKeys.encodePart('a\ud83d\ude00'), Buffer.from('a\ud83d\ude00').toString('base64url'));
    assert.ok(redisKeys.encodePart('a\ud800').startsWith('~'));
    assert.equal(redisValueCodec.losslessText('user1'), 'user1');
    assert.notEqual(redisValueCodec.losslessText('a\ud800'), redisValueCodec.losslessText('a\udc00'));
  });

  test('handles Redis replies and JSON values defensively', () => {
    assert.equal(redisValueCodec.toRedisString(Buffer.from('世界')), '世界');
    assert.deepEqual(redisValueCodec.jsonDecode(Buffer.from('{"a":1}'), {}), {a: 1});
    assert.deepEqual(redisValueCodec.jsonDecode('invalid', {fallback: true}), {fallback: true});
    assert.equal(redisValueCodec.jsonDecode(null, 'fallback'), 'fallback');
    assert.equal(redisValueCodec.jsonEncode(undefined), 'null');
    assert.deepEqual(redisValueCodec.decodeHash(['a', '{"x":1}', 'b', 'invalid']), {a: {x: 1}, b: null});
    assert.deepEqual(redisValueCodec.decodeHash(null), {});
    assert.deepEqual(redisValueCodec.argsFromObject(Object.assign(Object.create({inherited: true}), {own: 'value'})), ['own', '"value"']);
    assert.equal(redisValueCodec.strictMax(2.1), '2');
  });
});
