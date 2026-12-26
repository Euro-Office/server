/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const {afterAll, beforeAll, beforeEach, describe, expect, jest, test} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const express = require('../../AdminPanel/server/node_modules/express');
const jwt = require('../../AdminPanel/server/node_modules/jsonwebtoken');

// docbuilder is not there in unit tests
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({...jest.requireActual('child_process'), execFile: (...args) => mockExecFile(...args)}));

const {parse, update, validate} = require('../../AdminPanel/server/sources/routes/fonts/replacements');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'font-replacements-'));
const LIST = path.join(root, 'Data', 'font-replacements.txt');
const FONTS = path.join(root, 'Data', 'custom-fonts');
const EDITORS = path.join(root, 'documentserver', 'sdkjs', 'common', 'AllFonts.js');
const EMPTY_DOCUMENT = path.join(root, 'documentserver', 'document-templates', 'new', 'en-US', 'new.docx');
const CONVERTER = path.join(root, 'documentserver', 'server', 'FileConverter', 'bin', 'AllFonts.js');

// Same layout as the files written by allfontsgen
function writeAllFonts(families, applied = [], files = [EDITORS, CONVERTER]) {
  const array = (key, items) => `window["${key}"] = [\n${items.map(item => JSON.stringify(item)).join(',\n')}\n];\n`;
  const infos = families.map(name => [name, 0, 0, -1, -1, -1, -1, -1, -1]);
  const replacements = applied.length ? `\n${array('__fonts_replacements', applied)}` : '';
  const text = `\uFEFFwindow["__all_fonts_js_version__"] = 2;\n\n${array('__fonts_files', ['000'])}\n${array('__fonts_infos', infos)}\n${array('__fonts_ranges', [0])}\n${replacements}`;
  files.forEach(file => fs.writeFileSync(file, text));
}

/**
 * Runs a script like docbuilder does.
 * @param {string} file - path of the script
 * @param {Object<string, string>} chosen - the font that the editors choose for a missing one
 */
function runBuilder(file, chosen) {
  let list = ['the list of the administrator'];
  let text = '';
  let current;
  const Api = {GetDocument: () => ({GetElement: () => ({AddText: added => (text += added)})})};
  const builder = {
    SetTmpFolder: dir => expect(fs.statSync(dir).isDirectory()).toBe(true),
    OpenFile: input => expect(fs.readFileSync(input, 'utf8')).toBe('an empty document'),
    SaveFile: (format, output) => fs.writeFileSync(output, `\uFEFF${text}\r\n`),
    CloseFile: () => {}
  };
  const choose = font => (list.length ? 'from the list' : (chosen[font] ?? 'Open Sans'));
  const AscFonts = {g_fontApplication: {InitReplacements: replacements => (list = replacements), GetFontInfoName: choose}};
  const g_oTextMeasurer = {
    SetFont: ({FontFamily}) => (current = choose(FontFamily.Name)),
    CheckUnicodeInCurrentFont: letter => letter === 97 && current !== 'KacstQurn',
    GetFontBySymbol: () => ({Font: {GetFamilyName: () => 'DejaVu Sans'}})
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {Api, AscCommon: {g_oTextMeasurer}, AscFonts, builder});
}

