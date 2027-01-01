/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {describe, test} = require('@jest/globals');

const {ABOUT_SCRIPT, renderAbout} = require('../../AdminPanel/client/aboutHtml');

const clientSrc = path.resolve(__dirname, '../../AdminPanel/client/src');

function sourceFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // The bundled AI plugin is a copy of the upstream plugin, not admin panel UI
      return entry.name === 'AiIntegration' ? [] : sourceFiles(file);
    }
    return /\.(js|scss|css)$/.test(entry.name) ? [file] : [];
  });
}

describe('admin panel About', () => {
  test('looks for the about script in the web-apps checkout next to server', () => {
    assert.match(ABOUT_SCRIPT, /web-apps[\\/]build[\\/]about-html\.mjs$/);
  });

  test('returns the HTML that the about script prints and its source and licence links', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'about-html-'));
    const script = path.join(dir, 'about-html.mjs');
    // Same markup as web-apps build/about-html.mjs for the about.json links
    const legal =
      '<p>[<a href="https://example.org/LICENSE" target="_blank" class="external">View licence</a>]</p>' +
      '<p><a href="https://example.org/tree/abc1234" target="_blank" class="external">Source code</a></p>';
    fs.writeFileSync(script, `process.stdout.write(JSON.stringify({buildInfo: process.env.BUILD_COMMITS, legal: ${JSON.stringify(legal)}}));`);
    process.env.BUILD_COMMITS = 'DocumentServer=abc1234';
    try {
      assert.deepEqual(renderAbout(script), {
        buildInfo: 'DocumentServer=abc1234',
        legal,
        links: {source: 'https://example.org/tree/abc1234', licence: 'https://example.org/LICENSE'}
      });
    } finally {
      delete process.env.BUILD_COMMITS;
      fs.rmSync(dir, {recursive: true});
    }
  });

  test('returns null without a web-apps checkout', () => {
    assert.equal(renderAbout(path.join(os.tmpdir(), 'missing', 'about-html.mjs')), null);
  });

  test('fails the build when the about script fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'about-html-'));
    const script = path.join(dir, 'about-html.mjs');
    fs.writeFileSync(script, 'throw new Error("invalid BUILD_COMMITS");');
    try {
      assert.throws(() => renderAbout(script));
    } finally {
      fs.rmSync(dir, {recursive: true});
    }
  });

  test('client has an About page and no ONLYOFFICE links or licence notifications', () => {
    const menu = fs.readFileSync(path.join(clientSrc, 'config/menuItems.js'), 'utf8');
    assert.match(menu, /path: '\/about', component: About/);
    for (const file of sourceFiles(clientSrc)) {
      const text = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(text, /onlyoffice\.com/i, file);
      assert.doesNotMatch(text, /licenseExpiration|licenseLimit/, file);
    }
  });

  test('login and setup pages show the notice, dashboard has no licence block', () => {
    for (const page of ['pages/Login/LoginPage.js', 'pages/Setup/SetupPage.js']) {
      assert.match(fs.readFileSync(path.join(clientSrc, page), 'utf8'), /<LegalNotice \/>/, page);
    }
    const notice = fs.readFileSync(path.join(clientSrc, 'components/LegalNotice/LegalNotice.js'), 'utf8');
    assert.match(notice, /Modified version of ONLYOFFICE, originally developed by Ascensio System SIA, not affiliated/);
    assert.match(notice, /ABOUT\?\.links/);
    assert.doesNotMatch(fs.readFileSync(path.join(clientSrc, 'pages/Dashboard/Dashboard.js'), 'utf8'), /title='License'|No license/);
  });
});
