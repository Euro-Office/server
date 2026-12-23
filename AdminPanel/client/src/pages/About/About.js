/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: Euro-Office contributors
 */

import PageHeader from '../../components/PageHeader/PageHeader';
import Section from '../../components/Section/Section';
import styles from './About.module.scss';

// Rendered at build time from web-apps about.json (see aboutHtml.js), the same text as the editors' About.
// It is our own build output with escaped text, not user input, so it is inserted as HTML.
const about = process.env.ABOUT;

function About() {
  return (
    <div className={styles.about}>
      <PageHeader>About</PageHeader>
      <Section>
        {about ? (
          <>
            <p>
              {process.env.APP_NAME}
              <span dangerouslySetInnerHTML={{__html: about.buildInfo}} />
            </p>
            <div dangerouslySetInnerHTML={{__html: about.legal}} />
          </>
        ) : (
          <p>
            Euro-Office is a modified version of ONLYOFFICE, originally developed by Ascensio System SIA, licensed under the GNU Affero General Public
            License version 3 (AGPL-3.0-only). Source code and licence:{' '}
            <a href='https://github.com/Euro-Office' target='_blank' rel='noopener noreferrer'>
              https://github.com/Euro-Office
            </a>
          </p>
        )}
      </Section>
    </div>
  );
}

export default About;
