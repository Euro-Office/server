/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';

/*
 * Font replacements chosen by the administrator: the setting fonts.replacements, a list of
 * {font, replacement}. allfontsgen gives each replacement the name of the font it replaces, so the
 * editors and the converter find it by that name, and writes to both AllFonts.js what became of
 * every item.
 * getKey() follows DesktopEditor/fontengine/FontReplacements.h in core.
 */

const crypto = require('crypto');
const fs = require('fs');

/**
 * Two names are the same font if they have the same key: the case of Latin letters (up to U+017F),
 * spaces, dashes and commas are ignored, like in core.
 * @param {string} name
 * @returns {string}
 */
function getKey(name) {
  return name.replace(/[-, ]/g, '').replace(/[A-Z\u00C0-\u012F\u0131-\u017F]/g, letter => letter.toLowerCase());
}

// The editors map these fonts to the glyphs of a certain font, so allfontsgen leaves them out.
const SYMBOL_FONTS = new Set(['Symbol', 'Wingdings'].map(getKey));

// Control characters, and halves of characters, which cannot be written to a file as they are
const FORBIDDEN = /[\p{Cc}\p{Cs}]/u;

// allfontsgen gets the list as lines "font = replacement" and skips a line that starts with #
const fitsInALine = (font, replacement) => !FORBIDDEN.test(`${font} ${replacement}`) && !font.startsWith('#') && !font.includes('=');

/**
 * Check a list sent by a client.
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
    if (FORBIDDEN.test(`${font} ${replacement}`)) return fail('font names must not contain control characters');
    if (!fitsInALine(font, replacement)) return fail('the missing font must not start with # or contain =');
    if (getKey(font) === getKey(replacement)) return fail('a font cannot replace itself');
    if (list.has(getKey(font))) return fail(`${font} is listed twice`);
    list.set(getKey(font), {font, replacement});
  }
  return {list: [...list.values()]};
}

/**
 * The list as allfontsgen reads it from the settings. They can be written by hand, so an item that
 * allfontsgen would skip is left out, and a later item for the same font wins.
 * @param {*} runtime - what is in runtime.json, where the admin panel keeps its settings
 * @param {*} base - fonts.replacements of the configuration files, which counts when runtime.json has no list
 * @returns {Array<{font: string, replacement: string}>}
 */
function getList(runtime, base) {
  const value = runtime?.fonts?.replacements ?? base;
  const list = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item?.font !== 'string' || typeof item.replacement !== 'string') continue;
    const font = item.font.trim();
    const replacement = item.replacement.trim();
    if (!getKey(font) || !getKey(replacement) || !fitsInALine(font, replacement)) continue;
    list.delete(getKey(font));
    list.set(getKey(font), {font, replacement});
  }
  return [...list.values()];
}

/**
 * Read what allfontsgen wrote to an AllFonts.js.
 * @param {string} file
 * @returns {{families: string[], report: Array<[string, string, string, string]>}|null} null without a complete file.
 *   report: for each item of the list the font, the replacement, what became of it ("used",
 *   "installed": the font itself is installed, "missing": the replacement is not installed, or
 *   "not-supported") and the installed font that is meant
 */
function readAllFonts(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const readArray = key => {
    const match = text.match(new RegExp(`^window\\["${key}"\\] = (\\[$[^]*?^\\]);`, 'm'));
    return match && JSON.parse(match[1]);
  };
  const infos = readArray('__fonts_infos');
  // The report is only written if the list has items
  const report = (readArray('__fonts_replacements') ?? []).filter(row => row.length === 4 && row.every(value => typeof value === 'string'));
  return infos && {families: infos.map(([name]) => name), report};
}

const STATUS = {used: 'active', installed: 'font-installed', missing: 'replacement-missing', 'not-supported': 'not-supported'};

/**
 * Compare the list with what allfontsgen wrote to both AllFonts.js. A regeneration writes the one of
 * the editors first and can fail before the one of the converter, so an item only has a status that
 * both give it for the same installed font.
 * @param {Array<{font: string, replacement: string}>} list
 * @param {Array<{report: Array<[string, string, string, string]>}|null>} generated - for the editors and the converter
 * @param {boolean} hasNewFonts - custom fonts were changed after the regeneration, so a font that was missing may be one of them
 * @returns {{needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 *   status: "active", "pending" (not applied yet), "replacement-missing", or a reason why the item
 *   has no effect: "font-installed" or "not-supported"
 */
function addStatus(list, generated, hasNewFonts) {
  const isKnown = generated.every(Boolean);
  const reports = generated.map(
    file =>
      new Map((file?.report ?? []).map(([font, replacement, status, family]) => [getKey(font), {replacement: getKey(replacement), status, family}]))
  );
  const getStatus = ({font, replacement}) => {
    if (SYMBOL_FONTS.has(getKey(font))) return 'not-supported';
    if (!isKnown) return 'pending';
    const [editors, converter] = reports.map(report => report.get(getKey(font)));
    const isSame = row => row?.replacement === getKey(replacement) && row.status === editors.status && row.family === editors.family;
    if (!isSame(editors) || !isSame(converter)) return 'pending';
    if (editors.status === 'missing' && hasNewFonts) return 'pending';
    return STATUS[editors.status] ?? 'pending';
  };
  const replacements = list.map(item => ({...item, status: getStatus(item)}));

  // A removed or changed item stays in effect until the next regeneration
  const wanted = new Map(list.map(item => [getKey(item.font), getKey(item.replacement)]));
  const isOutdated = report => [...report].some(([font, row]) => row.status === 'used' && wanted.get(font) !== row.replacement);
  return {needsRegeneration: reports.some(isOutdated) || replacements.some(item => item.status === 'pending'), replacements};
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

/**
 * @param {Array<{font: string, replacement: string}>} list
 * @returns {string} changes with every change of the list
 */
function getRevision(list) {
  const pairs = list.map(({font, replacement}) => [font, replacement]);
  return crypto.createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

/**
 * @param {Array<{font: string, replacement: string}>} list
 * @param {string[]} allFontsFiles - paths of AllFonts.js for the editors and the converter
 * @param {string} fontsDir - directory of the custom fonts, may be missing
 * @returns {{revision: string, needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 */
function read(list, allFontsFiles, fontsDir) {
  return {revision: getRevision(list), ...addStatus(list, allFontsFiles.map(readAllFonts), isChangedSince(fontsDir, allFontsFiles[0]))};
}

/**
 * @param {Array<{font: string, replacement: string}>} list
 * @returns {{revision: string, needsRegeneration: boolean, replacements: Array<{font: string, replacement: string, status: string}>}}
 *   a list that was just saved, as it is known without the font lists: not applied yet
 */
function readSaved(list) {
  return {revision: getRevision(list), ...addStatus(list, [null, null], false), needsRegeneration: true};
}

module.exports = {getKey, getList, getRevision, read, readAllFonts, readSaved, validate};
