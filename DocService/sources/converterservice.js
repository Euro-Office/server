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

const path = require('path');
const co = require('co');
const mime = require('mime');
const taskResult = require('./taskresult');
const utils = require('./../../Common/sources/utils');
const constants = require('./../../Common/sources/constants');
const commonDefines = require('./../../Common/sources/commondefines');
const docsCoServer = require('./DocsCoServer');
const jwtService = require('./jwtService');
const canvasService = require('./canvasservice');
const wopiClient = require('./wopiClient');
const storage = require('./../../Common/sources/storage/storage-base');
const formatChecker = require('./../../Common/sources/formatchecker');
const statsDClient = require('./../../Common/sources/statsdclient');
const storageBase = require('./../../Common/sources/storage/storage-base');
const operationContext = require('./../../Common/sources/operationContext');
const sqlBase = require('./databaseConnectors/baseConnector');
const utilsDocService = require('./utilsDocService');

const CONVERT_ASYNC_DELAY = 1000;

const clientStatsD = statsDClient.getClient();

function getDelimiter(filetype, outputtype, external) {
  const defaults = {
    tsv: commonDefines.c_oAscCsvDelimiter.Tab,
    scsv: commonDefines.c_oAscCsvDelimiter.Semicolon
  };
  return external || defaults[filetype] || defaults[outputtype] || commonDefines.c_oAscCsvDelimiter.Comma;
}

function* getConvertStatus(ctx, docId, encryptedUserPassword, selectRes, opt_checkPassword) {
  const status = new commonDefines.ConvertStatus(constants.NO_ERROR);
  if (selectRes.length > 0) {
    const row = selectRes[0];
    const password = opt_checkPassword && sqlBase.DocumentPassword.prototype.getCurPassword(ctx, row.password);
    switch (row.status) {
      case commonDefines.FileStatus.Ok:
        if (password) {
          let isCorrectPassword;
          if (encryptedUserPassword) {
            const decryptedPassword = yield utils.decryptPassword(ctx, password);
            const userPassword = yield utils.decryptPassword(ctx, encryptedUserPassword);
            isCorrectPassword = decryptedPassword === userPassword;
          }
          if (isCorrectPassword) {
            ctx.logger.debug('getConvertStatus password match');
            status.end = true;
          } else {
            ctx.logger.debug('getConvertStatus password mismatch');
            status.err = constants.CONVERT_PASSWORD;
          }
        } else {
          status.end = true;
        }
        break;
      case commonDefines.FileStatus.Err:
        status.err = row.status_info;
        break;
      case commonDefines.FileStatus.ErrToReload:
      case commonDefines.FileStatus.NeedPassword:
        status.err = row.status_info;
        yield canvasService.cleanupErrToReload(ctx, docId);
        break;
      case commonDefines.FileStatus.NeedParams:
      case commonDefines.FileStatus.SaveVersion:
      case commonDefines.FileStatus.UpdateVersion:
        status.err = constants.UNKNOWN;
        break;
    }
    const lastOpenDate = row.last_open_date;
    if (new Date().getTime() - lastOpenDate.getTime() > utils.getConvertionTimeout(ctx)) {
      status.err = constants.CONVERT_TIMEOUT;
    }
  } else {
    status.err = constants.UNKNOWN;
  }
  return status;
}
function* getConvertPath(ctx, docId, fileTo, formatTo) {
  if (constants.AVS_OFFICESTUDIO_FILE_OTHER_OOXML === formatTo || constants.AVS_OFFICESTUDIO_FILE_OTHER_ODF === formatTo) {
    const list = yield storage.listObjects(ctx, docId);
    const baseName = path.basename(fileTo, path.extname(fileTo));
    for (let i = 0; i < list.length; ++i) {
      if (path.basename(list[i], path.extname(list[i])) === baseName) {
        return list[i];
      }
    }
  }
  return docId + '/' + fileTo;
}
function* getConvertUrl(ctx, baseUrl, fileToPath, title) {
  if (title) {
    title = path.basename(title, path.extname(title)) + path.extname(fileToPath);
  }
  return yield storage.getSignedUrl(ctx, baseUrl, fileToPath, commonDefines.c_oAscUrlTypes.Temporary, title);
}
function* convertByCmd(ctx, cmd, async, opt_fileTo, opt_taskCreated, opt_priority, opt_expiration, opt_queue, opt_checkPassword) {
  const docId = cmd.getDocId();
  let startDate = null;
  if (clientStatsD) {
    startDate = new Date();
  }
  ctx.logger.debug('Start convert request');

  let bCreate = !!opt_taskCreated;
  if (!opt_taskCreated) {
    const task = new taskResult.TaskResultData();
    task.tenant = ctx.tenant;
    task.key = docId;
    task.status = commonDefines.FileStatus.WaitQueue;
    task.statusInfo = Math.floor(Date.now() / 60000); //minutes

    const upsertRes = yield taskResult.upsert(ctx, task);
    bCreate = upsertRes.isInsert;
  }
  let selectRes;
  let status;
  if (!bCreate) {
    selectRes = yield taskResult.select(ctx, docId);
    status = yield* getConvertStatus(ctx, cmd.getDocId(), cmd.getPassword(), selectRes, opt_checkPassword);
  }
  if (bCreate || commonDefines.FileStatus.None === selectRes?.[0]?.status) {
    const queueData = new commonDefines.TaskQueueData();
    queueData.setCtx(ctx);
    queueData.setCmd(cmd);
    if (opt_fileTo) {
      queueData.setToFile(opt_fileTo);
    }
    queueData.setFromOrigin(true);
    const priority = null != opt_priority ? opt_priority : constants.QUEUE_PRIORITY_LOW;
    yield* docsCoServer.addTask(queueData, priority, opt_queue, opt_expiration);
    status = new commonDefines.ConvertStatus(constants.NO_ERROR);
  }
  //wait
  if (!async) {
    let waitTime = 0;
    while (true) {
      if (status.end || constants.NO_ERROR != status.err) {
        break;
      }
      yield utils.sleep(CONVERT_ASYNC_DELAY);
      selectRes = yield taskResult.select(ctx, docId);
      status = yield* getConvertStatus(ctx, cmd.getDocId(), cmd.getPassword(), selectRes, opt_checkPassword);
      waitTime += CONVERT_ASYNC_DELAY;
      if (waitTime > utils.getConvertionTimeout(ctx)) {
        status.err = constants.CONVERT_TIMEOUT;
      }
    }
  }
  ctx.logger.debug('End convert request end %s status %s', status.end, status.err);
  if (clientStatsD) {
    clientStatsD.timing('coauth.convertservice', new Date() - startDate);
  }
  return status;
}

