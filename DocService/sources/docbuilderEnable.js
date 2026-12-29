/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const config = require('config');

// docbuilder.enable is the key of 9.3.9 and 9.3.10. It still counts, so an upgrade keeps the API on where it was switched on.
const ENABLE_KEYS = ['services.CoAuthoring.server.docbuilderEnable', 'services.CoAuthoring.server.docbuilder.enable'];
const cfgEnable = ENABLE_KEYS.map(key => (config.has(key) ? config.get(key) : false));

/**
 * The Document Builder API runs scripts, so it is off unless an admin switches it on.
 * Only the boolean true switches it on, under either key, in the server config or per tenant.
 * @param {operationContext.Context} ctx
 * @returns {boolean}
 */
function isDocbuilderEnabled(ctx) {
  let enabled = false;
  ENABLE_KEYS.forEach((key, i) => {
    const value = ctx.getCfg(key, cfgEnable[i]);
    if (true === value) {
      enabled = true;
    } else if (false !== value) {
      ctx.logger.warn('%s is %j (%s), only the boolean true switches the Document Builder API on', key, value, typeof value);
    }
  });
  return enabled;
}

module.exports = {isDocbuilderEnabled};
