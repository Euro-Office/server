/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */

'use strict';
const config = require('config');
const express = require('express');
const bodyParser = require('body-parser');
const tenantManager = require('../../../../../Common/sources/tenantManager');
const runtimeConfigManager = require('../../../../../Common/sources/runtimeConfigManager');
const {getScopedConfig, validateScoped} = require('./config.service');
const {validateJWT} = require('../../middleware/auth');
const cookieParser = require('cookie-parser');
const utils = require('../../../../../Common/sources/utils');
const supersetSchema = require('../../../../../Common/config/schemas/config.schema.json');

const router = express.Router();
router.use(cookieParser());

const rawFileParser = bodyParser.raw({
  inflate: true,
  limit: config.get('services.CoAuthoring.server.limits_tempfile_upload'),
  type() {
    return true;
  }
});

router.get('/', validateJWT, async (req, res) => {
  const ctx = req.ctx;
  try {
    ctx.logger.info('config get start');
    const filteredConfig = getScopedConfig(ctx);
    res.setHeader('Content-Type', 'application/json');
    res.json(filteredConfig);
  } catch (error) {
    ctx.logger.error('Config get error:', error);
    res.status(500).json({error: 'Internal server error'});
  } finally {
    ctx.logger.info('config get end');
  }
});

router.get('/schema', validateJWT, async (_req, res) => {
  res.json(supersetSchema);
});

router.patch('/', validateJWT, rawFileParser, async (req, res) => {
  const ctx = req.ctx;
  try {
    ctx.logger.info('config patch start');
    const updateData = JSON.parse(req.body);
    const validationResult = validateScoped(ctx, updateData);
    if (validationResult.errors) {
      ctx.logger.error('Config save error: %j', validationResult.errors);
      return res.status(400).json({
        errors: validationResult.errors,
        errorsText: validationResult.errorsText
      });
    }
    if (tenantManager.isMultitenantMode(ctx) && !tenantManager.isDefaultTenant(ctx)) {
      await tenantManager.setTenantConfig(ctx, validationResult.value);
    } else {
      await runtimeConfigManager.saveConfig(ctx, validationResult.value);
    }
    const filteredConfig = getScopedConfig(ctx);
    const newConfig = await runtimeConfigManager.getConfig(ctx);

    res.status(200).json(utils.deepMergeObjects(filteredConfig, newConfig));
  } catch (error) {
    ctx.logger.error('Configuration save error:', error);
    res.status(500).json({error: 'Internal server error', details: error.message});
  } finally {
    ctx.logger.info('config patch end');
  }
});

/**
 * @param {Object|null} currentConfig
 * @param {string[]} paths - Settings to reset, such as "wopi.enable", or "*" for all
 * @returns {Object} The settings without them. The admin password always stays
 */
function getResetConfig(currentConfig, paths) {
  const passwordHash = currentConfig?.adminPanel?.passwordHash;
  let resetConfig = {};

  if (paths.includes('*')) {
    if (passwordHash) {
      resetConfig.adminPanel = {
        passwordHash
      };
    }
  } else {
    resetConfig = JSON.parse(JSON.stringify(currentConfig));

    paths.forEach(path => {
      if (path && path !== '*') {
        const pathParts = path.split('.');
        let current = resetConfig;

        for (let i = 0; i < pathParts.length - 1; i++) {
          if (current && typeof current === 'object') {
            current = current[pathParts[i]];
          } else {
            current = undefined;
            break;
          }
        }

        if (current && typeof current === 'object') {
          delete current[pathParts[pathParts.length - 1]];
        }
      }
    });

    if (passwordHash) {
      resetConfig.adminPanel = {
        ...resetConfig.adminPanel,
        passwordHash
      };
    }
  }
  return resetConfig;
}

router.post('/reset', validateJWT, rawFileParser, async (req, res) => {
  const ctx = req.ctx;
  try {
    ctx.logger.info('config reset start');

    const {paths} = JSON.parse(req.body);

    if (tenantManager.isMultitenantMode(ctx) && !tenantManager.isDefaultTenant(ctx)) {
      await tenantManager.replaceTenantConfig(ctx, getResetConfig(await runtimeConfigManager.getConfig(ctx), paths));
    } else if (paths.includes('*')) {
      await runtimeConfigManager.replaceConfig(ctx, currentConfig => getResetConfig(currentConfig, paths));
    } else {
      await runtimeConfigManager.updateConfig(ctx, currentConfig => getResetConfig(currentConfig, paths));
    }

    ctx.logger.info('Configuration reset successfully');
    res.status(200).json({message: 'Configuration reset successfully'});
  } catch (error) {
    ctx.logger.error('Configuration reset error:', error);
    res.status(500).json({error: 'Internal server error', details: error.message});
  } finally {
    ctx.logger.info('config reset end');
  }
});

module.exports = router;
