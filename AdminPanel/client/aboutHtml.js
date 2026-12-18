/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

// The editors' About text (web-apps theme/euro-office/meta/about.json), rendered by web-apps
// at build time. Found next to server/ in the DocumentServer checkout and in the server image.
const ABOUT_SCRIPT = path.resolve(__dirname, '../../../web-apps/build/about-html.mjs');

/**
 * Render the About notice with web-apps' about-html.mjs (env BUILD_COMMITS, BUILD_DATE).
 * @param {string} script Path to about-html.mjs
 * @returns {{buildInfo: string, legal: string} | null} HTML strings, or null when web-apps is not checked out
 */
function renderAbout(script = ABOUT_SCRIPT) {
  if (!fs.existsSync(script)) {
    return null;
  }
  return JSON.parse(execFileSync(process.execPath, [fs.realpathSync(script)], {encoding: 'utf8', env: process.env}));
}

module.exports = {ABOUT_SCRIPT, renderAbout};
