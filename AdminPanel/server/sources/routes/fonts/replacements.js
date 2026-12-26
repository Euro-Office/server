/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';

/*
 * Font replacements chosen by the administrator, one "Garamond = EB Garamond" per line in
 * Data/font-replacements.txt. allfontsgen reads the file and writes the pairs that apply to
 * AllFonts.js, where the editors and the conversion to PDF look them up.
 * parse() and getKey() follow DesktopEditor/fontengine/FontReplacements.h in core.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Two names are the same font if they have the same key: case (A-Z), spaces, dashes and commas
 * are ignored, like in core and sdkjs.
 * @param {string} name
 * @returns {string}
 */
function getKey(name) {
  return name.replace(/[-, ]/g, '').replace(/[A-Z]/g, letter => letter.toLowerCase());
}

// The editors map these fonts to the glyphs of a certain font and ignore replacements for them.
const SYMBOL_FONTS = new Set(['Symbol', 'Wingdings'].map(getKey));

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
  const list = new Map();
  for (const item of text.split('\n').map(parseLine)) {
    if (!item) continue;
    list.delete(getKey(item.font));
    list.set(getKey(item.font), item);
  }
  return [...list.values()];
}

/**
 * Write the list into the text of the current file. Comments and other lines stay where they are.
 * @param {string} text
 * @param {Array<{font: string, replacement: string}>} list
 * @returns {string}
 */
function update(text, list) {
  const rest = new Map(list.map(item => [getKey(item.font), item]));
  const lines = [];
  for (const line of text ? text.replace(/\n$/, '').split('\n') : []) {
    const old = parseLine(line);
    if (!old) {
      lines.push(line);
      continue;
    }
    const item = rest.get(getKey(old.font));
    if (item) lines.push(`${item.font} = ${item.replacement}`);
    rest.delete(getKey(old.font));
  }
  lines.push(...[...rest.values()].map(({font, replacement}) => `${font} = ${replacement}`));
  return lines.map(line => `${line}\n`).join('');
}

/**
 * Check a list sent by a client. Names that the file cannot hold are refused.
 * @param {*} input
 * @returns {{list: Array<{font: string, replacement: string}>}|{error: string}}
 */
function validate(input) {
  if (!Array.isArray(input)) return {error: 'replacements must be an array'};
  const list = new Map();
  for (const [index, item] of input.entries()) {
    const fail = reason => ({error: `Replacement ${index + 1}: ${reason}`});
    if (typeof item?.font !== 'string' || typeof item.replacement !== 'string') return fail('font and replacement must be strings');
    const font = item.font.trim();
    const replacement = item.replacement.trim();
    if (!getKey(font) || !getKey(replacement)) return fail('font and replacement must not be empty');
    if (/\p{Cc}/u.test(font + replacement)) return fail('font names must not contain control characters');
    if (font.startsWith('#') || font.includes('=')) return fail('the missing font must not start with # or contain =');
    if (getKey(font) === getKey(replacement)) return fail('a font cannot replace itself');
    if (list.has(getKey(font))) return fail(`${font} is listed twice`);
    list.set(getKey(font), {font, replacement});
  }
  return {list: [...list.values()]};
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Read what allfontsgen wrote to an AllFonts.js.
 * @param {string} file
 * @returns {{families: string[], pairs: Array<[string, string]>}|null} null without a complete file
 */
function readAllFonts(file) {
  const text = readIfExists(file);
  const readArray = key => {
    const match = text.match(new RegExp(`^window\\["${key}"\\] = (\\[$[^]*?^\\]);`, 'm'));
    return match && JSON.parse(match[1]);
  };
  const infos = readArray('__fonts_infos');
  // The list of replacements is only written if there are any
  return infos && {families: infos.map(([name]) => name), pairs: readArray('__fonts_replacements') ?? []};
}

/**
 * Compare the list with both AllFonts.js. A regeneration writes the one of the editors first and
 * can fail before the one of the converter, so a replacement is only active if both have it.
 * @param {Array<{font: string, replacement: string}>} list
 * @param {Array<{families: string[], pairs: Array<[string, string]>}|null>} generated - for the editors and the converter
 * @param {boolean} hasNewFonts - custom fonts were changed after the regeneration, so a font that is not known may be one of them
 * @returns {{needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 *   status: "active", "pending" (not applied yet), "replacement-missing", or a reason why the line
 *   has no effect: "font-installed" or "not-supported"
 */
function addStatus(list, generated, hasNewFonts) {
  const isKnown = generated.every(Boolean);
  const installed = new Set(isKnown ? generated[0].families.map(getKey) : []);
  const applied = generated.map(file => new Map(file?.pairs.map(pair => pair.map(getKey))));
  const getStatus = ({font, replacement}) => {
    if (SYMBOL_FONTS.has(getKey(font))) return 'not-supported';
    if (!isKnown) return 'pending';
    if (applied.every(pairs => pairs.get(getKey(font)) === getKey(replacement))) return 'active';
    if (installed.has(getKey(font))) return 'font-installed';
    return hasNewFonts || installed.has(getKey(replacement)) ? 'pending' : 'replacement-missing';
  };
  const replacements = list.map(item => ({...item, status: getStatus(item)}));

  // A removed or changed line stays in effect until the next regeneration
  const wanted = new Map(list.map(item => [getKey(item.font), getKey(item.replacement)]));
  const isOutdated = pairs => [...pairs].some(([font, replacement]) => wanted.get(font) !== replacement);
  const isDifferent = JSON.stringify([...applied[0]]) !== JSON.stringify([...applied[1]]);
  return {
    needsRegeneration: isDifferent || applied.some(isOutdated) || replacements.some(item => item.status === 'pending'),
    replacements
  };
}

/**
 * Whether fonts were added, replaced or deleted since allfontsgen looked at them. The time of the
 * directory tells, also for a font that was copied there with its old time.
 * @param {string} fontsDir
 * @param {string} allFontsFile
 * @returns {boolean}
 */
function isChangedSince(fontsDir, allFontsFile) {
  const [fonts, allFonts] = [fontsDir, allFontsFile].map(file => fs.statSync(file, {throwIfNoEntry: false}));
  return Boolean(fonts && allFonts) && fonts.mtimeMs > allFonts.mtimeMs;
}

const getRevision = text => crypto.createHash('sha256').update(text).digest('hex');

/**
 * @param {string} file - path of font-replacements.txt
 * @param {string[]} allFontsFiles - paths of AllFonts.js for the editors and the converter
 * @param {string} fontsDir - directory of the custom fonts, may be missing
 * @returns {{revision: string, needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 */
function read(file, allFontsFiles, fontsDir) {
  const text = readIfExists(file);
  return {revision: getRevision(text), ...addStatus(parse(text), allFontsFiles.map(readAllFonts), isChangedSince(fontsDir, allFontsFiles[0]))};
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
  const text = readIfExists(file);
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

module.exports = {getKey, parse, read, readAllFonts, save, update, validate};
