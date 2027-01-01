/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {afterAll, beforeAll, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const express = require('../../AdminPanel/server/node_modules/express');
const jwt = require('../../AdminPanel/server/node_modules/jsonwebtoken');

// What is in runtime.json, where the admin panel keeps its settings. Saving merges like the real one.
let mockRuntime = null;
let mockSaveError = null;
jest.mock('../../Common/sources/runtimeConfigManager', () => ({
  getConfig: async () => mockRuntime,
  saveConfig: async (ctx, change) => {
    if (mockSaveError) throw mockSaveError;
    mockRuntime = jest.requireActual('../../Common/sources/utils').deepMergeObjects(mockRuntime ?? {}, change);
    return mockRuntime;
  }
}));

const {getList, validate} = require('../../AdminPanel/server/sources/routes/fonts/replacements');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'font-replacements-'));
const FONTS = path.join(root, 'Data', 'custom-fonts');
const EDITORS = path.join(root, 'documentserver', 'sdkjs', 'common', 'AllFonts.js');
const CONVERTER = path.join(root, 'documentserver', 'server', 'FileConverter', 'bin', 'AllFonts.js');

const item = (font, replacement) => ({font, replacement});
const setList = (...list) => (mockRuntime = {fonts: {replacements: list}});

// Same layout as the files written by allfontsgen. report: [font, replacement, what became of it, installed font]
function writeAllFonts(families, report = [], files = [EDITORS, CONVERTER]) {
  const array = (key, items) => `window["${key}"] = [\n${items.map(row => JSON.stringify(row)).join(',\n')}\n];\n`;
  const infos = families.map(name => [name, 0, 0, -1, -1, -1, -1, -1, -1]);
  const replacements = report.length ? `\n${array('__fonts_replacements', report)}` : '';
  const text = `\uFEFFwindow["__all_fonts_js_version__"] = 2;\n\n${array('__fonts_files', ['000'])}\n${array('__fonts_infos', infos)}\n${array('__fonts_ranges', [0])}\n${replacements}`;
  files.forEach(file => fs.writeFileSync(file, text));
}

describe('font replacement list', () => {
  test('is read from the settings like allfontsgen gets it', () => {
    const settings = replacements => ({fonts: {replacements}});
    const written = [
      item('  Garamond\u00A0', ' EB Garamond '),
      null,
      'Tahoma = Arial',
      item('Tahoma'),
      item('', 'Arial'),
      item('No replacement', ' '),
      item('Control\x01', 'Arial'),
      item('Half\ud83d', 'Arial'),
      item('#Comment', 'Arial'),
      item('A=B', 'Arial'),
      item('Consolas', 'Courier New'),
      item('Ærø', 'A = B'),
      item('consolas', 'Liberation Mono')
    ];
    written.unshift(item('Whole\ud83d\ude00', 'Arial'));
    const list = [item('Whole😀', 'Arial'), item('Garamond', 'EB Garamond'), item('Ærø', 'A = B'), item('consolas', 'Liberation Mono')];
    expect(getList(settings(written))).toEqual(list);
    for (const nothing of [null, undefined, {}, {fonts: {}}, settings({}), settings('Garamond = Arial')]) {
      expect(getList(nothing)).toEqual([]);
    }

    // runtime.json comes before the configuration files, also with an empty list
    const base = [item('Aptos', 'Carlito')];
    expect(getList(settings(written), base)).toEqual(list);
    expect(getList(settings([]), base)).toEqual([]);
    expect(getList({services: {}}, base)).toEqual(base);
    expect(getList(null, base)).toEqual(base);
  });

  // The same names are in the tests of core (DesktopEditor/fontengine/test/test.cpp): both must agree
  // on what the same font is.
  test('compares names like core', () => {
    const isSame = (name1, name2) => getList({fonts: {replacements: [item(name1, 'A'), item(name2, 'B')]}}).length === 1;
    expect(isSame('Garamond', 'GARAMOND')).toBe(true);
    expect(isSame('Times New Roman', 'TimesNewRoman')).toBe(true);
    expect(isSame('Century Gothic', 'Century-Gothic')).toBe(true);
    expect(isSame('Arial Narrow', 'Arial,Narrow')).toBe(true);
    expect(isSame('Arial', 'Arial-')).toBe(true);
    expect(isSame('Arial,', 'Arial')).toBe(true);
    expect(isSame('Arial', 'Arial Narrow')).toBe(false);
    expect(isSame('Arial Narrow', 'Arial_Narrow')).toBe(false);
    // the case of Latin letters outside A-Z, but not their accents or other scripts
    expect(isSame('ÆRØ', 'ærø')).toBe(true);
    expect(isSame('ŁÓDŹ', 'łódź')).toBe(true);
    expect(isSame('École', 'Ecole')).toBe(false);
    expect(isSame('Ж', 'ж')).toBe(false);
  });

  test('refuses what a line for allfontsgen cannot hold', () => {
    expect(validate([item(' Garamond ', 'A = #B')])).toEqual({list: [item('Garamond', 'A = #B')]});
    expect(validate([])).toEqual({list: []});
    for (const input of [
      undefined,
      {},
      [null],
      [item('Garamond')],
      [item('Garamond', 1)],
      [item(' ', 'Arial')],
      [item('Garamond', '')],
      [item('-', 'Arial')],
      [item('Garamond', 'Arial\nTahoma = Arial')],
      [item('Gara\0mond', 'Arial')],
      [item('Garamond', 'Arial\ude00')],
      [item('Garamond\ud83d', '\ude00Arial')],
      [item('#Garamond', 'Arial')],
      [item('Gara=mond', 'Arial')],
      [item('EB Garamond', 'eb-garamond')],
      [item('Garamond', 'Arial'), item('GARAMOND', 'Gelasio')]
    ]) {
      expect(validate(input)).toEqual({error: expect.any(String)});
    }
  });
});

