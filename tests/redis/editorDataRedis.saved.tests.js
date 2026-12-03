/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

'use strict';

require('./testSetup');

const assert = require('node:assert/strict');
const {afterEach, beforeEach, describe, test} = require('@jest/globals');

const {EditorData, SavedStateUnknownError} = require('../../DocService/sources/editorDataRedis');
const {documentMember} = require('../../DocService/sources/editorDataRedis/redisKeys');
const {context, wait} = require('./testHelpers');

describe('editorDataRedis saved-state claims', () => {
  let stores;

  beforeEach(() => {
    stores = [new EditorData(), new EditorData()];
  });

  afterEach(async () => {
    await Promise.all(stores.map(store => store.close()));
  });

  test('shares callback acceptance across Redis-backed instances until it is cleared', async () => {
    const ctx = context('saved-callback-accepted');
    const accepted = {url: 'https://callback.example.test/save', openFromForgotten: false};

    await stores[0].setSavedCallbackAccepted(ctx, 'document', 'operation-a', accepted);
    assert.deepEqual(await stores[1].getSavedCallbackAccepted(ctx, 'document', 'operation-a'), accepted);
    assert.equal(await stores[1].getSavedCallbackAccepted(ctx, 'document', 'operation-b'), undefined);
    await stores[1].clearSavedCallbackAccepted(ctx, 'document', 'operation-a');
    assert.equal(await stores[0].getSavedCallbackAccepted(ctx, 'document', 'operation-a'), undefined);
  });

  test('claims and acknowledges a saved value while preserving normal string results', async () => {
    const ctx = context('saved-claim-normal');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    assert.equal(await stores[0]._command(['GET', stores[0]._docKeys(ctx, docId).saved]), null);
    assert.equal(await stores[0].ackSaved(ctx, docId, operationId), true);
    const claimKey = stores[0]._docKeys(ctx, docId).savedClaim;
    assert.equal(await stores[0]._command(['HGET', claimKey, 'state']), 'resolved');
    assert.equal(await stores[0]._command(['HGET', claimKey, 'value']), null);
    assert.ok((await stores[0]._command(['PTTL', claimKey])) > 0);
    assert.equal(await stores[0].ackSaved(ctx, docId, operationId), true);
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), null);
  });

  test('acknowledges concurrent duplicate acknowledgements atomically', async () => {
    const ctx = context('saved-claim-ack-concurrent');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');

    const [firstResult, secondResult] = await Promise.all([stores[0].ackSaved(ctx, docId, operationId), stores[1].ackSaved(ctx, docId, operationId)]);

    assert.equal(firstResult, true);
    assert.equal(secondResult, true);
  });

  test('does not let a stale acknowledgement affect a newer claim', async () => {
    const ctx = context('saved-claim-ack-stale');
    const docId = 'document';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-a'), '1');
    await stores[0].ackSaved(ctx, docId, 'operation-a');

    await stores[1].setSaved(ctx, docId, '0');
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), '0');
    await assert.rejects(stores[0].ackSaved(ctx, docId, 'operation-a'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), '0');
    await stores[1].ackSaved(ctx, docId, 'operation-b');
  });

  test('returns null only when the saved key and claim are both absent', async () => {
    const ctx = context('saved-claim-absent');

    assert.equal(await stores[0].getdelSaved(ctx, 'document', 'operation-a'), null);
  });

  test('allows only one concurrent consumer and fails closed for the other consumer', async () => {
    const ctx = context('saved-claim-concurrent');
    const docId = 'document';

    await stores[0].setSaved(ctx, docId, '1');
    const results = await Promise.allSettled([stores[0].getdelSaved(ctx, docId, 'operation-a'), stores[1].getdelSaved(ctx, docId, 'operation-b')]);

    assert.equal(results.filter(result => result.status === 'fulfilled' && result.value === '1').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.ok(rejected);
    assert.equal(rejected.reason instanceof SavedStateUnknownError, true);
    assert.equal(rejected.reason.code, 'EDITOR_DATA_SAVED_UNKNOWN');
  });

  test('propagates a Redis failure without consuming or treating the value as absent', async () => {
    const ctx = context('saved-claim-failure');
    const docId = 'document';
    const keys = stores[0]._docKeys(ctx, docId);

    await stores[0].setSaved(ctx, docId, '1');
    stores[0]._eval = async () => {
      throw new Error('Redis unavailable');
    };

    await assert.rejects(stores[0].getdelSaved(ctx, docId, 'operation-a'), /Redis unavailable/);
    assert.equal(await stores[1]._command(['GET', keys.saved]), '1');
    assert.equal(await stores[1]._command(['EXISTS', keys.savedClaim]), 0);
  });

  test('recovers a committed claim with the same operation id', async () => {
    const ctx = context('saved-claim-recovery');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].setSaved(ctx, docId, '1');
    const first = await stores[0].getdelSaved(ctx, docId, operationId);
    assert.equal(first, '1');
    assert.equal(await stores[1].getdelSaved(ctx, docId, operationId), '1');
    await assert.rejects(stores[1].getdelSaved(ctx, docId, 'operation-b'), error => {
      assert.equal(error.code, 'EDITOR_DATA_SAVED_UNKNOWN');
      return true;
    });
    await stores[1].ackSaved(ctx, docId, operationId);
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-b'), null);
  });

  test('expires an abandoned claim and allows a later saved state to recover', async () => {
    const ctx = context('saved-claim-ttl', {
      'services.CoAuthoring.expire.saved': 1,
      'services.CoAuthoring.expire.savedClaim': 1
    });
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    const claimKey = stores[0]._docKeys(ctx, docId).savedClaim;
    assert.ok((await stores[0]._command(['PTTL', claimKey])) > 0);
    await wait(1200);

    assert.equal(await stores[1]._command(['EXISTS', claimKey]), 0);
    await assert.rejects(stores[1].ackSaved(ctx, docId, operationId), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    await stores[1].setSaved(ctx, docId, '0');
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), '0');
    await stores[1].ackSaved(ctx, docId, 'operation-b');
  });

  test('uses a separate longer lease for saved-state claims', async () => {
    const ctx = context('saved-claim-separate-ttl', {
      'services.CoAuthoring.expire.saved': 1,
      'services.CoAuthoring.expire.savedClaim': 10
    });
    const docId = 'document';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-a'), '1');
    const keys = stores[0]._docKeys(ctx, docId);

    assert.equal(await stores[0]._command(['TTL', keys.saved]), -2);
    assert.ok((await stores[0]._command(['TTL', keys.savedClaim])) >= 9);
    await stores[0].ackSaved(ctx, docId, 'operation-a');
  });

  test('migrates a legacy claim without a TTL', async () => {
    const ctx = context('saved-claim-legacy', {'services.CoAuthoring.expire.savedClaim': 10});
    const docId = 'document';
    const operationId = 'operation-a';
    const keys = stores[0]._docKeys(ctx, docId);

    await stores[0]._command(['HSET', keys.savedClaim, 'id', operationId, 'value', '1']);
    assert.equal(await stores[0]._command(['TTL', keys.savedClaim]), -1);
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    assert.ok((await stores[0]._command(['TTL', keys.savedClaim])) >= 9);
    await stores[0].ackSaved(ctx, docId, operationId);
  });

  test('does not let stale cleanup delete a newer saved-state claim', async () => {
    const ctx = context('saved-claim-stale-cleanup', {
      'services.CoAuthoring.expire.saved': 1,
      'services.CoAuthoring.expire.savedClaim': 1
    });
    const docId = 'document';
    const indexKeys = stores[0]._indexKeys(ctx, docId);
    const member = documentMember(ctx, docId);

    try {
      await stores[0].addPresence(ctx, docId, 'user-a', JSON.stringify({id: 'user-a'}));
      await stores[0].setSaved(ctx, docId, '1');
      assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-a'), '1');
      await stores[0].removePresence(ctx, docId, 'user-a');
      await stores[0].addForceSaveTimerNX(ctx, docId, 12345);
      await wait(1200);

      await stores[1].setSaved(ctx, docId, '0');
      assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), '0');

      assert.equal(await stores[0]._command(['ZSCORE', indexKeys.documents, member]), null);

      await stores[0].cleanDocumentOnExit(ctx, docId, 'operation-a');

      assert.equal(await stores[0]._command(['ZSCORE', indexKeys.documents, member]), null);
      assert.equal(await stores[0]._command(['ZSCORE', indexKeys.forceSaveTimer, member]), '12345');
      assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), '0');
      await stores[1].ackSaved(ctx, docId, 'operation-b');
    } finally {
      await stores[0]._command(['ZREM', indexKeys.forceSaveTimer, member]);
    }
  });

  test('keeps an outstanding claim while another replica still has presence', async () => {
    const ctx = context('saved-claim-live-cleanup');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].addPresence(ctx, docId, 'user-a', JSON.stringify({id: 'user-a'}));
    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    await stores[1].cleanDocumentOnExit(ctx, docId);

    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    await stores[0].ackSaved(ctx, docId, operationId);
  });

  test('recovers an abandoned claim during terminal cleanup', async () => {
    const ctx = context('saved-claim-abandoned-cleanup');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].addPresence(ctx, docId, 'user-a', JSON.stringify({id: 'user-a'}));
    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    await stores[0].removePresence(ctx, docId, 'user-a');
    await stores[1].cleanDocumentOnExit(ctx, docId);

    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-b'), null);
    await stores[0].setSaved(ctx, docId, '0');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-b'), '0');
    await stores[0].ackSaved(ctx, docId, 'operation-b');
  });

  test('preserves the owner claim during terminal cleanup until it is acknowledged', async () => {
    const ctx = context('saved-claim-owner-cleanup');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].addPresence(ctx, docId, 'user-a', JSON.stringify({id: 'user-a'}));
    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    await stores[0].removePresence(ctx, docId, 'user-a');
    await stores[1].cleanDocumentOnExit(ctx, docId, operationId);

    assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
    await stores[0].ackSaved(ctx, docId, operationId);
  });

  test('preserves an active claim during overlapping viewer cleanup', async () => {
    const ctx = context('saved-claim-viewer-cleanup');
    const docId = 'document';
    const operationId = 'operation-a';

    await stores[0].addPresence(ctx, docId, 'user-a', JSON.stringify({id: 'user-a'}));
    await stores[0].setSaved(ctx, docId, '1');
    await stores[0].removePresence(ctx, docId, 'user-a');

    let resumeCallback;
    let signalClaimed;
    const callbackCanResume = new Promise(resolve => {
      resumeCallback = resolve;
    });
    const callbackClaimed = new Promise(resolve => {
      signalClaimed = resolve;
    });
    const callback = (async () => {
      assert.equal(await stores[0].getdelSaved(ctx, docId, operationId), '1');
      signalClaimed();
      await callbackCanResume;
      assert.equal(await stores[0].ackSaved(ctx, docId, operationId), true);
    })();

    await callbackClaimed;
    assert.equal(await stores[1].cleanDocumentOnExit(ctx, docId, undefined, {preserveSavedClaim: true}), true);

    assert.equal(await stores[1]._command(['HGET', stores[1]._docKeys(ctx, docId).savedClaim, 'id']), operationId);
    await assert.rejects(stores[1].getdelSaved(ctx, docId, 'operation-b'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');

    resumeCallback();
    await callback;
    await stores[0].cleanDocumentOnExit(ctx, docId);
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-b'), null);
  });

  test('preserves a newer saved value while an older claim is outstanding', async () => {
    const ctx = context('saved-claim-overwrite');
    const docId = 'document';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-a'), '1');
    await stores[1].setSaved(ctx, docId, '0');

    await assert.rejects(stores[0].getdelSaved(ctx, docId, 'operation-b'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-a'), '1');
    await stores[1].ackSaved(ctx, docId, 'operation-a');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-b'), '0');
    await stores[0].ackSaved(ctx, docId, 'operation-b');
  });

  test('does not allow the wrong operation to acknowledge a claim', async () => {
    const ctx = context('saved-claim-ack-owner');
    const docId = 'document';

    await stores[0].setSaved(ctx, docId, '1');
    assert.equal(await stores[0].getdelSaved(ctx, docId, 'operation-a'), '1');
    await assert.rejects(stores[1].ackSaved(ctx, docId, 'operation-b'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    assert.equal(await stores[1].getdelSaved(ctx, docId, 'operation-a'), '1');
    await stores[1].ackSaved(ctx, docId, 'operation-a');
  });

  test('rejects an unknown or malformed acknowledgement without changing a claim', async () => {
    const ctx = context('saved-claim-ack-invalid');
    const docId = 'document';

    await assert.rejects(stores[0].ackSaved(ctx, docId, 'unknown-operation'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');

    const malformedDocId = 'malformed-document';
    const malformedKey = stores[0]._docKeys(ctx, malformedDocId).savedClaim;
    await stores[0]._command(['HSET', malformedKey, 'id', 'operation-a', 'state', 'pending']);
    await stores[0]._command(['EXPIRE', malformedKey, '10']);
    await assert.rejects(stores[0].ackSaved(ctx, malformedDocId, 'operation-a'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    assert.equal(await stores[0]._command(['EXISTS', malformedKey]), 1);

    await stores[0]._command(['HSET', malformedKey, 'id', 'operation-a', 'state', 'resolved', 'value', '1']);
    await assert.rejects(stores[0].ackSaved(ctx, malformedDocId, 'operation-a'), error => error.code === 'EDITOR_DATA_SAVED_UNKNOWN');
    assert.equal(await stores[0]._command(['HGET', malformedKey, 'state']), 'resolved');
    assert.equal(await stores[0]._command(['HGET', malformedKey, 'value']), '1');
  });
});

describe('editorDataRedis final-viewer cleanup preserves in-flight save state', () => {
  let store;

  beforeEach(() => {
    store = new EditorData();
  });

  afterEach(async () => {
    await store.close();
  });

  test('keeps an unclaimed corrupted saved status (no silent data loss)', async () => {
    // A final save for the last editor can still be in flight when the last
    // viewer leaves (viewers do not block the save). The save has not claimed
    // the saved status yet, so final-viewer cleanup must preserve it; otherwise
    // getdelSaved returns null, consumeSavedState reports the corrupted save as
    // a success and the save deletes its changes.
    const ctx = context('final-viewer-keeps-saved');
    await store.setSaved(ctx, 'document', '2');
    assert.equal(await store.cleanDocumentOnExit(ctx, 'document', undefined, {preserveSavedClaim: true}), true);
    assert.equal(await store.getdelSaved(ctx, 'document', 'save-key'), '2');
  });

  test('keeps an in-flight force-save entry', async () => {
    const ctx = context('final-viewer-keeps-forcesave');
    await store.setForceSave(ctx, 'document', 1, 2, 'https://callback.example.test/save', undefined, undefined);
    assert.equal(await store.cleanDocumentOnExit(ctx, 'document', undefined, {preserveSavedClaim: true}), true);
    const forceSave = await store.getForceSave(ctx, 'document');
    assert.equal(forceSave.time, 1);
    assert.equal(forceSave.index, 2);
    assert.equal(forceSave.started, false);
    assert.equal(forceSave.ended, false);
  });

  test('keeps an active claim, a newer saved status and the force-save entry', async () => {
    const ctx = context('final-viewer-keeps-claim');
    const keys = store._docKeys(ctx, 'document');
    await store.setSaved(ctx, 'document', '2');
    assert.equal(await store.getdelSaved(ctx, 'document', 'save-key'), '2');
    await store.setSaved(ctx, 'document', '3');
    await store.setForceSave(ctx, 'document', 1, 2, 'https://callback.example.test/save', undefined, undefined);

    assert.equal(await store.cleanDocumentOnExit(ctx, 'document', undefined, {preserveSavedClaim: true}), true);

    assert.equal(await store._command(['HGET', keys.savedClaim, 'id']), 'save-key');
    assert.equal(await store._command(['GET', keys.saved]), '3');
    assert.equal((await store.getForceSave(ctx, 'document')).index, 2);
  });

  test('claim-less cleanup without preserveSavedClaim still wipes the saved status and force-save', async () => {
    const ctx = context('final-viewer-wipes-claim-less');
    await store.setSaved(ctx, 'document', '2');
    await store.setForceSave(ctx, 'document', 1, 2, 'https://callback.example.test/save', undefined, undefined);
    assert.equal(await store.cleanDocumentOnExit(ctx, 'document'), true);
    assert.equal(await store.getdelSaved(ctx, 'document', 'save-key'), null);
    assert.equal(await store.getForceSave(ctx, 'document'), null);
  });

  test('the claim owner cleanup wipes the saved status and force-save but keeps its claim', async () => {
    const ctx = context('final-viewer-wipes-owner');
    const keys = store._docKeys(ctx, 'document');
    await store.setSaved(ctx, 'document', '2');
    assert.equal(await store.getdelSaved(ctx, 'document', 'save-key'), '2');
    await store.setSaved(ctx, 'document', '3');
    await store.setForceSave(ctx, 'document', 1, 2, 'https://callback.example.test/save', undefined, undefined);

    assert.equal(await store.cleanDocumentOnExit(ctx, 'document', 'save-key'), true);

    assert.equal(await store._command(['GET', keys.saved]), null);
    assert.equal(await store.getForceSave(ctx, 'document'), null);
    // Kept until the owner acknowledges it.
    assert.equal(await store._command(['HGET', keys.savedClaim, 'id']), 'save-key');
  });
});
