// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {afterAll, beforeAll, describe, expect, jest, test} = require('@jest/globals');
const http = require('http');
const https = require('https');
const net = require('net');
const utils = require('../../Common/sources/utils');

// The Authorization header is kept only for default ports, which a test cannot listen on. So every http: hop is sent
// to one local server and every https: hop to another (plain HTTP too), whatever host and port the URL names.
const seen = [];
let httpServer;
let httpsServer;

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function close(server) {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
}

function connectTo(server) {
  return () => net.createConnection({host: '127.0.0.1', port: server.address().port});
}

function redirectTo(req, res) {
  const location = new URL(req.url, 'http://local').searchParams.get('to');
  if (location) {
    req.resume();
    res.writeHead('POST' === req.method ? 307 : 302, {Location: location});
    res.end();
    return true;
  }
  return false;
}

function record(req, res) {
  if (redirectTo(req, res)) {
    return;
  }
  req.resume();
  req.on('end', () => {
    seen.push({host: req.headers.host, method: req.method, authorization: req.headers.authorization});
    res.writeHead(200, {'Content-Type': 'text/plain'});
    res.end('ok');
  });
}

const ctx = {
  getCfg(key, defaultValue) {
    switch (key) {
      case 'services.CoAuthoring.requestDefaults':
        return {headers: {'User-Agent': 'Node.js/6.13'}};
      case 'services.CoAuthoring.token.outbox.header':
        return 'Authorization';
      case 'services.CoAuthoring.token.outbox.prefix':
        return 'Bearer ';
      case 'externalRequest.action':
        return {allow: true, blockPrivateIP: false, proxyUrl: '', proxyUser: {username: '', password: ''}, proxyHeaders: {}};
      case 'externalRequest.directIfIn':
        return {allowList: [], jwtToken: true};
      default:
        return defaultValue;
    }
  },
  logger: {debug() {}, warn() {}}
};

beforeAll(async () => {
  httpServer = await listen(record);
  httpsServer = await listen(record);
  jest.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(connectTo(httpServer));
  jest.spyOn(https.Agent.prototype, 'createConnection').mockImplementation(connectTo(httpsServer));
});

afterAll(async () => {
  jest.restoreAllMocks();
  await Promise.all([close(httpServer), close(httpsServer)]);
});

async function authorizationAfterRedirect(method, from, to) {
  seen.length = 0;
  const uri = `${from}?to=${encodeURIComponent(to)}`;
  if ('POST' === method) {
    await utils.postRequestPromise(ctx, uri, {data: '{}', authorization: 'token'});
  } else {
    await utils.downloadUrlPromise(ctx, uri, {authorization: 'token'});
  }
  expect(seen).toHaveLength(1);
  expect(seen[0].host).toBe(new URL(to).host);
  return seen[0].authorization;
}

describe('Authorization header on a redirect', () => {
  test.each([
    ['GET', 'http://docs.test/file', 'https://docs.test/file'],
    ['POST', 'http://docs.test/callback', 'https://docs.test/callback'],
    ['GET', 'http://docs.test:80/file', 'https://docs.test:443/file']
  ])('is kept on %s %s -> %s', async (method, from, to) => {
    expect(await authorizationAfterRedirect(method, from, to)).toBe('Bearer token');
  });

  test.each([
    ['GET', 'https://docs.test/file', 'http://docs.test/file'],
    ['GET', 'http://docs.test/file', 'https://other.test/file'],
    ['GET', 'http://docs.test/file', 'https://sub.docs.test/file'],
    ['GET', 'http://docs.test:8080/file', 'https://docs.test:8443/file'],
    ['GET', 'http://docs.test/file', 'https://docs.test:8443/file'],
    ['POST', 'http://docs.test/callback', 'https://other.test/callback']
  ])('is dropped on %s %s -> %s', async (method, from, to) => {
    expect(await authorizationAfterRedirect(method, from, to)).toBeUndefined();
  });
});
