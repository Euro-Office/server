/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * This program is a free software product. You can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License (AGPL)
 * version 3 as published by the Free Software Foundation, together with the
 * additional terms provided in the LICENSE file.
 *
 * This program is distributed WITHOUT ANY WARRANTY; without even the implied
 * warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. For
 * details, see the GNU AGPL at: https://www.gnu.org/licenses/agpl-3.0.html
 *
 * You can contact Ascensio System SIA by email at info@onlyoffice.com
 * or by postal mail at 20A-6 Ernesta Birznieka-Upisha Street, Riga,
 * LV-1050, Latvia, European Union.
 *
 * The interactive user interfaces in modified versions of the Program
 * are required to display Appropriate Legal Notices in accordance with
 * Section 5 of the GNU AGPL version 3.
 *
 * No trademark rights are granted under this License.
 *
 * All non-code elements of the Product, including illustrations,
 * icon sets, and technical writing content, are licensed under the
 * Creative Commons Attribution-ShareAlike 4.0 International License:
 * https://creativecommons.org/licenses/by-sa/4.0/legalcode
 *
 * This license applies only to such non-code elements and does not
 * modify or replace the licensing terms applicable to the Program's
 * source code, which remains licensed under the GNU Affero General
 * Public License v3.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * SPDX-FileCopyrightText: Euro-Office contributors
 * Modified by Euro-Office contributors, see MODIFICATIONS.txt
 */

'use strict';

const fs = require('fs/promises');
const path = require('path');
const config = require('config');
const NodeCache = require('node-cache');
const operationContext = require('./operationContext');
const utils = require('./utils');
const logger = require('./logger');

const cfgRuntimeConfig = config.get('runtimeConfig');
const configFilePath = cfgRuntimeConfig.filePath;
const configFileName = configFilePath ? path.basename(configFilePath) : '';

// Initialize cache with TTL and check for expired keys every minute
const nodeCache = new NodeCache(cfgRuntimeConfig.cache);

// Debounce timer to wait for file write completion
let reloadTimer = null;
let runtimeConfigWatcher = null;
let runtimeConfigWatcherClosed = false;
let runtimeConfigWatcherGeneration = 0;
const RELOAD_DEBOUNCE_MS = 200;

// Changes when the cache is set or cleared after a change of the file, so that a slow read from
// before that does not bring old settings back.
let cacheVersion = 0;

/**
 * Get runtime configuration for the current context
 * @param {operationContext} ctx - Operation context
 * @returns {Object} Runtime configuration object
 */
async function getConfigFromFile(ctx) {
  if (!configFilePath) {
    return null;
  }
  try {
    const configData = await fs.readFile(configFilePath, 'utf8');
    return JSON.parse(configData);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      ctx.logger.error('getConfigFromFile error:', err);
    }
    return null;
  }
}

/**
 * Get cached configuration for the current context
 * @param {operationContext} ctx - Operation context
 * @returns {Object} Cached configuration object
 */
async function getConfig(ctx) {
  let config = nodeCache.get(configFileName);
  if (undefined === config) {
    const version = cacheVersion;
    config = await getConfigFromFile(ctx);
    if (version !== cacheVersion) {
      // The file was changed while it was read
      return getConfig(ctx);
    }
    nodeCache.set(configFileName, config);
  }
  return config;
}

// The last change of the file. Changes run one after the other, so that none is based on settings
// that another one is about to replace.
let lastChange = Promise.resolve();

/**
 * Write the runtime configuration. The cache only changes when the file was written.
 * @param {function(): Promise<Object>} getNewConfig - Runs when all earlier changes are done
 * @returns {Promise<Object>} Written configuration object
 */
function writeConfig(getNewConfig) {
  const change = lastChange.then(async () => {
    if (!configFilePath) {
      throw new Error('runtimeConfig.filePath is not specified');
    }
    await fs.mkdir(path.dirname(configFilePath), {recursive: true});
    const newConfig = await getNewConfig();
    await fs.writeFile(configFilePath, JSON.stringify(newConfig, null, 2), 'utf8');
    cacheVersion++;
    nodeCache.set(configFileName, newConfig);
    return newConfig;
  });
  lastChange = change.catch(() => {});
  return change;
}

/**
 * An error for settings in the file that a change would lose or would get lost in.
 * @param {string} problem
 * @returns {Error}
 */
function invalidConfig(problem) {
  return Object.assign(new Error(`${configFilePath} was not changed: ${problem}`), {code: 'INVALID_CONFIG'});
}

/**
 * deepMergeObjects() leaves out an object where there is another value, such as a string.
 * @param {Object} config - Settings in the file
 * @param {Object} change - Settings to merge into them
 * @param {string} parent - Name of the settings
 * @throws {Error} If a part of the change would be left out
 */