async function convertFromChanges(
  ctx,
  docId,
  baseUrl,
  forceSave,
  externalChangeInfo,
  opt_userdata,
  opt_formdata,
  opt_userConnectionId,
  opt_userConnectionDocId,
  opt_responseKey,
  opt_priority,
  opt_expiration,
  opt_queue,
  opt_redisKey,
  opt_initShardKey,
  opt_jsonParams
) {
  const cmd = new commonDefines.InputCommand();
  cmd.setCommand('sfcm');
  cmd.setDocId(docId);
  cmd.setOutputFormat(constants.AVS_OFFICESTUDIO_FILE_OTHER_OOXML);
  cmd.setEmbeddedFonts(false);
  cmd.setCodepage(commonDefines.c_oAscCodePageUtf8);
  cmd.setDelimiter(commonDefines.c_oAscCsvDelimiter.Comma);
  cmd.setForceSave(forceSave);
  cmd.setExternalChangeInfo(externalChangeInfo);
  if (externalChangeInfo.lang) {
    //todo lang and region are different
    cmd.setLCID(utilsDocService.localeToLCID(externalChangeInfo.lang));
  }
  if (opt_userdata) {
    cmd.setUserData(opt_userdata);
  }
  if (opt_formdata) {
    //todo put file to storage
    cmd.setFormData(opt_formdata);
  }
  if (opt_userConnectionId) {
    cmd.setUserConnectionId(opt_userConnectionId);
  }
  if (opt_userConnectionDocId) {
    cmd.setUserConnectionDocId(opt_userConnectionDocId);
  }
  if (opt_responseKey) {
    cmd.setResponseKey(opt_responseKey);
  }
  if (opt_redisKey) {
    cmd.setRedisKey(opt_redisKey);
  }
  if (opt_jsonParams) {
    cmd.appendJsonParams(opt_jsonParams);
  }

  const commandSfctByCmdRes = await canvasService.commandSfctByCmd(ctx, cmd, opt_priority, opt_expiration, opt_queue, opt_initShardKey);
  if (!commandSfctByCmdRes) {
    return new commonDefines.ConvertStatus(constants.UNKNOWN);
  }
  let fileTo = constants.OUTPUT_NAME;
  const outputExt = formatChecker.getStringFromFormat(cmd.getOutputFormat());
  if (outputExt) {
    fileTo += '.' + outputExt;
  }
  const status = await co(convertByCmd(ctx, cmd, true, fileTo, undefined, opt_priority, opt_expiration, opt_queue));
  if (status.end) {
    const fileToPath = await co(getConvertPath(ctx, docId, fileTo, cmd.getOutputFormat()));
    status.setExtName(path.extname(fileToPath));
    status.setUrl(await co(getConvertUrl(ctx, baseUrl, fileToPath, cmd.getTitle())));
  }
  return status;
}
function parseIntParam(val) {
  return typeof val === 'string' ? parseInt(val) : val;
}
// withAuthorization attaches our outbox credential to the source fetch, so the url itself must be signed and not merely accompanied by a valid token
function isSignedSource(authRes, url) {
  // the handler picks a source by truthiness, so a signed null, '' or 0 is not a source at all: it would leave the raw body as the script
  if (!authRes.isDecoded || 'string' !== typeof url || 0 === url.length) {
    return false;
  }
  return !!authRes.signedParams && authRes.signedParams.url === url;
}