describe('font replacement routes', () => {
  let server;
  let token;

  beforeAll(async () => {
    [EDITORS, CONVERTER].forEach(file => fs.mkdirSync(path.dirname(file), {recursive: true}));
    fs.mkdirSync(path.dirname(FONTS));
    process.env.EO_ROOT = path.join(root, 'documentserver');
    const app = express();
    app.use('/fonts', require('../../AdminPanel/server/sources/routes/fonts/router'));
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    token = jwt.sign({sub: 'font-api'}, config.get('services.CoAuthoring.secret.browser.string'), {expiresIn: 60});
  });

  afterAll(async () => {
    delete process.env.EO_ROOT;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, {recursive: true});
  });

  beforeEach(() => {
    [FONTS, EDITORS, CONVERTER].forEach(file => fs.rmSync(file, {force: true, recursive: true}));
    mockRuntime = null;
    mockSaveError = null;
  });

  async function call(method, route, body, headers = {authorization: `Bearer ${token}`}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/fonts/${route}`, {
      method,
      headers: {'content-type': 'application/json', connection: 'close', ...headers},
      body: body && JSON.stringify(body)
    });
    return {status: res.status, body: await res.json()};
  }

  async function state() {
    const {needsRegeneration, replacements} = (await call('GET', 'replacements')).body;
    return [needsRegeneration, ...replacements.map(row => row.status)];
  }

  test('need a login, and changes the same origin', async () => {
    const {body} = await call('GET', 'replacements');
    const change = {revision: body.revision, replacements: [item('Garamond', 'EB Garamond')]};
    expect((await call('GET', 'families', undefined, {})).status).toBe(401);
    expect((await call('GET', 'replacements', undefined, {})).status).toBe(401);
    expect((await call('PUT', 'replacements', change, {})).status).toBe(401);
    const foreign = {authorization: `Bearer ${token}`, origin: 'https://example.org'};
    expect((await call('PUT', 'replacements', change, foreign)).status).toBe(403);
    expect(mockRuntime).toBe(null);
  });

  test('list the installed families', async () => {
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: []}});
    writeAllFonts(['Carlito', 'A"];\\B']);
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: ['Carlito', 'A"];\\B']}});
  });

  test('show for each item what allfontsgen did with it', async () => {
    setList(
      item('Garamond', 'eb garamond'),
      item('Consolas', 'Liberation Mono'),
      item('Aptos', 'Intos CF'),
      item('Carlito', 'Liberation Mono'),
      item('Wingdings', 'Liberation Mono')
    );
    expect(await state()).toEqual([true, 'pending', 'pending', 'pending', 'pending', 'not-supported']);

    writeAllFonts(
      ['Carlito', 'EB Garamond', 'Liberation Mono'],
      [
        ['Garamond', 'EB Garamond', 'used', 'EB Garamond'],
        ['Aptos', 'Intos CF', 'missing', ''],
        ['Carlito', 'Liberation Mono', 'installed', 'Carlito'],
        ['Wingdings', 'Liberation Mono', 'not-supported', '']
      ]
    );
    expect(await state()).toEqual([true, 'active', 'pending', 'replacement-missing', 'font-installed', 'not-supported']);
  });

  // allfontsgen also knows a font by the names in other languages that the font file has
  test('take the word of allfontsgen for fonts under another name', async () => {
    setList(item('Aptos', '나눔고딕'), item('나눔명조', 'Liberation Sans'));
    writeAllFonts(
      ['Liberation Sans', 'NanumGothic', 'NanumMyeongjo'],
      [
        ['Aptos', '나눔고딕', 'used', 'NanumGothic'],
        ['나눔명조', 'Liberation Sans', 'installed', 'NanumMyeongjo']
      ]
    );
    expect(await state()).toEqual([false, 'active', 'font-installed']);
  });

  test('do not call a font missing that was uploaded after the last regeneration', async () => {
    const setTime = (file, seconds) => fs.utimesSync(file, seconds, seconds);
    setList(item('Garamond', 'EB Garamond'), item('Consolas', 'Cousine'));
    fs.mkdirSync(FONTS);
    writeAllFonts(
      ['Cousine'],
      [
        ['Garamond', 'EB Garamond', 'missing', ''],
        ['Consolas', 'Cousine', 'used', 'Cousine']
      ]
    );
    setTime(FONTS, 1000);
    setTime(EDITORS, 2000);
    expect(await state()).toEqual([false, 'replacement-missing', 'active']);
    setTime(FONTS, 3000);
    expect(await state()).toEqual([true, 'pending', 'active']);
    // a regeneration that did not find the font
    setTime(EDITORS, 4000);
    expect(await state()).toEqual([false, 'replacement-missing', 'active']);
  });

  test('tell when a regeneration is needed', async () => {
    const needed = async (...list) => {
      setList(...list);
      return (await call('GET', 'replacements')).body.needsRegeneration;
    };
    writeAllFonts(
      ['EB Garamond', 'Gelasio'],
      [
        ['Garamond', 'EB Garamond', 'used', 'EB Garamond'],
        ['Aptos', 'Intos CF', 'missing', '']
      ]
    );
    expect(await needed(item('Garamond', 'EB Garamond'), item('Aptos', 'Intos CF'))).toBe(false);
    // written differently, but the same fonts
    expect(await needed(item('garamond', 'EB-Garamond'), item('Aptos', 'Intos CF'))).toBe(false);
    // an item that had no effect can go without a regeneration
    expect(await needed(item('Garamond', 'EB Garamond'))).toBe(false);
    expect(await needed(item('Garamond', 'EB Garamond'), item('Georgia', 'Gelasio'))).toBe(true);
    expect(await needed(item('Garamond', 'Intos CF'))).toBe(true);
    expect(await needed()).toBe(true);
  });

  test('only show an item as active when the editors and the converter have it', async () => {
    const families = ['Cousine', 'Liberation Mono'];
    setList(item('Consolas', 'Cousine'));
    writeAllFonts(families, [['Consolas', 'Cousine', 'used', 'Cousine']], [EDITORS]);
    expect(await state()).toEqual([true, 'pending']);
    writeAllFonts(families, [['Consolas', 'Liberation Mono', 'used', 'Liberation Mono']], [CONVERTER]);
    expect(await state()).toEqual([true, 'pending']);
    writeAllFonts(families, [['Consolas', 'Cousine', 'used', 'Cousine']], [CONVERTER]);
    expect(await state()).toEqual([false, 'active']);

    // the same line, but a name in another language belongs to another installed font by now
    writeAllFonts(families, [['Consolas', 'Cousine', 'used', 'Liberation Mono']], [CONVERTER]);
    expect(await state()).toEqual([true, 'pending']);

    // removed from the list, but the converter still has it
    setList();
    writeAllFonts(families, [], [EDITORS]);
    expect(await state()).toEqual([true]);
  });

  test('only call a font installed when the editors and the converter have it', async () => {
    // the list was saved before a regeneration that failed after the font list of the editors
    setList(item('Consolas', 'Cousine'), item('Aptos', 'Carlito'));
    writeAllFonts(['Cousine']);
    writeAllFonts(
      ['Carlito', 'Consolas', 'Cousine'],
      [
        ['Consolas', 'Cousine', 'installed', 'Consolas'],
        ['Aptos', 'Carlito', 'used', 'Carlito']
      ],
      [EDITORS]
    );
    expect(await state()).toEqual([true, 'pending', 'pending']);
    writeAllFonts(
      ['Carlito', 'Consolas', 'Cousine'],
      [
        ['Consolas', 'Cousine', 'installed', 'Consolas'],
        ['Aptos', 'Carlito', 'used', 'Carlito']
      ]
    );
    expect(await state()).toEqual([false, 'font-installed', 'active']);

    // the converter still uses the replacement for a font that only the editors have by now
    writeAllFonts(
      ['Carlito', 'Cousine'],
      [
        ['Consolas', 'Cousine', 'used', 'Cousine'],
        ['Aptos', 'Carlito', 'used', 'Carlito']
      ],
      [CONVERTER]
    );
    expect(await state()).toEqual([true, 'pending', 'active']);
  });

  test('do not take an incomplete AllFonts.js for one without fonts', async () => {
    setList(item('Consolas', 'Cousine'));
    writeAllFonts(['Cousine'], [['Consolas', 'Cousine', 'used', 'Cousine']]);
    fs.writeFileSync(EDITORS, fs.readFileSync(EDITORS, 'utf8').slice(0, 120));
    const {body} = await call('GET', 'replacements');
    expect(body.replacements).toEqual([{font: 'Consolas', replacement: 'Cousine', status: 'pending'}]);
    expect(body.needsRegeneration).toBe(true);
  });

  test('tell when the settings cannot be written', async () => {
    setList(item('Consolas', 'Cousine'));
    const {revision} = (await call('GET', 'replacements')).body;
    // it belongs to someone else, is on a read-only mount, or is not valid JSON
    for (const code of ['EACCES', 'EROFS', 'INVALID_CONFIG']) {
      mockSaveError = Object.assign(new Error('cannot write'), {code});
      const {status, body} = await call('PUT', 'replacements', {revision, replacements: []});
      expect(status).toBe(500);
      expect(body).toEqual({error: expect.stringContaining('runtime.json'), code: 'not-writable'});
    }
    mockSaveError = new Error('runtimeConfig.filePath is not specified');
    expect(await call('PUT', 'replacements', {revision, replacements: []})).toEqual({status: 500, body: {error: 'Failed to save font replacements'}});
    expect(mockRuntime).toEqual({fonts: {replacements: [item('Consolas', 'Cousine')]}});

    // a failed change does not stand in the way of the next one
    mockSaveError = null;
    expect((await call('PUT', 'replacements', {revision, replacements: []})).status).toBe(200);
  });

  test('answer that the list is saved when its status cannot be read', async () => {
    writeAllFonts(['Cousine']);
    const {revision} = (await call('GET', 'replacements')).body;
    const replacements = [item('Consolas', 'Cousine')];
    const readFileSync = fs.readFileSync;
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (file === CONVERTER) throw Object.assign(new Error('permission denied'), {code: 'EACCES'});
      return readFileSync(file, ...args);
    });
    let saved;
    try {
      saved = await call('PUT', 'replacements', {revision, replacements});
      expect((await call('GET', 'replacements')).status).toBe(500);
    } finally {
      read.mockRestore();
    }
    expect(saved.status).toBe(200);
    expect(saved.body.replacements).toEqual([{font: 'Consolas', replacement: 'Cousine', status: 'pending'}]);
    expect(saved.body.needsRegeneration).toBe(true);
    expect(mockRuntime.fonts.replacements).toEqual(replacements);
    // the next change is based on the revision that was answered
    expect(saved.body.revision).toBe((await call('GET', 'replacements')).body.revision);
  });

  test('save the list with the other settings and refuse an outdated revision', async () => {
    mockRuntime = {adminPanel: {passwordHash: 'hash'}, fonts: {other: true}};
    const first = (await call('GET', 'replacements')).body;
    expect(first).toEqual({revision: expect.any(String), needsRegeneration: false, replacements: []});

    const replacements = [item('Garamond', 'EB Garamond'), item('Consolas', 'Cousine')];
    const saved = await call('PUT', 'replacements', {revision: first.revision, replacements});
    expect(saved.status).toBe(200);
    expect(saved.body.replacements).toEqual(replacements.map(row => ({...row, status: 'pending'})));
    expect(saved.body).toEqual((await call('GET', 'replacements')).body);
    expect(mockRuntime).toEqual({adminPanel: {passwordHash: 'hash'}, fonts: {other: true, replacements}});

    expect((await call('PUT', 'replacements', {revision: first.revision, replacements: []})).status).toBe(409);
    expect((await call('PUT', 'replacements', {replacements: []})).status).toBe(400);
    expect((await call('PUT', 'replacements', {revision: saved.body.revision})).status).toBe(400);
    expect(mockRuntime.fonts.replacements).toEqual(replacements);

    // a shorter list replaces the longer one as a whole
    const shorter = await call('PUT', 'replacements', {revision: saved.body.revision, replacements: replacements.slice(1)});
    expect(shorter.status).toBe(200);
    expect(mockRuntime.fonts.replacements).toEqual([item('Consolas', 'Cousine')]);
  });

  test('let only one of two changes at the same time through', async () => {
    const {revision} = (await call('GET', 'replacements')).body;
    const answers = await Promise.all(
      ['EB Garamond', 'Gelasio'].map(font => call('PUT', 'replacements', {revision, replacements: [item('Garamond', font)]}))
    );
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 409]);
    expect(mockRuntime.fonts.replacements).toHaveLength(1);
  });

  // A list that was changed by hand since the page was loaded is not overwritten either
  test('refuse a change when the settings were changed somewhere else', async () => {
    setList(item('Garamond', 'EB Garamond'));
    const {revision} = (await call('GET', 'replacements')).body;
    setList(item('Garamond', 'Gelasio'));
    expect((await call('PUT', 'replacements', {revision, replacements: []})).status).toBe(409);
    expect(mockRuntime.fonts.replacements).toEqual([item('Garamond', 'Gelasio')]);
  });
});
