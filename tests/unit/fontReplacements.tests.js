/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {afterAll, beforeAll, beforeEach, describe, expect, test} = require('@jest/globals');
const config = require('../../Common/node_modules/config');
const express = require('../../AdminPanel/server/node_modules/express');
const jwt = require('../../AdminPanel/server/node_modules/jsonwebtoken');

const {parse, update, validate} = require('../../AdminPanel/server/sources/routes/fonts/replacements');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'font-replacements-'));
const LIST = path.join(root, 'Data', 'font-replacements.txt');
const ALLFONTS = path.join(root, 'documentserver', 'sdkjs', 'common', 'AllFonts.js');

// Same layout as the file written by allfontsgen
function writeAllFonts(families, applied = []) {
  const array = (key, items) => `window["${key}"] = [\n${items.map(item => JSON.stringify(item)).join(',\n')}\n];\n`;
  const infos = families.map(name => [name, 0, 0, -1, -1, -1, -1, -1, -1]);
  const replacements = applied.length ? `\n${array('__fonts_replacements', applied)}` : '';
  fs.writeFileSync(
    ALLFONTS,
    `\uFEFFwindow["__all_fonts_js_version__"] = 2;\n\n${array('__fonts_files', ['000'])}\n${array('__fonts_infos', infos)}\n${array('__fonts_ranges', [0])}\n${replacements}`
  );
}

describe('font replacement list', () => {
  test('is parsed line by line like in allfontsgen', () => {
    const text = [
      '# comment = ignored\r',
      '\r',
      '  Garamond\t=  EB Garamond  \r',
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
    fs.mkdirSync(path.dirname(ALLFONTS), {recursive: true});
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
    fs.rmSync(LIST, {force: true});
    fs.rmSync(ALLFONTS, {force: true});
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
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: []}});
    writeAllFonts(['Carlito', 'A"];\\B']);
    expect(await call('GET', 'families')).toEqual({status: 200, body: {families: ['Carlito', 'A"];\\B']}});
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