function convertRequest(req, res, isJson) {
  return co(function* () {
    const ctx = new operationContext.Context();
    try {
      ctx.initFromRequest(req);
      yield ctx.initTenantCache();
      ctx.logger.info('convertRequest start');
      let params;
      const authRes = yield docsCoServer.getRequestParams(ctx, req, constants.JWT_PURPOSE_CONVERTER);
      if (authRes.code === constants.NO_ERROR) {
        params = authRes.params;
      } else {
        ctx.logger.warn('convertRequest auth failed %j', authRes);
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(authRes.code), isJson);
        return;
      }
      const filetype = params.filetype || params.fileType || '';
      const outputtype = params.outputtype || params.outputType || '';
      ctx.setDocId(params.key);

      if (params.key && !constants.DOC_ID_REGEX.test(params.key)) {
        ctx.logger.warn('convertRequest unexpected key = %s', params.key);
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.CONVERT_PARAMS), isJson);
        return;
      }
      if (filetype && !constants.EXTENTION_REGEX.test(filetype)) {
        ctx.logger.warn('convertRequest unexpected filetype = %s', filetype);
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.CONVERT_PARAMS), isJson);
        return;
      }
      let outputFormat = formatChecker.getFormatFromString(outputtype);
      if (constants.AVS_OFFICESTUDIO_FILE_UNKNOWN === outputFormat) {
        ctx.logger.warn('convertRequest unexpected outputtype = %s', outputtype);
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.CONVERT_PARAMS), isJson);
        return;
      }
      let oformAsPdf;
      if (params.pdf) {
        if (true === params.pdf.pdfa && constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDF === outputFormat) {
          outputFormat = constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDFA;
        } else if (false === params.pdf.pdfa && constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDFA === outputFormat) {
          outputFormat = constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDF;
        }
        if (
          params.pdf.form &&
          (constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDF === outputFormat || constants.AVS_OFFICESTUDIO_FILE_CROSSPLATFORM_PDFA === outputFormat)
        ) {
          outputFormat = constants.AVS_OFFICESTUDIO_FILE_DOCUMENT_OFORM_PDF;
        } else if (false === params.pdf.form) {
          oformAsPdf = true;
        }
      }
      //todo use hash of params as id
      //requests without key get a random id right before the conversion starts
      let docId = params.key ? 'conv_' + params.key + '_' + outputFormat : undefined;
      const cmd = new commonDefines.InputCommand();
      cmd.setCommand('conv');
      cmd.setUrl(params.url);
      cmd.setEmbeddedFonts(false); //params.embeddedfonts'];
      cmd.setFormat(filetype);
      cmd.setDocId(docId);
      cmd.setOutputFormat(outputFormat);
      cmd.setOformAsPdf(oformAsPdf);
      let outputExt = formatChecker.getStringFromFormat(cmd.getOutputFormat());

      cmd.setCodepage(commonDefines.c_oAscEncodingsMap[params.codePage] || commonDefines.c_oAscCodePageUtf8);
      cmd.setDelimiter(getDelimiter(filetype, outputtype, parseIntParam(params.delimiter)));
      if (undefined != params.delimiterChar) cmd.setDelimiterChar(params.delimiterChar);
      if (params.region) {
        cmd.setLCID(utilsDocService.localeToLCID(params.region));
      }
      const jsonParams = {};
      if (params.documentLayout) {
        jsonParams['documentLayout'] = params.documentLayout;
      }
      if (params.spreadsheetLayout) {
        jsonParams['spreadsheetLayout'] = params.spreadsheetLayout;
      }
      if (params.pdfLayout) {
        jsonParams['pdfLayout'] = params.pdfLayout;
      }
      if (params.watermark) {
        jsonParams['watermark'] = params.watermark;
      }
      if (Object.keys(jsonParams).length > 0) {
        cmd.appendJsonParams(jsonParams);
      }
      if (params.password) {
        if (params.password.length > constants.PASSWORD_MAX_LENGTH) {
          ctx.logger.warn('convertRequest password too long actual = %s; max = %s', params.password.length, constants.PASSWORD_MAX_LENGTH);
          utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.CONVERT_PARAMS), isJson);
          return;
        }
        const encryptedPassword = yield utils.encryptPassword(ctx, params.password);
        cmd.setPassword(encryptedPassword);
      }
      if (isSignedSource(authRes, params.url)) {
        cmd.setWithAuthorization(true);
      }
      let thumbnail = params.thumbnail;
      if (thumbnail) {
        if (typeof thumbnail === 'string') {
          thumbnail = JSON.parse(thumbnail);
        }
        const thumbnailData = new commonDefines.CThumbnailData(thumbnail);
        //constants from CXIMAGE_FORMAT_
        switch (cmd.getOutputFormat()) {
          case constants.AVS_OFFICESTUDIO_FILE_IMAGE_JPG:
            thumbnailData.setFormat(3);
            break;
          case constants.AVS_OFFICESTUDIO_FILE_IMAGE_PNG:
            thumbnailData.setFormat(4);
            break;
          case constants.AVS_OFFICESTUDIO_FILE_IMAGE_GIF:
            thumbnailData.setFormat(2);
            break;
          case constants.AVS_OFFICESTUDIO_FILE_IMAGE_BMP:
            thumbnailData.setFormat(1);
            break;
        }
        cmd.setThumbnail(thumbnailData);
        if (false === thumbnailData.getFirst() && 0 !== (constants.AVS_OFFICESTUDIO_FILE_IMAGE & cmd.getOutputFormat())) {
          outputExt = 'zip';
        }
      }
      let documentRenderer = params.documentRenderer;
      if (documentRenderer) {
        if (typeof documentRenderer === 'string') {
          documentRenderer = JSON.parse(documentRenderer);
        }
        const textParamsData = new commonDefines.CTextParams();
        switch (documentRenderer.textAssociation) {
          case 'plainParagraph':
            textParamsData.setAssociation(3);
            break;
          case 'plainLine':
            textParamsData.setAssociation(2);
            break;
          case 'blockLine':
            textParamsData.setAssociation(1);
            break;
          case 'blockChar':
          default:
            textParamsData.setAssociation(0);
            break;
        }
        cmd.setTextParams(textParamsData);
      }
      if (params.title) {
        cmd.setTitle(path.basename(params.title, path.extname(params.title)) + '.' + outputExt);
      }
      let async = typeof params.async === 'string' ? 'true' == params.async : params.async;
      if (async && !req.query[constants.SHARD_KEY_API_NAME] && !req.query[constants.SHARD_KEY_WOPI_NAME] && process.env.DEFAULT_SHARD_KEY) {
        ctx.logger.warn(
          'convertRequest set async=false. Pass query string parameter "%s" to correctly process request in sharded cluster',
          constants.SHARD_KEY_API_NAME
        );
        async = false;
      }
      if (async && !params.key) {
        //the response carries no task id, so the result of such a request could never be fetched later
        ctx.logger.warn('convertRequest set async=false: a request without key cannot be polled');
        async = false;
      }
      if (constants.AVS_OFFICESTUDIO_FILE_UNKNOWN !== cmd.getOutputFormat()) {
        if (!params.key) {
          const task = yield* taskResult.addRandomKeyTask(ctx, undefined, 'conv_', 8);
          docId = task.key;
          ctx.setDocId(docId);
          cmd.setDocId(docId);
        }
        const fileTo = constants.OUTPUT_NAME + '.' + outputExt;
        const status = yield* convertByCmd(ctx, cmd, async, fileTo, !params.key, undefined, undefined, undefined, true);
        if (status.end) {
          const fileToPath = yield* getConvertPath(ctx, docId, fileTo, cmd.getOutputFormat());
          status.setExtName(path.extname(fileToPath));
          status.setUrl(yield* getConvertUrl(ctx, utils.getBaseUrlByRequest(ctx, req), fileToPath, cmd.getTitle()));
          ctx.logger.debug('convertRequest: url = %s', status.url);
        }
        utils.fillResponse(req, res, status, isJson);
      } else {
        const addresses = utils.forwarded(req);
        ctx.logger.warn('Error convert unknown outputtype: query = %j from = %s', params, addresses);
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.UNKNOWN), isJson);
      }
    } catch (e) {
      ctx.logger.error('convertRequest error:', e);
      utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.UNKNOWN), isJson);
    } finally {
      ctx.logger.info('convertRequest end');
    }
  });
}
/**
 * Conversion service, JSON flavour. Request parsing is shared with convertRequestXml (see convertRequest).
 * @openapi
 * paths:
 *   /converter:
 *     post:
 *       operationId: convert
 *       tags: [Conversion]
 *       summary: Convert a document
 *       description: >-
 *         Downloads the file from `url` and converts it to `outputtype`.
 *         The conversion result is cached under `key`: repeating a request with the same `key`
 *         and output format returns the existing result (or its progress) without downloading `url` again.
 *         Most conversion errors are cached too, so use a new `key` after fixing the source; download,
 *         size limit, temporary and, by default, password errors are retried.
 *         Without `key` the server creates one (prefix `conv_`) that the response does not include.
 *         Parameters are read from the JSON body, or from the query string if the body is not valid JSON.
 *         With `async: true` and a `key` the call returns at once and has to be repeated with the same
 *         parameters until `endConvert` is true or the reply has an `error`; otherwise it waits until the conversion ends or times out.
 *         Without `key`, `async` is ignored.
 *         The response is XML (sent as `text/xml`) instead of JSON if the `Accept` header prefers
 *         `application/xml`; `Accept: text/xml` does not switch.
 *       security:
 *         - inboxJwt: []
 *         - {}
 *       parameters:
 *         - $ref: '#/components/parameters/ShardKey'
 *       requestBody:
 *         required: true
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ConvertRequest'
 *       responses:
 *         '200':
 *           description: Conversion state or error. Errors are also returned with HTTP 200.
 *           content:
 *             application/json:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponse'
 *             text/xml:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponseXml'
 *         '403':
 *           $ref: '#/components/responses/DisabledOrIpFiltered'
 * components:
 *   parameters:
 *     ShardKey:
 *       name: shardkey
 *       in: query
 *       required: false
 *       description: >-
 *         Shard key (usually the document `key`) for sharded clusters. When the server runs with
 *         `DEFAULT_SHARD_KEY` and this parameter (or `WOPISrc`) is missing, async conversion and
 *         docbuilder requests fall back to synchronous mode and commands with a `key` are proxied
 *         to `/command?shardkey=<key>`.
 *       schema:
 *         type: string
 *   responses:
 *     IpFilterDenied:
 *       description: >-
 *         Rejected by the IP filter. It is off unless `services.CoAuthoring.ipfilter.useforrequest` is set,
 *         and the status is `services.CoAuthoring.ipfilter.errorcode` (default 403).
 *     DisabledOrIpFiltered:
 *       description: >-
 *         The service is disabled (`services.CoAuthoring.server.convertServiceEnable` or `docbuilderEnable`,
 *         always 403), or the request was rejected by the IP filter (see IpFilterDenied).
 *   schemas:
 *     ConvertRequest:
 *       type: object
 *       description: >-
 *         When inbox JWT is enabled and the request carries a valid token, the decoded token claims
 *         (and its `payload` and `query` objects) are merged into these parameters. With
 *         `services.CoAuthoring.server.tokenRequiredParams` (default true) only the token claims are used.
 *       properties:
 *         url:
 *           type: string
 *           format: uri
 *           description: URL of the source file. The server downloads it, subject to the request filters.
 *         filetype:
 *           type: string
 *           pattern: '^[a-zA-Z0-9]*$'
 *           description: Extension of the source file, for example `docx`. `fileType` is accepted as an alias. Detected from the content if empty.
 *           examples: [docx]
 *         outputtype:
 *           type: string
 *           description: Target extension, for example `pdf`, `png` or `xlsx`. `outputType` is accepted as an alias. Unknown values return error -7.
 *           examples: [pdf]
 *         key:
 *           type: string
 *           pattern: '^[0-9-.a-zA-Z_=]*$'
 *           description: >-
 *             Identifier of the conversion. Results are cached per `key` and output format,
 *             so use a new key whenever the source changes. Optional, but required for `async`.
 *         title:
 *           type: string
 *           description: File name used for the result URL; its extension is replaced by the output extension.
 *         async:
 *           type: [boolean, string]
 *           description: Return immediately instead of waiting for the result. The string `"true"` is accepted. Ignored without `key`.
 *         password:
 *           type: string
 *           maxLength: 255
 *           description: Password of an encrypted source file.
 *         codePage:
 *           type: integer
 *           description: Windows code page of a text or CSV source, for example 65001 (UTF-8, the default). Unknown values, and currently 28596, fall back to UTF-8.
 *         delimiter:
 *           type: [integer, string]
 *           description: >-
 *             CSV delimiter: 1 tab, 2 semicolon, 3 colon, 4 comma, 5 space. 0 or omitted selects the default:
 *             tab for `tsv`, semicolon for `scsv`, comma otherwise.
 *         delimiterChar:
 *           type: string
 *           description: Custom CSV delimiter character.
 *         region:
 *           type: string
 *           description: Locale used for number and date formats, for example `en-US`.
 *         documentLayout:
 *           type: object
 *           description: Page layout options for text documents, passed to the converter as is.
 *         spreadsheetLayout:
 *           type: object
 *           description: Page layout options for spreadsheets, passed to the converter as is.
 *         pdfLayout:
 *           type: object
 *           description: Layout options for PDF output, passed to the converter as is.
 *         watermark:
 *           type: object
 *           description: Watermark settings, passed to the converter as is.
 *         thumbnail:
 *           $ref: '#/components/schemas/ConvertThumbnail'
 *         documentRenderer:
 *           type: [object, string]
 *           description: Text layout options for the converter (`textAssociation`). May be a JSON string.
 *           properties:
 *             textAssociation:
 *               type: string
 *               enum: [blockChar, blockLine, plainLine, plainParagraph]
 *               default: blockChar
 *         pdf:
 *           type: object
 *           properties:
 *             pdfa:
 *               type: boolean
 *               description: true turns `pdf` output into PDF/A, false turns `pdfa` output into PDF.
 *             form:
 *               type: boolean
 *               description: true produces a fillable PDF form for PDF output; false converts forms to plain PDF.
 *         token:
 *           type: string
 *           description: JWT signed with the inbox secret. Alternative to the `Authorization` header.
 *     ConvertThumbnail:
 *       type: [object, string]
 *       description: Thumbnail options for image output, passed to the converter. May be a JSON string.
 *       properties:
 *         aspect:
 *           type: integer
 *           description: Aspect ratio mode, passed to the converter.
 *         first:
 *           type: boolean
 *           description: Only the first page. If false the result is a zip with one image per page.
 *         width:
 *           type: integer
 *         height:
 *           type: integer
 *     ConvertResponse:
 *       oneOf:
 *         - type: object
 *           title: Progress or result
 *           required: [endConvert, percent]
 *           properties:
 *             endConvert:
 *               type: boolean
 *             percent:
 *               type: integer
 *               description: 100 when finished, otherwise 0.
 *             fileUrl:
 *               type: string
 *               format: uri
 *               description: Temporary signed URL of the result, set when `endConvert` is true.
 *             fileType:
 *               type: string
 *               description: Extension of the result.
 *         - type: object
 *           title: Error
 *           required: [error]
 *           properties:
 *             error:
 *               $ref: '#/components/schemas/ConvertErrorCode'
 *     ConvertResponseXml:
 *       type: object
 *       xml:
 *         name: FileResult
 *       description: Either `Error` alone or the other four elements.
 *       properties:
 *         Error:
 *           $ref: '#/components/schemas/ConvertErrorCode'
 *         FileUrl:
 *           type: string
 *         FileType:
 *           type: string
 *         Percent:
 *           type: integer
 *         EndConvert:
 *           type: string
 *           enum: ['True', 'False']
 */
