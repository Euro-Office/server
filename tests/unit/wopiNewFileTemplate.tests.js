/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * This program is a free software product. You can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License (AGPL)
 * version 3 as published by the Free Software Foundation, together with the
 * additional terms provided in the LICENSE file.
 *
 * This program is distributed WITHOUT ANY WARRANTY; without even the implied
 * warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. For
 * details, see the GNU AGPL at: https://www.gnu.org/licenses/agpl-3.0.html
 *
 * You can contact Ascensio System SIA by email at info@onlyoffice.com
 * or by postal mail at 20A-6 Ernesta Birznieka-Upisha Street, Riga,
 * LV-1050, Latvia, European Union.
 *
 * The interactive user interfaces in modified versions of the Program
 * are required to display Appropriate Legal Notices in accordance with
 * Section 5 of the GNU AGPL version 3.
 *
 * No trademark rights are granted under this License.
 *
 * All non-code elements of the Product, including illustrations,
 * icon sets, and technical writing content, are licensed under the
 * Creative Commons Attribution-ShareAlike 4.0 International License:
 * https://creativecommons.org/licenses/by-sa/4.0/legalcode
 *
 * This license applies only to such non-code elements and does not
 * modify or replace the licensing terms applicable to the Program's
 * source code, which remains licensed under the GNU Affero General
 * Public License v3.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */
'use strict';

const {describe, test, expect, beforeAll, afterAll} = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wopiClient = require('../../DocService/sources/wopiClient');
const operationContext = require('../../Common/sources/operationContext');

// a file type comes from the WOPI host and was interpolated straight into a path, so it could name one outside the folder
describe('WOPI new-file template path', () => {
  const SECRET = 'S3CR3T-INBOX-JWT-KEY';
  let root;
  let templateRoot;

  // a layout that mirrors a deployment: the templates folder sits below a root that also holds the server config
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-wopi-tpl-'));
    templateRoot = path.join(root, 'document-templates', 'new');
    fs.mkdirSync(path.join(templateRoot, 'en-US'), {recursive: true});
    for (const ext of ['docx', 'pdf', 'pptx', 'xlsx', 'odt']) {
      fs.writeFileSync(path.join(templateRoot, 'en-US', `new.${ext}`), 'LEGIT-TEMPLATE');
    }
    fs.writeFileSync(path.join(root, 'local.json'), JSON.stringify({secret: {inbox: {string: SECRET}}}));
  });
  afterAll(() => fs.rmSync(root, {recursive: true, force: true}));

  function templateMeta(fileType) {
    const ctx = new operationContext.Context();
    ctx.config = {services: {CoAuthoring: {server: {newFileTemplate: templateRoot}}}};
    return wopiClient._getNewFileTemplateMetaForTesting(ctx, 'en', 'en', fileType);
  }

  test('resolves a shipped extension to a file inside the templates folder', async () => {
    const res = await templateMeta('docx');
    expect(res.templateFileType).toBe('docx');
    expect(res.size).toBe('LEGIT-TEMPLATE'.length);
    expect(path.resolve(res.filePath).startsWith(path.resolve(templateRoot) + path.sep)).toBe(true);
    expect(fs.readFileSync(res.filePath, 'utf8')).toBe('LEGIT-TEMPLATE');
  });

  test('keeps mapping the create-new aliases', async () => {
    await expect(templateMeta('dotx')).resolves.toEqual(expect.objectContaining({templateFileType: 'docx'}));
  });

  test.each([
    ['the reported proof of concept', 'Zx/../../../../local.json'],
    ['backslash separators', String.raw`Zx\..\..\..\..\local.json`],
    ['mixed separators', String.raw`Zx/..\../..\../local.json`],
    ['a bare parent segment', '../local.json'],
    ['an absolute posix path', '/etc/passwd'],
    ['an absolute windows path', String.raw`C:\Windows\win.ini`],
    ['a unc share', String.raw`\\attacker\share\x`],
    // lexical containment alone accepts the rest, because they stay under the templates folder
    ['an alternate data stream', 'docx:secret'],
    ['the $DATA stream', 'docx::$DATA'],
    ['a trailing dot', 'docx.'],
    ['a trailing space', 'docx '],
    ['an inner separator that stays inside', 'docx/../../en-US/new.docx'],
    ['an empty type', ''],
    ['a type with no template', 'notaformat'],
    ['an inherited object member', 'constructor'],
    ['the prototype accessor', '__proto__']
  ])('refuses %s', async (_label, fileType) => {
    await expect(templateMeta(fileType)).rejects.toThrow();
  });

  // odt ships no template in the product, so accepting it proves the list is read from the configured folder
  test.each([['docx'], ['pdf'], ['pptx'], ['xlsx'], ['odt']])('accepts the template %s present in the folder', async fileType => {
    await expect(templateMeta(fileType)).resolves.toEqual(expect.objectContaining({templateFileType: fileType}));
  });

  // discovery advertises editnew only for extensions that have a template, and the guard applies the same test
  test('refuses a real document format that has no template in the folder', async () => {
    await expect(templateMeta('rtf')).rejects.toThrow();
  });

  test('never reads a file outside the templates folder', async () => {
    let leaked;
    try {
      const res = await templateMeta('Zx/../../../../local.json');
      leaked = fs.readFileSync(res.filePath, 'utf8');
    } catch {
      leaked = undefined;
    }
    expect(leaked).toBeUndefined();
    // the file the proof of concept targets is present, so the refusal is why it was not read
    expect(fs.readFileSync(path.join(root, 'local.json'), 'utf8')).toContain(SECRET);
  });
});
