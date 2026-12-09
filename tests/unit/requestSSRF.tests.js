/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */

const GOOD_HOST = '127.0.0.1';
const BAD_HOST = '127.0.0.2';

const GOOD_PORT = 4668;
const GOOD_PORT_REDIRECT = 4667;
const BAD_PORT = 4669;

process.env['NODE_CONFIG'] = JSON.stringify({
  services: {
    CoAuthoring: {
      'request-filtering-agent': {
        allowPrivateIPAddress: false,
        allowMetaIPAddress: false,
        allowIPAddressList: [GOOD_HOST]
      }
    }
  }
});

// Required modules
const {describe, expect, beforeAll, afterAll, it} = require('@jest/globals');
const http = require('http');

const operationContext = require('../../Common/sources/operationContext');
const utils = require('../../Common/sources/utils');

// Common test parameters
const commonTestParams = {
  uri: `http://${GOOD_HOST}:${GOOD_PORT}`,
  timeout: 5000,
  limit: 1024 * 1024, // 1MB
  authorization: 'Bearer token123',
  filterPrivate: true,
  headers: {Accept: 'application/json'}
};
const ctx = operationContext.global;

describe('Server-Side Request Forgery (SSRF)', () => {
  let goodServer, goodServerRedirect, badServer;

  beforeAll(() => {
    goodServer = http
      .createServer((req, res) => {
        res.write('good');
        res.end();
      })
      .listen(GOOD_PORT);

    goodServerRedirect = http
      .createServer((req, res) => {
        console.log(`Received request for: ${req.url}`);

        // Set redirect status code (301 for permanent redirect, 302 for temporary)
        res.statusCode = 302;

        // Set the Location header to the redirect destination
        res.setHeader('Location', `http://${BAD_HOST}:${BAD_PORT}`);

        // You can add other headers if needed
        res.setHeader('Content-Type', 'text/plain');

        // Send a brief message in the body (optional)
        res.end(`Redirecting to http://${BAD_HOST}:${BAD_PORT}`);
      })
      .listen(GOOD_PORT_REDIRECT);

    badServer = http
      .createServer((req, res) => {
        res.write('bad');
        res.end();
      })
      .listen(BAD_PORT);
  });

  afterAll(() => {
    goodServer.close();
    goodServerRedirect.close();
    badServer.close();
  });

  it('should fetch', async () => {
    const result = await utils.downloadUrlPromise(ctx, `http://${GOOD_HOST}:${GOOD_PORT}`, {
      timeout: commonTestParams.timeout,
      limit: commonTestParams.limit
    });

    expect(result.body.toString()).toBe('good');
  });

  it('should not fetch: denied ip', async () => {
    await expect(
      utils.downloadUrlPromise(ctx, `http://${BAD_HOST}:${BAD_PORT}`, {timeout: commonTestParams.timeout, limit: commonTestParams.limit})
    ).rejects.toThrow();
  });

  describe('redirect from an allowList origin', () => {
    // Context whose externalRequest settings are overridden, the rest comes from the global config
    function createCtx(directIfIn, action) {
      const directCtx = Object.create(ctx);
      directCtx.getCfg = (property, defaultValue) => {
        if (property === 'externalRequest.directIfIn') {
          return {jwtToken: false, ...directIfIn};
        }
        if (property === 'externalRequest.action') {
          return {...ctx.getCfg(property, defaultValue), ...action};
        }
        return ctx.getCfg(property, defaultValue);
      };
      return directCtx;
    }
    const redirectUrl = `http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}/`;

    it('should not fetch: redirect to denied ip outside the allowList', async () => {
      const directCtx = createCtx({allowList: [`http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`]});
      // Refused by the filtering agent, not by an unreachable host
      await expect(
        utils.downloadUrlPromise(directCtx, redirectUrl, commonTestParams.timeout, commonTestParams.limit, null, false, null)
      ).rejects.toThrow('is not allowed');
    });

    it('should not fetch: redirect outside the allowList when external requests are not allowed', async () => {
      const directCtx = createCtx({allowList: [`http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`]}, {allow: false, blockPrivateIP: false});
      await expect(
        utils.downloadUrlPromise(directCtx, redirectUrl, commonTestParams.timeout, commonTestParams.limit, null, false, null)
      ).rejects.toThrow('Block external request');
    });

    it('should not fetch: redirect outside the allowList when the caller has its own redirect handler', async () => {
      const directCtx = createCtx({allowList: [`http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`]}, {allow: false, blockPrivateIP: false});
      const hops = [];
      await expect(
        utils.downloadUrlPromise(directCtx, redirectUrl, {
          timeout: commonTestParams.timeout,
          limit: commonTestParams.limit,
          beforeRedirect: redirectOptions => hops.push(redirectOptions.href)
        })
      ).rejects.toThrow('Block external request');
      // the caller's handler still sees the hop before the direct-request check refuses it
      expect(hops).toEqual([`http://${BAD_HOST}:${BAD_PORT}/`]);
    });

    it('should not fetch: redirect outside the allowList when a proxy is configured', async () => {
      const directCtx = createCtx(
        {allowList: [`http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`]},
        {blockPrivateIP: false, proxyUrl: `http://${GOOD_HOST}:${GOOD_PORT}`}
      );
      await expect(
        utils.downloadUrlPromise(directCtx, redirectUrl, commonTestParams.timeout, commonTestParams.limit, null, false, null)
      ).rejects.toThrow('needs the proxy');
    });

    it('should fetch: redirect to another allowList origin', async () => {
      const directCtx = createCtx({allowList: [`http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`, `http://${BAD_HOST}:${BAD_PORT}`]});
      const result = await utils.downloadUrlPromise(directCtx, redirectUrl, commonTestParams.timeout, commonTestParams.limit, null, false, null);
      expect(result.body.toString()).toBe('bad');
    });
  });

  it('should not fetch: redirect to denied ip', async () => {
    await expect(
      utils.downloadUrlPromise(ctx, `http://${GOOD_HOST}:${GOOD_PORT_REDIRECT}`, {timeout: commonTestParams.timeout, limit: commonTestParams.limit})
    ).rejects.toThrow();
  });
});