function convertRequestJson(req, res) {
  return convertRequest(req, res, true);
}
/**
 * Legacy conversion service, XML response by default. Shares request parsing with convertRequestJson.
 * @openapi
 * paths:
 *   /ConvertService.ashx:
 *     get:
 *       operationId: convertLegacyGet
 *       tags: [Conversion]
 *       summary: Convert a document (legacy, query string)
 *       description: >-
 *         Same as `POST /converter` with the parameters in the query string. Responds with XML
 *         unless the `Accept` header prefers JSON. Query values arrive as strings, so `pdf.pdfa` and
 *         `pdf.form` only work as booleans from a JSON body or token (`pdf[form]=false` even counts as true).
 *       security:
 *         - inboxJwt: []
 *         - {}
 *       parameters:
 *         - $ref: '#/components/parameters/ShardKey'
 *         - name: params
 *           in: query
 *           style: form
 *           explode: true
 *           schema:
 *             $ref: '#/components/schemas/ConvertRequest'
 *       responses:
 *         '200':
 *           description: Conversion state or error.
 *           content:
 *             text/xml:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponseXml'
 *             application/json:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponse'
 *         '403':
 *           $ref: '#/components/responses/DisabledOrIpFiltered'
 *     post:
 *       operationId: convertLegacyPost
 *       tags: [Conversion]
 *       summary: Convert a document (legacy)
 *       description: >-
 *         Same as `POST /converter` but responds with XML unless the `Accept` header prefers JSON.
 *         The request body is JSON (not XML); without a JSON body the query string is used.
 *       security:
 *         - inboxJwt: []
 *         - {}
 *       parameters:
 *         - $ref: '#/components/parameters/ShardKey'
 *       requestBody:
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ConvertRequest'
 *       responses:
 *         '200':
 *           description: Conversion state or error.
 *           content:
 *             text/xml:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponseXml'
 *             application/json:
 *               schema:
 *                 $ref: '#/components/schemas/ConvertResponse'
 *         '403':
 *           $ref: '#/components/responses/DisabledOrIpFiltered'
 */
