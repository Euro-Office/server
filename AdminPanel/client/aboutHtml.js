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

// Link labels in about.json, reused for the short notice on the login and setup pages
const linkHref = (html, label) => html.match(new RegExp(`<a href="([^"]+)"[^>]*>${label}</a>`))?.[1];

/**
 * Render the About notice with web-apps' about-html.mjs (env BUILD_COMMITS, BUILD_DATE).
 * @param {string} script Path to about-html.mjs
 * @returns {{buildInfo: string, legal: string, links: {source?: string, licence?: string}} | null}
 *   HTML strings and the source and licence links, or null when web-apps is not checked out
 */
function renderAbout(script = ABOUT_SCRIPT) {
  if (!fs.existsSync(script)) {
    return null;
  }
  const about = JSON.parse(execFileSync(process.execPath, [fs.realpathSync(script)], {encoding: 'utf8', env: process.env}));
  return {...about, links: {source: linkHref(about.legal, 'Source code'), licence: linkHref(about.legal, 'View licence')}};
}

module.exports = {ABOUT_SCRIPT, renderAbout};
