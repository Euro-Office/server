// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect, jest, beforeEach, afterEach} = require('@jest/globals');
const co = require('../../FileConverter/node_modules/co');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {Readable} = require('stream');
const operationContext = require('../../Common/sources/operationContext');
const storage = require('../../Common/sources/storage/storage-base');
const converter = require('../../FileConverter/sources/converter');

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-from-storage-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, {recursive: true, force: true});
});

describe('downloadFileFromStorage', () => {
  test('downloads only the files inside the document folder, not earlier saves or other documents with the same prefix', async () => {
    // What S3 and Azure return for the prefix "doc": the document, two earlier saves and another document
    jest
      .spyOn(storage, 'listObjects')
      .mockResolvedValue(['doc/Editor.bin', 'doc/media/image1.png', 'doc_1/output.docx', 'doc_2/changes.zip', 'doc2/Editor.bin']);
    const createReadStream = jest
      .spyOn(storage, 'createReadStream')
      .mockImplementation(async (_ctx, file) => ({readStream: Readable.from([Buffer.from(file)])}));

    const count = await co(converter.downloadFileFromStorage(operationContext.global, 'doc', dir));

    expect(count).toBe(2);
    expect(createReadStream.mock.calls.map(call => call[1]).sort()).toEqual(['doc/Editor.bin', 'doc/media/image1.png']);
    expect(fs.readFileSync(path.join(dir, 'Editor.bin'), 'utf8')).toBe('doc/Editor.bin');
    expect(fs.readFileSync(path.join(dir, 'media', 'image1.png'), 'utf8')).toBe('doc/media/image1.png');
    expect(fs.readdirSync(dir).sort()).toEqual(['Editor.bin', 'media']);
  });

  test('reports a failed download only after the other downloads have ended', async () => {
    jest.spyOn(storage, 'listObjects').mockResolvedValue(['doc/slow.png', 'doc/missing.png']);
    let slowEnded = false;
    jest.spyOn(storage, 'createReadStream').mockImplementation(async (_ctx, file) => {
      if (file === 'doc/missing.png') {
        throw new Error('no such key');
      }
      const readStream = Readable.from(
        (async function* () {
          await new Promise(resolve => setTimeout(resolve, 100));
          yield 'data';
          slowEnded = true;
        })()
      );
      return {readStream};
    });

    await expect(co(converter.downloadFileFromStorage(operationContext.global, 'doc', dir))).rejects.toThrow('no such key');

    expect(slowEnded).toBe(true);
  });
});
