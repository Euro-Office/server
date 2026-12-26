/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';

/*
 * Which installed fonts the editors use by themselves for common fonts that are missing.
 * The editors choose them (common/libfont/map.js in sdkjs) and there is no table to read, so
 * docbuilder, which runs the same code, is asked. That takes about half a second.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFile} = require('child_process');
const {promisify} = require('util');
const {getChildEnv} = require('../../../../../FileConverter/sources/childEnv');

const TIMEOUT = 20 * 1000;

// Fonts that documents from other office suites often use
const COMMON_FONTS = [
  'Aptos',
  'Arial',
  'Arial Narrow',
  'Book Antiqua',
  'Bookman Old Style',
  'Calibri',
  'Cambria',
  'Candara',
  'Century',
  'Century Gothic',
  'Comic Sans MS',
  'Consolas',
  'Constantia',
  'Corbel',
  'Courier New',
  'Garamond',
  'Georgia',
  'Palatino Linotype',
  'Rockwell',
  'Segoe UI',
  'Tahoma',
  'Times New Roman',
  'Trebuchet MS',
  'Verdana'
];

// Runs in docbuilder. A font can be chosen that has no Latin letters. The editors then take those
// from another font, so that is the one to show. This is text because pkg removes the source of
// functions.
const GET_USED_FONT = `function getUsedFont(font) {
  var letter = 'a'.charCodeAt(0);
  var measurer = AscCommon.g_oTextMeasurer;
  measurer.SetFont({FontFamily: {Name: font, Index: -1}, FontSize: 12});
  var replacement = measurer.CheckUnicodeInCurrentFont(letter)
    ? AscFonts.g_fontApplication.GetFontInfoName(font)
    : measurer.GetFontBySymbol(letter).Font.GetFamilyName();
  return {font: font, replacement: replacement};
}`;

/**
 * @param {string} docbuilder - path of the program
 * @param {string} template - path of an empty DOCX
 * @returns {Promise<Array<{font: string, replacement: string}>>} what the editors use without the administrator's list
 */
async function ask(docbuilder, template) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fonts-'));
  try {
    const [script, input, output] = ['fonts.docbuilder', 'new.docx', 'fonts.txt'].map(name => path.join(dir, name));
    fs.copyFileSync(template, input);
    // docbuilder reads the builder lines itself, so each of them has to be one line
    fs.writeFileSync(
      script,
      `builder.SetTmpFolder(${JSON.stringify(dir)});
builder.OpenFile(${JSON.stringify(input)}, "");
AscFonts.g_fontApplication.InitReplacements([]);
${GET_USED_FONT}
Api.GetDocument().GetElement(0).AddText(JSON.stringify(${JSON.stringify(COMMON_FONTS)}.map(getUsedFont)));
builder.SaveFile("txt", ${JSON.stringify(output)});
builder.CloseFile();
`
    );
    const bin = path.dirname(docbuilder);
    await promisify(execFile)(docbuilder, ['--check-fonts=0', script], {
      cwd: bin,
      timeout: TIMEOUT,
      env: getChildEnv(process.env, {LD_LIBRARY_PATH: bin})
    });
    return JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

let cached = {key: null, answer: null};

/**
 * Like ask(), but only once for each regeneration.
 * @param {string} docbuilder
 * @param {string} template
 * @param {string} allFontsFile - path of AllFonts.js for the converter, which docbuilder reads too
 * @returns {Promise<Array<{font: string, replacement: string}>>}
 */
function read(docbuilder, template, allFontsFile) {
  const key = fs.statSync(allFontsFile).mtimeMs;
  if (cached.key !== key) {
    const answer = ask(docbuilder, template);
    cached = {key, answer};
    answer.catch(() => {
      if (cached.answer === answer) cached = {key: null, answer: null};
    });
  }
  return cached.answer;
}

module.exports = {read};
