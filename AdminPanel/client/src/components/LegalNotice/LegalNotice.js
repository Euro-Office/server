/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

import styles from './LegalNotice.module.scss';

// Links from the build-time About render (aboutHtml.js), these without it
const {source = 'https://github.com/Euro-Office', licence = 'https://github.com/Euro-Office/server/blob/main/LICENSE.txt'} =
  process.env.ABOUT?.links ?? {};

function LegalNotice() {
  return (
    <p className={styles.notice}>
      Modified version of ONLYOFFICE, originally developed by Ascensio System SIA, not affiliated with it. Licensed under{' '}
      <a href={licence} target='_blank' rel='noopener noreferrer'>
        AGPL-3.0-only
      </a>
      ,{' '}
      <a href={source} target='_blank' rel='noopener noreferrer'>
        source code
      </a>
      .
    </p>
  );
}

export default LegalNotice;
