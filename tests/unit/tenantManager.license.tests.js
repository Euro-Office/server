/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

'use strict';

// In multitenant mode every tenant except the default one used to need a "multitenancy" server
// license plus its own license file, and was otherwise sent a license of type Error, which the
// editors show as an expired license and refuse to edit with.
require('../env-setup');

const assert = require('node:assert/strict');
const {afterAll, beforeAll, describe, test} = require('@jest/globals');

// operationContext before tenantManager, as the server loads them: the two require each other.
const operationContext = require('../../Common/sources/operationContext');
const tenantManager = require('../../Common/sources/tenantManager');
const license = require('../../Common/sources/license');
const constants = require('../../Common/sources/constants');

function contextFor(tenant) {
  const ctx = new operationContext.Context();
  ctx.init(tenant, 'docId', 'userId');
  return ctx;
}

describe('tenant license', () => {
  let serverLicense;
  let wasMultitenantMode;

  beforeAll(async () => {
    const [data, original] = await license.readLicense();
    serverLicense = data;
    tenantManager.setDefLicense(data, original);
    wasMultitenantMode = tenantManager.isMultitenantMode();
    tenantManager.setMultitenantMode(true);
  });

  afterAll(() => {
    tenantManager.setMultitenantMode(wasMultitenantMode);
  });

  test('gives a non-default tenant the server license', async () => {
    const [licenseInfo] = await tenantManager.getTenantLicense(contextFor('tenant.example.com'));

    assert.equal(licenseInfo, serverLicense);
    assert.equal(licenseInfo.type, constants.LICENSE_RESULT.Success);
  });

  test('gives the default tenant the server license', async () => {
    const [licenseInfo] = await tenantManager.getTenantLicense(contextFor(tenantManager.getDefautTenant()));

    assert.equal(licenseInfo, serverLicense);
  });
});
