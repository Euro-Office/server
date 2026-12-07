// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect} = require('@jest/globals');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');

const ctx = operationContext.global;

describe('storage path confinement', () => {
  test.each(['../../etc/passwd', 'doc/../../other-tenant/file', '..\\..\\etc\\passwd', 'doc/..'])('rejects %s', async strPath => {
    await expect(storage.headObject(ctx, strPath)).rejects.toThrow("'..' segment");
  });

  test.each(['doc/output.pdf', 'doc..id/file', 'doc/file..bin'])('lets %s through to storage', async strPath => {
    // a missing object is fine here; only the path guard is under test
    const outcome = await storage.headObject(ctx, strPath).then(
      () => '',
      e => String(e.message)
    );
    expect(outcome).not.toMatch("'..' segment");
  });
});
