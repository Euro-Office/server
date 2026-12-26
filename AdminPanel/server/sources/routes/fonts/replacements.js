/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';

/*
 * Font replacements chosen by the administrator, one "Garamond = EB Garamond" per line in
 * Data/font-replacements.txt. allfontsgen reads the file and writes the pairs that apply to
 * AllFonts.js, where the editors and the conversion to PDF look them up.
 * parse() and isSameFont() follow DesktopEditor/fontengine/FontReplacements.h in core.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// The editors map these fonts to the glyphs of a certain font and ignore replacements for them.
const SYMBOL_FONTS = ['Symbol', 'Wingdings'];

/**
 * Compare font names like the font search: case (Latin), spaces, dashes and commas are ignored.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSameFont(a, b) {
  const normalize = name => name.replace(/[-, ]/g, '').replace(/[A-Z]/g, c => c.toLowerCase());
  return normalize(a) === normalize(b);
}

/**
 * @param {string} line
 * @returns {{font: string, replacement: string}|null} null for comments, empty and invalid lines
 */
function parseLine(line) {
  const separator = line.indexOf('=');
  if (separator === -1 || line.trim().startsWith('#')) return null;
  const font = line.slice(0, separator).trim();
  const replacement = line.slice(separator + 1).trim();
  if (!font || !replacement || /\p{Cc}/u.test(font + replacement)) return null;
  return {font, replacement};
}

/**
 * @param {string} text
 * @returns {Array<{font: string, replacement: string}>} a later line for the same font wins
 */
function parse(text) {
  let list = [];
  for (const line of text.split('\n')) {
    const item = parseLine(line);
    if (item) list = [...list.filter(other => !isSameFont(other.font, item.font)), item];
  }
  return list;
}

/**
 * Write the list into the text of the current file. Comments and other lines stay where they are.
 * @param {string} text
 * @param {Array<{font: string, replacement: string}>} list
 * @returns {string}
 */
function update(text, list) {
  const rest = [...list];
  const lines = [];
  for (const line of text ? text.replace(/\n$/, '').split('\n') : []) {
    const old = parseLine(line);
    const index = old ? rest.findIndex(item => isSameFont(item.font, old.font)) : -1;
    if (!old) {
      lines.push(line);
    } else if (index !== -1) {
      const [{font, replacement}] = rest.splice(index, 1);
      lines.push(`${font} = ${replacement}`);
    }
  }
  lines.push(...rest.map(({font, replacement}) => `${font} = ${replacement}`));
  return lines.map(line => `${line}\n`).join('');
}

/**
 * Check a list sent by a client. Names that the file cannot hold are refused.
 * @param {*} input
 * @returns {{list: Array<{font: string, replacement: string}>}|{error: string}}
 */
function validate(input) {
  if (!Array.isArray(input)) return {error: 'replacements must be an array'};
  const list = [];
  for (const [index, item] of input.entries()) {
    const fail = reason => ({error: `Replacement ${index + 1}: ${reason}`});
    if (typeof item?.font !== 'string' || typeof item.replacement !== 'string') return fail('font and replacement must be strings');
    const font = item.font.trim();
    const replacement = item.replacement.trim();
    if (!font || !replacement) return fail('font and replacement must not be empty');
    if (/\p{Cc}/u.test(font + replacement)) return fail('font names must not contain control characters');
    if (font.startsWith('#') || font.includes('=')) return fail('the missing font must not start with # or contain =');
    if (isSameFont(font, replacement)) return fail('a font cannot replace itself');
    if (list.some(other => isSameFont(other.font, font))) return fail(`${font} is listed twice`);
    list.push({font, replacement});
  }
  return {list};
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Read what the last regeneration wrote.
 * @param {string} allFontsFile - path of AllFonts.js
 * @returns {{families: string[], applied: Array<[string, string]>}|null} null before the first regeneration
 */
function readGenerated(allFontsFile) {
  const text = readIfExists(allFontsFile);
  if (text === null) return null;
  const readArray = key => {
    const match = text.match(new RegExp(`^window\\["${key}"\\] = (\\[$[^]*?^\\]);`, 'm'));
    return match ? JSON.parse(match[1]) : [];
  };
  return {
    families: readArray('__fonts_infos').map(([name]) => name),
    applied: readArray('__fonts_replacements')
  };
}

/**
 * @param {{font: string, replacement: string}} item
 * @param {{families: string[], applied: Array<[string, string]>}|null} generated
 * @returns {string} "active", "pending" (not applied yet), "replacement-missing", or a reason why
 *   the line has no effect: "font-installed" or "not-supported"
 */
function getStatus({font, replacement}, generated) {
  if (SYMBOL_FONTS.some(name => isSameFont(name, font))) return 'not-supported';
  if (!generated) return 'pending';
  if (generated.applied.some(pair => isSameFont(pair[0], font) && isSameFont(pair[1], replacement))) return 'active';
  const isInstalled = name => generated.families.some(family => isSameFont(family, name));
  if (isInstalled(font)) return 'font-installed';
  return isInstalled(replacement) ? 'pending' : 'replacement-missing';
}

const getRevision = text => crypto.createHash('sha256').update(text).digest('hex');

/**
 * @param {string} file - path of font-replacements.txt
 * @param {string} allFontsFile - path of AllFonts.js
 * @returns {{revision: string, needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 */
function read(file, allFontsFile) {
  const text = readIfExists(file) ?? '';
  const generated = readGenerated(allFontsFile);
  const replacements = parse(text).map(item => ({...item, status: getStatus(item, generated)}));
  // A removed or changed line stays in effect until the next regeneration
  const isOutdated = ([font, replacement]) => !replacements.some(item => isSameFont(item.font, font) && isSameFont(item.replacement, replacement));
  return {
    revision: getRevision(text),
    needsRegeneration: replacements.some(item => item.status === 'pending') || Boolean(generated?.applied.some(isOutdated)),
    replacements
  };
}

/**
 * Save the list if the file still has the given revision.
 * Reading and writing is synchronous, so two requests cannot come between each other.
 * @param {string} file - path of font-replacements.txt, its directory must exist
 * @param {string} revision
 * @param {Array<{font: string, replacement: string}>} list
 * @returns {boolean} false if the file was changed in the meantime
 */
function save(file, revision, list) {
  const text = readIfExists(file) ?? '';
  if (getRevision(text) !== revision) return false;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, update(text, list), {flag: 'wx'});
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, {force: true});
    throw err;
  }
  return true;
}

module.exports = {parse, read, readGenerated, save, update, validate};