function checkMerge(config, change, parent = '') {
  for (const [key, value] of Object.entries(change)) {
    if (!utils.isObject(value) || !config[key]) continue;
    if (!utils.isObject(config[key])) {
      throw invalidConfig(`${parent}${key} is not an object`);
    }
    checkMerge(config[key], value, `${parent}${key}.`);
  }
}

/**
 * Read the settings that a change is based on.
 * @returns {Promise<Object>} Empty without a file
 * @throws {Error} If there is a file that cannot be read: saving would lose all settings in it
 */
async function readConfigToChange() {
  let configData;
  try {
    configData = await fs.readFile(configFilePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {};
    }
    throw err;
  }
  let config;
  try {
    config = JSON.parse(configData);
  } catch (err) {
    throw invalidConfig(`it is not valid JSON, ${err.message}`);
  }
  if (!utils.isObject(config)) {
    throw invalidConfig('it is not an object');
  }
  return config;
}

/**
 * Save runtime configuration for the current context
 * @param {operationContext} _ctx - Operation context
 * @param {Object} config - Configuration data to save
 * @returns {Object} Saved configuration object
 */
async function saveConfig(_ctx, config) {
  return writeConfig(async () => {
    const current = await readConfigToChange();
    checkMerge(current, config);
    return utils.deepMergeObjects(current, config);
  });
}

/**
 * Change runtime configuration with a function, for changes that saveConfig() cannot merge
 * @param {operationContext} _ctx - Operation context
 * @param {function(Object): Object} change - Gets the settings in the file and returns the new ones
 * @returns {Object} Changed configuration object
 */
async function updateConfig(_ctx, change) {
  return writeConfig(async () => change(await readConfigToChange()));
}

/**
 * Replace runtime configuration completely (no merging), also if the file cannot be read
 * @param {operationContext} ctx - Operation context
 * @param {function(Object|null): Object} getNewConfig - Gets the settings in the file, null if they cannot be read
 * @returns {Object} Replaced configuration object
 */
async function replaceConfig(ctx, getNewConfig) {
  return writeConfig(async () => getNewConfig(await getConfigFromFile(ctx)));
}

/**
 * Handle config file change event from fs.watch or fs.watchFile
 * Debounces multiple events to prevent excessive reloads during file write
 * @param {string|fs.Stats} eventTypeOrCurrent - Event type for fs.watch or current stats for fs.watchFile
 * @param {string|fs.Stats} filenameOrPrevious - Filename for fs.watch or previous stats for fs.watchFile
 */
function handleConfigFileChange(eventTypeOrCurrent, filenameOrPrevious) {
  if (runtimeConfigWatcherClosed) {
    return;
  }
  try {
    let shouldReload = false;

    if (typeof eventTypeOrCurrent === 'object' && eventTypeOrCurrent.isFile) {
      // fs.watchFile callback: (current, previous)
      shouldReload = eventTypeOrCurrent.mtime !== filenameOrPrevious.mtime;
    } else {
      // fs.watch callback: (eventType, filename)
      shouldReload = configFileName === filenameOrPrevious;
    }

    if (shouldReload) {
      // Clear timer and wait for file write to complete
      if (reloadTimer) {
        clearTimeout(reloadTimer);
      }

      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        cacheVersion++;
        nodeCache.del(configFileName);
        operationContext.global.logger.info(`handleConfigFileChange reloading config: ${configFileName}`);

        operationContext.global.cleanRuntimeConfigCache();
        getConfig(operationContext.global)
          .then(config => {
            logger.configureLogger(config?.log?.options);
          })
          .catch(err => {
            operationContext.global.logger.error(`handleConfigFileChange reload error: ${err.message}`);
          });
      }, RELOAD_DEBOUNCE_MS);
    }
  } catch (err) {
    operationContext.global.logger.error(`handleConfigFileChange error: ${err.message}`);
  }
}

/**
 * Initialize the configuration directory watcher
 */
async function initRuntimeConfigWatcher(ctx) {
  if (runtimeConfigWatcher) {
    closeRuntimeConfigWatcher();
  }
  runtimeConfigWatcherClosed = false;
  const generation = ++runtimeConfigWatcherGeneration;
  if (!configFilePath) {
    ctx.logger.info(`runtimeConfig.filePath is not specified`);
    return;
  }
  const configDir = path.dirname(configFilePath);
  const watcher = await utils.watchWithFallback(ctx, configDir, configFilePath, handleConfigFileChange);
  if (runtimeConfigWatcherClosed || generation !== runtimeConfigWatcherGeneration) {
    watcher?.close?.();
    return;
  }
  runtimeConfigWatcher = watcher;
}

function closeRuntimeConfigWatcher() {
  runtimeConfigWatcherGeneration++;
  runtimeConfigWatcherClosed = true;
  if (reloadTimer) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
  runtimeConfigWatcher?.close?.();
  runtimeConfigWatcher = null;
}
module.exports = {
  closeRuntimeConfigWatcher,
  initRuntimeConfigWatcher,
  getConfig,
  saveConfig,
  updateConfig,
  replaceConfig
};
