/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {afterAll, describe, expect, test} = require('@jest/globals');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wopi-tests-'));
const templatesDir = path.join(tmpDir, 'templates');
fs.mkdirSync(path.join(templatesDir, 'en-US'), {recursive: true});
['docx', 'xlsx'].forEach(ext => fs.writeFileSync(path.join(templatesDir, 'en-US', `new.${ext}`), ''));
const formatsFile = path.join(tmpDir, 'formats.json');
fs.writeFileSync(
  formatsFile,
  JSON.stringify(['docx', 'dotx', 'xlsx', 'xltx'].map(name => ({name, type: name.startsWith('x') ? 'cell' : 'word', actions: ['view', 'edit']})))
);
process.env.NODE_CONFIG = JSON.stringify({
  services: {CoAuthoring: {server: {newFileTemplate: templatesDir, documentFormatsFile: formatsFile}}}
});

const wopiClient = require('../../DocService/sources/wopiClient');

afterAll(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
const newFileTemplateUtils = require('../../DocService/sources/newFileTemplateUtils');
const wopiUtils = require('../../DocService/sources/wopiUtils');

function createCtx(sendAuthorizationHeader) {
  return {
    userSessionId: 'session',
    getCfg(key, defaultValue) {
      return key === 'wopi.sendAuthorizationHeader' ? sendAuthorizationHeader : defaultValue;
    }
  };
}

describe('fillStandardHeaders', () => {
  test('omits Authorization header when sendAuthorizationHeader is false', async () => {
    const headers = {};
    await wopiUtils.fillStandardHeaders(createCtx(false), headers, 'https://host/wopi/files/1', 'token');
    expect(headers).not.toHaveProperty('Authorization');
    expect(headers).toHaveProperty('X-WOPI-SessionId', 'session');
  });

  test('sends Bearer token when sendAuthorizationHeader is true', async () => {
    const headers = {};
    await wopiUtils.fillStandardHeaders(createCtx(true), headers, 'https://host/wopi/files/1', 'token');
    expect(headers).toHaveProperty('Authorization', 'Bearer token');
  });
});

describe('access_header', () => {
  const {privateKey, publicKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
  const pem = privateKey.export({type: 'pkcs1', format: 'pem'});
  function createKeyCtx() {
    const cfg = {'wopi.sendAuthorizationHeader': true, 'wopi.privateKey': pem, 'wopi.privateKeyOld': pem};
    return {userSessionId: 'session', logger: {debug() {}}, getCfg: (key, defaultValue) => (key in cfg ? cfg[key] : defaultValue)};
  }
  // proof layout of the WOPI spec: length-prefixed token, upper-cased url and timestamp
  function proofData(token, url, timeStamp) {
    const tokenBytes = Buffer.from(token);
    const urlBytes = Buffer.from(url.toUpperCase());
    const buf = Buffer.alloc(4 + tokenBytes.length + 4 + urlBytes.length + 4 + 8);
    let offset = buf.writeUInt32BE(tokenBytes.length, 0);
    offset += tokenBytes.copy(buf, offset);
    offset = buf.writeUInt32BE(urlBytes.length, offset);
    offset += urlBytes.copy(buf, offset);
    offset = buf.writeUInt32BE(8, offset);
    buf.writeBigUInt64BE(BigInt(timeStamp), offset);
    return buf;
  }

  test('parses header lines separated by CR or LF', () => {
    expect(wopiUtils.getAccessHeaders({access_header: 'X-Office-Access-Token: abc\r\nX-Other:  def \rbroken\n'})).toEqual({
      'X-Office-Access-Token': 'abc',
      'X-Other': 'def'
    });
  });

  test('only takes custom X- header names, so WOPI and transport headers stay DocService values', async () => {
    const headers = {'X-WOPI-Override': 'LOCK'};
    const warn = [];
    const ctx = {...createKeyCtx(), logger: {debug() {}, warn: (...args) => warn.push(args)}};
    const accessHeader = [
      'X-Office-Access-Token: abc',
      'Host: evil.example',
      'Cookie: a=b',
      'x-wopi-override: DELETE',
      'X-WOPI-Proof: forged',
      'x-lool-wopi-isautosave: true',
      'X-Bad Name: v',
      'x-office-access-token: dup'
    ].join('\n');
    await wopiUtils.prepareWopiRequest(ctx, 'https://host/wopi/files/1', {access_header: accessHeader}, headers);
    const names = Object.keys(headers).map(name => name.toLowerCase());
    expect(names).not.toEqual(expect.arrayContaining(['host']));
    expect(names).not.toContain('cookie');
    expect(names).not.toContain('x-lool-wopi-isautosave');
    expect(names.filter(name => 'x-wopi-override' === name)).toHaveLength(1);
    expect(names.filter(name => 'x-wopi-proof' === name)).toHaveLength(1);
    expect(headers['X-WOPI-Override']).toBe('LOCK');
    expect(headers['X-WOPI-Proof']).not.toBe('forged');
    expect(headers['X-Office-Access-Token']).toBe('abc');
    expect(names.filter(name => 'x-office-access-token' === name)).toHaveLength(1);
    expect(warn.map(args => args[1])).toEqual([
      'Host',
      'Cookie',
      'x-wopi-override',
      'X-WOPI-Proof',
      'x-lool-wopi-isautosave',
      'X-Bad Name',
      'x-office-access-token'
    ]);
    expect(JSON.stringify(warn)).not.toMatch(/evil|forged|DELETE/);
  });

  test('a host that sends no allowed header has no credential', () => {
    expect(wopiUtils.hasCredential({access_header: 'Host: evil.example'})).toBe(false);
    expect(wopiUtils.hasCredential({access_header: 'X-Office-Access-Token: abc'})).toBe(true);
  });

  test('a posted access_token wins over access_header', async () => {
    const headers = {};
    const auth = {access_token: 'tok', access_header: 'X-Office-Access-Token: abc'};
    const uri = await wopiUtils.prepareWopiRequest(createKeyCtx(), 'https://host/wopi/files/1', auth, headers);
    expect(uri).toBe('https://host/wopi/files/1?access_token=tok');
    expect(headers).not.toHaveProperty('X-Office-Access-Token');
    expect(headers).toHaveProperty('Authorization', 'Bearer tok');
  });

  test('sends the token as header, keeps it out of the url and signs the proof over the first header value', async () => {
    const headers = {'X-WOPI-Override': 'LOCK'};
    const url = 'https://host/wopi/files/1';
    const auth = {access_token: '', access_header: 'X-Office-Access-Token: abc\nX-Second: other'};
    const uri = await wopiUtils.prepareWopiRequest(createKeyCtx(), url, auth, headers);
    expect(uri).toBe(url);
    expect(headers).toMatchObject({'X-WOPI-Override': 'LOCK', 'X-Office-Access-Token': 'abc', 'X-Second': 'other'});
    expect(headers).not.toHaveProperty('Authorization');
    const signature = Buffer.from(headers['X-WOPI-Proof'], 'base64');
    expect(crypto.verify('RSA-SHA256', proofData('abc', url, headers['X-WOPI-TimeStamp']), publicKey, signature)).toBe(true);
  });

  test('survives the JSON round trip of the stored user callback', async () => {
    const userAuth = {wopiSrc: 'https://host/wopi/files/1', access_token: '', access_header: 'X-Office-Access-Token: abc'};
    const wopiParams = wopiClient.parseWopiCallback(createKeyCtx(), JSON.stringify(userAuth));
    const {url, headers, access_header} = await wopiUtils.getWopiFileUrl(createKeyCtx(), undefined, wopiParams.userAuth);
    expect(url).toBe('https://host/wopi/files/1/contents');
    expect(headers).toHaveProperty('X-Office-Access-Token', 'abc');
    expect(access_header).toBe(userAuth.access_header);
  });
});

describe('newFileTemplateUtils', () => {
  test('maps template extensions to the created document extension', () => {
    expect(newFileTemplateUtils.getNewFileCreatedExt('dotx')).toBe('docx');
    expect(newFileTemplateUtils.getNewFileCreatedExt('XLTX')).toBe('xlsx');
    expect(newFileTemplateUtils.getNewFileCreatedExt('potx')).toBe('pptx');
    expect(newFileTemplateUtils.getNewFileCreatedExt('docx')).toBeUndefined();
  });

  test('uses the created document template for template extensions', () => {
    expect(newFileTemplateUtils.getNewFileTemplateExt('dotx')).toBe('docx');
    expect(newFileTemplateUtils.getNewFileTemplateExt('pptx')).toBe('pptx');
  });
});

describe('discovery', () => {
  test('advertises editnew with newext for template formats', async () => {
    const xml = await new Promise((resolve, reject) => {
      const req = {headers: {host: 'ds.example'}, protocol: 'https', query: {}, get: name => req.headers[name.toLowerCase()]};
      const res = {setHeader() {}, send: resolve, sendStatus: status => reject(new Error(`status ${status}`))};
      wopiClient.discovery(req, res);
    });
    expect(xml).toMatch(/<action name="editnew" ext="dotx" requires="locks,update" newext="docx"/);
    expect(xml).toMatch(/<action name="editnew" ext="xltx" requires="locks,update" newext="xlsx"/);
    expect(xml).toMatch(/<action name="editnew" ext="docx" requires="locks,update" urlsrc=/);
    expect(xml).not.toMatch(/undefined/);
    expect(xml).toMatch(/<wopi-discovery accessHeader="true">/);
  });
});
