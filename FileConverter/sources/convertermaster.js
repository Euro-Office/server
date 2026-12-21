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

require('./../../Common/sources/reporters').init('converter');
const cluster = require('cluster');
const moduleReloader = require('./../../Common/sources/moduleReloader');
const config = moduleReloader.requireConfigWithRuntime();
const logger = require('./../../Common/sources/logger');
const operationContext = require('./../../Common/sources/operationContext');
const runtimeConfigManager = require('./../../Common/sources/runtimeConfigManager');
const metrics = require('./../../Common/sources/metrics');

if (cluster.isMaster) {
  const os = require('os');

  const cfgMaxProcessCount = config.get('FileConverter.converter.maxprocesscount');
  const cfgWorkerCount = config.has('FileConverter.converter.workercount') ? config.get('FileConverter.converter.workercount') : null;

  let workersCount = 0;
  const updateWorkersCount = function () {
    // An explicit count is independent of CPU availability and the legacy multiplier.
    if (Number.isSafeInteger(cfgWorkerCount) && cfgWorkerCount > 0) {
      workersCount = cfgWorkerCount;
      return;
    }
    if (cfgWorkerCount != null) {
      operationContext.global.logger.warn('Invalid FileConverter.converter.workercount: %s; using automatic worker count', cfgWorkerCount);
    }
    const numCPUs = os.cpus().length;
    const availableParallelism = os.availableParallelism?.();
    operationContext.global.logger.warn('num of CPUs: %d; availableParallelism: %s', numCPUs, availableParallelism);
    workersCount = Math.ceil((availableParallelism || numCPUs) * cfgMaxProcessCount);
  };
  const updateWorkers = () => {
    let i;
    const arrKeyWorkers = Object.keys(cluster.workers);
    if (arrKeyWorkers.length < workersCount) {
      for (i = arrKeyWorkers.length; i < workersCount; ++i) {
        const newWorker = cluster.fork();
        operationContext.global.logger.warn('worker %s started.', newWorker.process.pid);
      }
    } else {
      for (i = workersCount; i < arrKeyWorkers.length; ++i) {
        const killWorker = cluster.workers[arrKeyWorkers[i]];
        if (killWorker) {
          killWorker.kill();
        }
      }
    }
  };
  cluster.on('exit', (worker, code, signal) => {
    operationContext.global.logger.warn('worker %s died (code = %s; signal = %s).', worker.process.pid, code, signal);
    updateWorkers();
  });

  updateWorkersCount();
  operationContext.global.logger.warn('update cluster with %s workers', workersCount);
  updateWorkers();

  // /etc/.../default.json is a conffile on deb: a locally modified copy keeps lacking this key after upgrades
  const cfgMetricsPort = config.has('FileConverter.converter.metricsPort') ? config.get('FileConverter.converter.metricsPort') : 0;
  if (cfgMetricsPort) {
    metrics.startClusterMetricsServer(cfgMetricsPort).on('error', err => {
      operationContext.global.logger.warn('converter metrics server error: %s', err.message);
    });
  }
} else {
  const converter = require('./converter');
  converter.setWorkerMetrics(metrics.registerConverterWorker(String(cluster.worker.id)));
  converter.run();
  //Initialize watch here to avoid circular import with operationContext
  runtimeConfigManager.initRuntimeConfigWatcher(operationContext.global).catch(err => {
    operationContext.global.logger.warn('initRuntimeConfigWatcher error:', err);
  });
}

process.on('uncaughtException', err => {
  operationContext.global.logger.error('uncaughtException:', err);
  logger.shutdown(() => {
    process.exit(1);
  });
});

//after all required modules in all files
moduleReloader.finalizeConfigWithRuntime();