function convertRequestXml(req, res) {
  return convertRequest(req, res, false);
}

/**
 * Runs a docbuilder script.
 * @openapi
 * paths:
 *   /docbuilder:
 *     post:
 *       operationId: docbuilder
 *       tags: [Docbuilder]
 *       summary: Run a docbuilder script
 *       description: >-
 *         Runs a docbuilder script given by `url` or as the raw request body. A request with a new `key`,
 *         or without one (the server then creates one with prefix `bld_`), queues the script.
 *         Without a token, any non-empty body is stored as the script unless it is JSON with `url`.
 *         With a token, put `url` and the other parameters in it: if it carries `url`, the body is ignored.
 *         Otherwise any non-empty body, JSON included, is the script, and the token needs the claim
 *         `operation: docbuilder` (`services.CoAuthoring.token.requireOperationForUnsignedSource`,
 *         default true), else the answer is error -8.
 *         To poll an async run, send `key` without a body (in the token, sent in the header or query
 *         string, or in the query string without a token). A body sent while polling replaces the script,
 *         also of a run that is still queued.
 *       security:
 *         - inboxJwt: []
 *         - {}
 *       parameters:
 *         - $ref: '#/components/parameters/ShardKey'
 *       requestBody:
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DocbuilderRequest'
 *           text/plain:
 *             schema:
 *               type: string
 *               description: The script itself. Parameters then come from the query string, or only from the token if one is sent and `services.CoAuthoring.server.tokenRequiredParams` is true (default).
 *       responses:
 *         '200':
 *           description: Run state or error. Errors are also returned with HTTP 200.
 *           content:
 *             application/json:
 *               schema:
 *                 $ref: '#/components/schemas/DocbuilderResponse'
 *         '403':
 *           $ref: '#/components/responses/DisabledOrIpFiltered'
 * components:
 *   schemas:
 *     DocbuilderRequest:
 *       type: object
 *       description: Inbox JWT claims are merged as for ConvertRequest.
 *       properties:
 *         url:
 *           type: string
 *           format: uri
 *           description: URL of the `.docbuilder` script.
 *         key:
 *           type: string
 *           description: Identifier of the run. A new key starts a run; the key of an earlier run returns its state.
 *         async:
 *           type: [boolean, string]
 *           description: Return immediately instead of waiting for the result. The string `"true"` is accepted.
 *         argument:
 *           type: object
 *           description: Passed to the script as its argument.
 *         token:
 *           type: string
 *           description: JWT signed with the inbox secret.
 *     DocbuilderResponse:
 *       oneOf:
 *         - type: object
 *           title: Progress or result
 *           required: [key, end]
 *           properties:
 *             key:
 *               type: string
 *             end:
 *               type: boolean
 *             urls:
 *               type: object
 *               description: Map of output file name to temporary signed URL, set when `end` is true.
 *               additionalProperties:
 *                 type: string
 *                 format: uri
 *         - type: object
 *           title: Error
 *           required: [error]
 *           properties:
 *             error:
 *               $ref: '#/components/schemas/ConvertErrorCode'
 */
