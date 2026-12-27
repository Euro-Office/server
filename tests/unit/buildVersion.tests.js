// SPDX-FileCopyrightText: Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, jest, afterEach} = require('@jest/globals');
const fs = require('fs');

const definesPath = require.resolve('../../Common/sources/commondefines');
const original = process.env.PRODUCT_VERSION;

afterEach(() => {
  if (original === undefined) {
    delete process.env.PRODUCT_VERSION;
  } else {
    process.env.PRODUCT_VERSION = original;
  }
});

describe('buildVersion', () => {
  test('comes from PRODUCT_VERSION when running from source', () => {
    process.env.PRODUCT_VERSION = '9.8.7';
    jest.isolateModules(() => {
      expect(require(definesPath).buildVersion).toBe('9.8.7');
    });
  });

  test('is one line that release builds can replace', () => {
    // Same pattern as the sed call in the Makefile and in the image build
    const lines = fs.readFileSync(definesPath, 'utf8').match(/^const buildVersion = .*;$/gm);
    expect(lines).toHaveLength(1);
  });
});