describe('font replacement list', () => {
  test('is parsed line by line like in allfontsgen', () => {
    const text = [
      '# comment = ignored\r',
      '\r',
      '  Garamond\u00A0\t=  EB Garamond \u00A0\r',
      'no separator',
      '= no name',
      'No replacement =',
      'Control\x01 = Arial',
      'Consolas = Courier New',
      'Ærø = A = B',
      'consolas = Liberation Mono'
    ].join('\n');
    expect(parse(text)).toEqual([
      {font: 'Garamond', replacement: 'EB Garamond'},
      {font: 'Ærø', replacement: 'A = B'},
      {font: 'consolas', replacement: 'Liberation Mono'}
    ]);
    expect(parse('')).toEqual([]);
  });

  // The same names are in the tests of core (DesktopEditor/fontengine/test/test.cpp) and sdkjs
  // (tests/common/fonts/font-replacements.js): all three must agree on what the same font is.
  test('compares names like core and sdkjs', () => {
    const isSame = (name1, name2) => parse(`${name1} = A\n${name2} = B`).length === 1;
    expect(isSame('Garamond', 'GARAMOND')).toBe(true);
    expect(isSame('Times New Roman', 'TimesNewRoman')).toBe(true);
    expect(isSame('Century Gothic', 'Century-Gothic')).toBe(true);
    expect(isSame('Arial Narrow', 'Arial,Narrow')).toBe(true);
    expect(isSame('Arial', 'Arial Narrow')).toBe(false);
    expect(isSame('Arial Narrow', 'Arial_Narrow')).toBe(false);
    expect(isSame('Ærø', 'ærø')).toBe(false);
  });

  test('keeps comments and the place of the lines when it is updated', () => {
    const text = '# serif\nGaramond = Gelasio\nOld = Arial\n\n# mono\nConsolas = Courier New\nCONSOLAS = Cousine';
    const list = [
      {font: 'Aptos', replacement: 'Carlito'},
      {font: 'Consolas', replacement: 'Liberation Mono'},
      {font: 'Garamond', replacement: 'EB Garamond'}
    ];
    const updated = update(text, list);
    expect(updated).toBe('# serif\nGaramond = EB Garamond\n\n# mono\nConsolas = Liberation Mono\nAptos = Carlito\n');
    expect(update(updated, list)).toBe(updated);
    expect(update('', list.slice(0, 1))).toBe('Aptos = Carlito\n');
    expect(update('Aptos = Carlito\n', [])).toBe('');
  });

  test('refuses what the file cannot hold', () => {
    const item = (font, replacement) => ({font, replacement});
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
    [EDITORS, CONVERTER, EMPTY_DOCUMENT].forEach(file => fs.mkdirSync(path.dirname(file), {recursive: true}));
    fs.writeFileSync(EMPTY_DOCUMENT, 'an empty document');
    fs.mkdirSync(path.dirname(LIST));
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
    [LIST, FONTS, EDITORS, CONVERTER].forEach(file => fs.rmSync(file, {force: true, recursive: true}));
    mockExecFile.mockImplementation((file, args, options, callback) => callback(new Error('not installed')));
  });

  async function call(method, route, body, headers = {authorization: `Bearer ${token}`}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/fonts/${route}`, {
      method,
      headers: {'content-type': 'application/json', connection: 'close', ...headers},
      body: body && JSON.stringify(body)
    });
    return {status: res.status, body: await res.json()};
  }

  test('need a login, and changes the same origin', async () => {
    const {body} = await call('GET', 'replacements');
    const change = {revision: body.revision, replacements: [{font: 'Garamond', replacement: 'EB Garamond'}]};
    expect((await call('GET', 'families', undefined, {})).status).toBe(401);
    expect((await call('GET', 'replacements', undefined, {})).status).toBe(401);
    expect((await call('PUT', 'replacements', change, {})).status).toBe(401);
    const foreign = {authorization: `Bearer ${token}`, origin: 'https://example.org'};
    expect((await call('PUT', 'replacements', change, foreign)).status).toBe(403);
    expect(fs.existsSync(LIST)).toBe(false);
  });

  test('list the installed families', async () => {
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: [], automatic: []}});
    writeAllFonts(['Carlito', 'A"];\\B']);
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: ['Carlito', 'A"];\\B'], automatic: []}});
  });

  test('list what the editors use by themselves for common fonts that are missing', async () => {
    const chosen = {Arial: 'Liberation Sans', Cambria: 'Caladea', Rockwell: 'KacstQurn'};
    let dir;
    mockExecFile.mockImplementation((file, args, options, callback) => {
      dir = path.dirname(args.at(-1));
      runBuilder(args.at(-1), chosen);
      callback(null, '');
    });
    const automatic = async () => {
      const {status, body} = await call('GET', 'families');
      expect(status).toBe(200);
      return Object.fromEntries(body.automatic.map(({font, replacement}) => [font, replacement]));
    };
    const setTime = seconds => fs.utimesSync(CONVERTER, seconds, seconds);

    fs.writeFileSync(LIST, 'Arial = Caladea\n');
    writeAllFonts(['Caladea', 'Liberation Sans', 'ARIAL-NARROW']);
    setTime(1000);
    process.env.DB_PWD = 'db-password';
    try {
      const [first, second] = await Promise.all([automatic(), automatic()]);
      // KacstQurn has no Latin letters, so the text is shown with another font
      expect(first).toMatchObject({Arial: 'Liberation Sans', Cambria: 'Caladea', Georgia: 'Open Sans', Rockwell: 'DejaVu Sans'});
      expect(first).not.toHaveProperty('Arial Narrow');
      expect(second).toEqual(first);
    } finally {
      delete process.env.DB_PWD;
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [program, , {cwd, env}] = mockExecFile.mock.calls[0];
    expect(path.isAbsolute(program)).toBe(true);
    expect(cwd).toBe(path.dirname(program));
    expect(env).toMatchObject({LD_LIBRARY_PATH: cwd, PATH: process.env.PATH});
    expect(env).not.toHaveProperty('DB_PWD');
    expect(fs.existsSync(dir)).toBe(false);

    // a regeneration can change them
    chosen.Georgia = 'Gelasio';
    expect((await automatic()).Georgia).toBe('Open Sans');
    setTime(2000);
    expect((await automatic()).Georgia).toBe('Gelasio');
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  test('list the installed families when docbuilder fails, and ask it again the next time', async () => {
    writeAllFonts(['Carlito']);
    let dir;
    mockExecFile.mockImplementation((file, args, options, callback) => {
      dir = path.dirname(args.at(-1));
      callback(new Error('timeout'));
    });
    for (const times of [1, 2]) {
      expect(await call('GET', 'families')).toEqual({status: 200, body: {families: ['Carlito'], automatic: []}});
      expect(mockExecFile).toHaveBeenCalledTimes(times);
      expect(fs.existsSync(dir)).toBe(false);
    }
  });

  test('show the status of each line', async () => {
    fs.writeFileSync(
      LIST,
      '\uFEFFGaramond = eb garamond\nConsolas = Liberation Mono\nAptos = Intos CF\nCarlito = Liberation Mono\nWingdings = Liberation Mono\n'
    );
    const statuses = async () => (await call('GET', 'replacements')).body.replacements.map(item => item.status);
    expect(await statuses()).toEqual(['pending', 'pending', 'pending', 'pending', 'not-supported']);

    writeAllFonts(['Carlito', 'EB Garamond', 'Liberation Mono'], [['Garamond', 'EB Garamond']]);
    expect(await statuses()).toEqual(['active', 'pending', 'replacement-missing', 'font-installed', 'not-supported']);
  });

  test('do not call a font missing that was uploaded after the last regeneration', async () => {
    const state = async () => {
      const {needsRegeneration, replacements} = (await call('GET', 'replacements')).body;
      return [needsRegeneration, ...replacements.map(item => item.status)];
    };
    const setTime = (file, seconds) => fs.utimesSync(file, seconds, seconds);
    fs.writeFileSync(LIST, 'Garamond = EB Garamond\nConsolas = Cousine\n');
    fs.mkdirSync(FONTS);
    writeAllFonts(['Cousine'], [['Consolas', 'Cousine']]);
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
    const needed = async text => {
      fs.writeFileSync(LIST, text);
      return (await call('GET', 'replacements')).body.needsRegeneration;
    };
    writeAllFonts(['EB Garamond', 'Gelasio'], [['Garamond', 'EB Garamond']]);
    expect(await needed('Garamond = EB Garamond\nAptos = Intos CF\n')).toBe(false);
    expect(await needed('Garamond = EB Garamond\nGeorgia = Gelasio\n')).toBe(true);
    expect(await needed('Garamond = Intos CF\n')).toBe(true);
    expect(await needed('')).toBe(true);
  });

  test('only show a line as active when the editors and the converter have it', async () => {
    const state = async () => {
      const {needsRegeneration, replacements} = (await call('GET', 'replacements')).body;
      return [needsRegeneration, ...replacements.map(item => item.status)];
    };
    const families = ['Cousine', 'Liberation Mono'];
    fs.writeFileSync(LIST, 'Consolas = Cousine\n');
    writeAllFonts(families, [['Consolas', 'Cousine']], [EDITORS]);
    expect(await state()).toEqual([true, 'pending']);
    writeAllFonts(families, [['Consolas', 'Liberation Mono']], [CONVERTER]);
    expect(await state()).toEqual([true, 'pending']);
    writeAllFonts(families, [['Consolas', 'Cousine']], [CONVERTER]);
    expect(await state()).toEqual([false, 'active']);

    // removed from the list, but the converter still has it
    fs.writeFileSync(LIST, '');
    writeAllFonts(families, [], [EDITORS]);
    expect(await state()).toEqual([true]);
  });

  test('do not take an incomplete AllFonts.js for one without fonts', async () => {
    fs.writeFileSync(LIST, 'Consolas = Cousine\n');
    writeAllFonts(['Cousine'], [['Consolas', 'Cousine']]);
    fs.writeFileSync(EDITORS, fs.readFileSync(EDITORS, 'utf8').slice(0, 120));
    const {body} = await call('GET', 'replacements');
    expect(body.replacements).toEqual([{font: 'Consolas', replacement: 'Cousine', status: 'pending'}]);
    expect(body.needsRegeneration).toBe(true);
  });

  test('tell when the file cannot be written', async () => {
    fs.writeFileSync(LIST, 'Consolas = Cousine\n');
    const {revision} = (await call('GET', 'replacements')).body;
    // what happens when only the file is mounted into a container
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('resource busy or locked'), {code: 'EBUSY'});
    });
    try {
      const {status, body} = await call('PUT', 'replacements', {revision, replacements: []});
      expect(status).toBe(500);
      expect(body).toEqual({error: expect.stringContaining('font-replacements.txt'), code: 'not-writable'});
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(path.dirname(LIST))).toEqual(['font-replacements.txt']);
    expect(fs.readFileSync(LIST, 'utf8')).toBe('Consolas = Cousine\n');
  });

  test('save the list and refuse an outdated revision', async () => {
    const first = (await call('GET', 'replacements')).body;
    expect(first).toEqual({revision: expect.any(String), needsRegeneration: false, replacements: []});

    const replacements = [{font: 'Garamond', replacement: 'EB Garamond'}];
    const saved = await call('PUT', 'replacements', {revision: first.revision, replacements});
    expect(saved.status).toBe(200);
    expect(saved.body.replacements).toEqual([{font: 'Garamond', replacement: 'EB Garamond', status: 'pending'}]);
    expect(saved.body).toEqual((await call('GET', 'replacements')).body);
    expect(fs.readFileSync(LIST, 'utf8')).toBe('Garamond = EB Garamond\n');

    expect((await call('PUT', 'replacements', {revision: first.revision, replacements: []})).status).toBe(409);
    expect((await call('PUT', 'replacements', {replacements: []})).status).toBe(400);
    expect((await call('PUT', 'replacements', {revision: saved.body.revision})).status).toBe(400);
    expect(fs.readFileSync(LIST, 'utf8')).toBe('Garamond = EB Garamond\n');
    expect(fs.readdirSync(path.dirname(LIST))).toEqual(['font-replacements.txt']);
  });
});