function builderRequest(req, res) {
  return co(function* () {
    const ctx = new operationContext.Context();
    try {
      ctx.initFromRequest(req);
      yield ctx.initTenantCache();
      ctx.logger.info('builderRequest start');
      const authRes = yield docsCoServer.getRequestParams(ctx, req, constants.JWT_PURPOSE_DOCBUILDER);
      const params = authRes.params;
      let docId = params.key;
      ctx.setDocId(docId);

      let error = authRes.code;
      let urls;
      let end = false;
      const needCreateId = !docId;
      const isInBody = req.body && Buffer.isBuffer(req.body) && req.body.length > 0;
      // a url that only the merge supplied is as unsigned as a body script, so the source counts as signed only when the token itself named it
      const hasSource = !!params.url || isInBody;
      const unsignedScript = hasSource && !isSignedSource(authRes, params.url);
      if (constants.NO_ERROR === error && unsignedScript && !jwtService.allowUnsignedSource(ctx, authRes, constants.JWT_PURPOSE_DOCBUILDER)) {
        error = constants.VKEY;
      }
      if (error === constants.NO_ERROR && (params.key || params.url || isInBody)) {
        if (needCreateId) {
          const task = yield* taskResult.addRandomKeyTask(ctx, undefined, 'bld_', 8);
          docId = task.key;
          ctx.setDocId(docId);
        }
        const cmd = new commonDefines.InputCommand();
        cmd.setCommand('builder');
        cmd.setBuilderParams({argument: params.argument});
        if (isSignedSource(authRes, params.url)) {
          cmd.setWithAuthorization(true);
        }
        cmd.setDocId(docId);
        if (params.url) {
          cmd.setUrl(params.url);
          cmd.setFormat('docbuilder');
        } else if (isInBody) {
          yield storageBase.putObject(ctx, docId + '/script.docbuilder', req.body, req.body.length);
        }
        if (needCreateId) {
          const queueData = new commonDefines.TaskQueueData();
          queueData.setCtx(ctx);
          queueData.setCmd(cmd);
          yield* docsCoServer.addTask(queueData, constants.QUEUE_PRIORITY_LOW);
        }
        let async = typeof params.async === 'string' ? 'true' === params.async : params.async;
        if (async && !req.query[constants.SHARD_KEY_API_NAME] && !req.query[constants.SHARD_KEY_WOPI_NAME] && process.env.DEFAULT_SHARD_KEY) {
          ctx.logger.warn(
            'builderRequest set async=false. Pass query string parameter "%s" to correctly process request in sharded cluster',
            constants.SHARD_KEY_API_NAME
          );
          async = false;
        }
        const status = yield* convertByCmd(ctx, cmd, async, undefined, undefined, constants.QUEUE_PRIORITY_LOW);
        end = status.end;
        error = status.err;
        if (end) {
          urls = yield storageBase.getSignedUrls(ctx, utils.getBaseUrlByRequest(ctx, req), docId + '/output', commonDefines.c_oAscUrlTypes.Temporary);
        }
      } else if (error === constants.NO_ERROR) {
        error = constants.UNKNOWN;
      }
      ctx.logger.debug('End builderRequest request: urls = %j end = %s error = %s', urls, end, error);
      utils.fillResponseBuilder(res, docId, urls, end, error);
    } catch (e) {
      ctx.logger.error('Error builderRequest:', e);
      utils.fillResponseBuilder(res, undefined, undefined, undefined, constants.UNKNOWN);
    } finally {
      ctx.logger.info('builderRequest end');
    }
  });
}
function convertTo(req, res) {
  return co(function* () {
    const ctx = new operationContext.Context();
    try {
      ctx.initFromRequest(req);
      yield ctx.initTenantCache();
      ctx.logger.info('convert-to start');
      let format = req.body['format'];
      if (req.params.format) {
        format = req.params.format;
      }
      //todo https://github.com/LibreOffice/core/blob/9d3366f5b392418dc83bc0adbe3d215cff4b3605/desktop/source/lib/init.cxx#L3478
      const password = req.body['Password'];
      if (password) {
        if (password.length > constants.PASSWORD_MAX_LENGTH) {
          ctx.logger.warn('convert-to Password too long actual = %s; max = %s', password.length, constants.PASSWORD_MAX_LENGTH);
          res.sendStatus(400);
          return;
        }
      }
      //by analogy with Password
      const passwordToOpen = req.body['PasswordToOpen'];
      if (passwordToOpen) {
        if (passwordToOpen.length > constants.PASSWORD_MAX_LENGTH) {
          ctx.logger.warn('convert-to PasswordToOpen too long actual = %s; max = %s', passwordToOpen.length, constants.PASSWORD_MAX_LENGTH);
          res.sendStatus(400);
          return;
        }
      }
      const pdfVer = req.body['PDFVer'];
      if (pdfVer && pdfVer.startsWith('PDF/A') && 'pdf' === format) {
        format = 'pdfa';
      }
      const fullSheetPreview = req.body['FullSheetPreview'];
      const lang = req.body['lang'];
      const outputFormat = formatChecker.getFormatFromString(format);
      if (constants.AVS_OFFICESTUDIO_FILE_UNKNOWN === outputFormat) {
        ctx.logger.warn('convert-to unexpected format = %s', format);
        res.sendStatus(400);
        return;
      }
      let docId, fileTo, status, originalname;
      if (req.files?.length > 0 && req.files[0].originalname && req.files[0].buffer) {
        const file = req.files[0];
        originalname = file.originalname;
        const filetype = path.extname(file.originalname).substring(1);
        if (filetype && !constants.EXTENTION_REGEX.test(filetype)) {
          ctx.logger.warn('convertRequest unexpected filetype = %s', filetype);
          res.sendStatus(400);
          return;
        }

        const task = yield* taskResult.addRandomKeyTask(ctx, undefined, 'conv_', 8);
        docId = task.key;
        ctx.setDocId(docId);

        //todo stream
        const buffer = file.buffer;
        yield storageBase.putObject(ctx, docId + '/origin.' + filetype, buffer, buffer.length);

        const cmd = new commonDefines.InputCommand();
        cmd.setCommand('conv');
        cmd.setDocId(docId);
        cmd.setFormat(filetype);
        cmd.setOutputFormat(outputFormat);
        cmd.setCodepage(commonDefines.c_oAscCodePageUtf8);
        cmd.setDelimiter(getDelimiter(filetype, format));
        if (lang) {
          cmd.setLCID(utilsDocService.localeToLCID(lang));
        }
        if (fullSheetPreview) {
          cmd.appendJsonParams({
            spreadsheetLayout: {
              ignorePrintArea: true,
              fitToWidth: 1,
              fitToHeight: 1
            }
          });
        } else {
          cmd.appendJsonParams({
            spreadsheetLayout: {
              ignorePrintArea: true,
              fitToWidth: 0,
              fitToHeight: 0,
              scale: 100
            }
          });
        }
        if (password) {
          const encryptedPassword = yield utils.encryptPassword(ctx, password);
          cmd.setSavePassword(encryptedPassword);
        }
        if (passwordToOpen) {
          const encryptedPassword = yield utils.encryptPassword(ctx, passwordToOpen);
          cmd.setPassword(encryptedPassword);
        }

        fileTo = constants.OUTPUT_NAME;
        const outputExt = formatChecker.getStringFromFormat(outputFormat);
        if (outputExt) {
          fileTo += '.' + outputExt;
        }

        const queueData = new commonDefines.TaskQueueData();
        queueData.setCtx(ctx);
        queueData.setCmd(cmd);
        queueData.setToFile(fileTo);
        queueData.setFromOrigin(true);
        yield* docsCoServer.addTask(queueData, constants.QUEUE_PRIORITY_LOW);

        const async = false;
        status = yield* convertByCmd(ctx, cmd, async, fileTo);
      }
      if (status && status.end && constants.NO_ERROR === status.err) {
        const filename = path.basename(originalname, path.extname(originalname)) + path.extname(fileTo);
        const streamObj = yield storage.createReadStream(ctx, `${docId}/${fileTo}`);
        res.setHeader('Content-Disposition', utils.getContentDisposition(filename, null, constants.CONTENT_DISPOSITION_INLINE));
        res.setHeader('Content-Length', streamObj.contentLength);
        res.setHeader('Content-Type', mime.getType(filename));
        yield utils.pipeHttpStreams(streamObj.readStream, res);
      } else {
        ctx.logger.error('convert-to error status:%j', status);
        res.sendStatus(400);
      }
    } catch (err) {
      ctx.logger.error('convert-to error:', err);
      res.sendStatus(400);
    } finally {
      ctx.logger.info('convert-to end');
    }
  });
}
function convertAndEdit(ctx, wopiParams, filetypeFrom, filetypeTo) {
  return co(function* () {
    try {
      ctx.logger.info('convert-and-edit start');

      const task = yield* taskResult.addRandomKeyTask(ctx, undefined, 'conv_', 8);
      const docId = task.key;
      const outputFormat = formatChecker.getFormatFromString(filetypeTo);
      if (constants.AVS_OFFICESTUDIO_FILE_UNKNOWN === outputFormat) {
        ctx.logger.debug('convert-and-edit unknown outputFormat %s', filetypeTo);
        return;
      }

      const cmd = new commonDefines.InputCommand();
      cmd.setCommand('conv');
      cmd.setDocId(docId);
      cmd.setUrl('dummy-url');
      cmd.setWopiParams(wopiParams);
      cmd.setFormat(filetypeFrom);
      cmd.setOutputFormat(outputFormat);

      let fileTo = constants.OUTPUT_NAME;
      const outputExt = formatChecker.getStringFromFormat(outputFormat);
      if (outputExt) {
        fileTo += '.' + outputExt;
      }

      const queueData = new commonDefines.TaskQueueData();
      queueData.setCtx(ctx);
      queueData.setCmd(cmd);
      queueData.setToFile(fileTo);
      yield* docsCoServer.addTask(queueData, constants.QUEUE_PRIORITY_LOW);

      const async = true;
      yield* convertByCmd(ctx, cmd, async, fileTo);
      return docId;
    } catch (err) {
      ctx.logger.error('convert-and-edit error:', err);
    } finally {
      ctx.logger.info('convert-and-edit end');
    }
  });
}
function getConverterHtmlHandler(req, res) {
  return co(function* () {
    const isJson = true;
    const ctx = new operationContext.Context();
    try {
      ctx.initFromRequest(req);
      yield ctx.initTenantCache();
      ctx.logger.info('convert-and-edit-handler start');

      let wopiSrc = req.query['wopisrc'];
      const access_token = req.query['access_token'];
      const targetext = req.query['targetext'];
      let docId = req.query['docid'];
      ctx.setDocId(docId);
      if (
        !(wopiSrc && access_token && access_token && targetext && docId) ||
        constants.AVS_OFFICESTUDIO_FILE_UNKNOWN === formatChecker.getFormatFromString(targetext)
      ) {
        ctx.logger.debug(
          'convert-and-edit-handler invalid params: WOPISrc=%s; hasAccessToken=%s; targetext=%s; docId=%s',
          wopiSrc,
          !!access_token,
          targetext,
          docId
        );
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.CONVERT_PARAMS), isJson);
        return;
      }
      // this token is always minted by getConverterHtml, so require it regardless of token.enable.browser
      const token = req.query['token'];
      // the derived key and the payload rule are bound by one policy
      const checkJwtRes = yield docsCoServer.checkJwt(ctx, token, constants.JWT_PURPOSE_WOPI_CONVERT);
      if (checkJwtRes.decoded) {
        docId = checkJwtRes.decoded.docId;
        // take the callback target from the signed token, never from the query
        wopiSrc = checkJwtRes.decoded.wopiSrc;
      } else {
        ctx.logger.debug('convert-and-edit-handler invalid token');
        utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.VKEY), isJson);
        return;
      }
      ctx.setDocId(docId);

      const selectRes = yield taskResult.select(ctx, docId);
      const status = yield* getConvertStatus(ctx, docId, undefined, selectRes);
      if (status.end && constants.NO_ERROR === status.err) {
        const fileTo = `${docId}/${constants.OUTPUT_NAME}.${targetext}`;

        const metadata = yield storage.headObject(ctx, fileTo);
        const streamFactory = () => storage.createReadStream(ctx, fileTo);
        const putRelativeRes = yield wopiClient.putRelativeFile(
          ctx,
          wopiSrc,
          access_token,
          null,
          streamFactory,
          metadata.ContentLength,
          `.${targetext}`,
          undefined,
          true
        );
        if (putRelativeRes) {
          status.setUrl(putRelativeRes.HostEditUrl);
          status.setExtName('.' + targetext);
        } else {
          status.err = constants.UNKNOWN;
        }
      }
      utils.fillResponse(req, res, status, isJson);
    } catch (err) {
      ctx.logger.error('convert-and-edit-handler error:', err);
      utils.fillResponse(req, res, new commonDefines.ConvertStatus(constants.UNKNOWN), isJson);
    } finally {
      ctx.logger.info('convert-and-edit-handler end');
    }
  });
}
exports.convertFromChanges = convertFromChanges;
exports.convertJson = convertRequestJson;
exports.convertXml = convertRequestXml;
exports.convertTo = convertTo;
exports.convertAndEdit = convertAndEdit;
exports.getConverterHtmlHandler = getConverterHtmlHandler;
exports.builder = builderRequest;
// test-only surface: production code reaches this through convertRequest and builderRequest
exports.isSignedSource = isSignedSource;
