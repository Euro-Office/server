/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Lists the production npm packages installed in each project (npm ls --omit=dev,
// so the lockfile's versions) and copies each package's own licence files:
//   node npm-licences.js <out-dir> <project-dir>...
// writes <out-dir>/3DPARTY.md and <out-dir>/<name>@<version>/<licence files>.
// Run after npm ci, in the build that bundles these packages.

'use strict';
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [out, ...projects] = process.argv.slice(2);
if (!out || !projects.length) {
  console.error('usage: npm-licences.js <out-dir> <project-dir>...');
  process.exit(2);
}

// LICENSE, COPYING, NOTICE and variants such as THIRD_PARTY_LICENSES.txt, but no code
const isLicenceFile = file => /licen[cs]e|copying|notice/i.test(file) && !/\.([cm]?[jt]sx?|json|map)$/i.test(file);
const packages = new Map();
for (const project of projects) {
  // npm ls exits non-zero on peer warnings too; the paths it prints are what is installed.
  // Joined from the first node_modules on, as npm masks parts of the prefix that look like tokens.
  const ls = spawnSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], {cwd: project, encoding: 'utf8'});
  const marker = `${path.sep}node_modules${path.sep}`;
  const dirs = ls.stdout
    .split('\n')
    .filter(dir => dir.includes(marker))
    .map(dir => path.join(project, dir.slice(dir.indexOf(marker))));
  if (!dirs.length) throw new Error(`npm ls found no packages in ${project}: ${ls.stderr}`);
  for (const dir of dirs) {
    const {name, version, license, licenses} = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const id = `${name}@${version}`;
    // old packages use {type} objects or a licenses array
    const spdx =
      [license ?? licenses]
        .flat()
        .map(entry => entry?.type ?? entry)
        .filter(Boolean)
        .join(' or ') || 'not stated';
    if (!packages.has(id)) packages.set(id, {dir, license: spdx});
  }
}

const lines = [
  '## Third-party npm packages',
  '',
  'Bundled into the server binaries and the AdminPanel. Each entry names its licence and the licence files taken from the installed package.',
  ''
];
let missing = 0;
for (const [id, {dir, license}] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const files = fs.readdirSync(dir).filter(file => isLicenceFile(file) && fs.statSync(path.join(dir, file)).isFile());
  for (const file of files) {
    fs.mkdirSync(path.join(out, id), {recursive: true});
    fs.copyFileSync(path.join(dir, file), path.join(out, id, file));
  }
  if (!files.length) missing++;
  lines.push(
    `- ${id} (${license}, ${files.length ? files.map(file => `license/server/${id}/${file}`).join(', ') : 'no licence file in the package'})`
  );
}
fs.mkdirSync(out, {recursive: true});
fs.writeFileSync(path.join(out, '3DPARTY.md'), lines.join('\n') + '\n');
console.info(`npm-licences: ${packages.size} packages, ${missing} without a licence file`);
