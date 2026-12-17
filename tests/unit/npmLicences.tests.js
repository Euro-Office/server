/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const {describe, test, expect} = require('@jest/globals');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, '../../3d-party-lic-report/npm-licences.js');

function writePackage(dir, pkg, files = {}) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
}

describe('npm-licences.js', () => {
  test('lists the production packages with their own licence files, not the dev ones', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-licences-'));
    const project = path.join(root, 'project');
    writePackage(project, {name: 'project', version: '1.0.0', dependencies: {lib: '1.2.3', old: '0.1.0'}, devDependencies: {tool: '1.0.0'}});
    writePackage(
      path.join(project, 'node_modules/lib'),
      {name: 'lib', version: '1.2.3', license: 'MIT', dependencies: {'@scope/dep': '2.0.0'}},
      {'LICENSE.md': 'lib licence', 'THIRD_PARTY_LICENSES.txt': 'bundled', 'license.js': 'code'}
    );
    writePackage(
      path.join(project, 'node_modules/@scope/dep'),
      {name: '@scope/dep', version: '2.0.0', license: 'ISC'},
      {LICENSE: 'dep licence', NOTICE: 'dep notice'}
    );
    writePackage(path.join(project, 'node_modules/old'), {name: 'old', version: '0.1.0', licenses: [{type: 'MIT'}]});
    writePackage(path.join(project, 'node_modules/tool'), {name: 'tool', version: '1.0.0', license: 'MIT'}, {LICENSE: 'tool licence'});
    const out = path.join(root, 'out');

    execFileSync('node', [script, out, project], {stdio: 'pipe'});

    const list = fs.readFileSync(path.join(out, '3DPARTY.md'), 'utf8');
    expect(list).toContain('- @scope/dep@2.0.0 (ISC, license/server/@scope/dep@2.0.0/LICENSE, license/server/@scope/dep@2.0.0/NOTICE)\n');
    expect(list).toContain('- lib@1.2.3 (MIT, license/server/lib@1.2.3/LICENSE.md, license/server/lib@1.2.3/THIRD_PARTY_LICENSES.txt)\n');
    expect(list).toContain('- old@0.1.0 (MIT, no licence file in the package)\n');
    expect(list).not.toContain('tool');
    expect(fs.readFileSync(path.join(out, 'lib@1.2.3/LICENSE.md'), 'utf8')).toBe('lib licence');
    expect(fs.readFileSync(path.join(out, '@scope/dep@2.0.0/NOTICE'), 'utf8')).toBe('dep notice');
    fs.rmSync(root, {recursive: true, force: true});
  });
});
