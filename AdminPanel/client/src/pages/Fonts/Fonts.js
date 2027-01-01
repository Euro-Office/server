/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {useCallback, useEffect, useRef, useState} from 'react';
import {fetchFontsStatus, regenerateFonts} from '../../api';
import FixedSaveButton from '../../components/FixedSaveButton/FixedSaveButton';
import Note from '../../components/Note/Note';
import PageDescription from '../../components/PageDescription/PageDescription';
import PageHeader from '../../components/PageHeader/PageHeader';
import CustomFonts from './CustomFonts';
import FontReplacements from './FontReplacements';
import {errorText} from './errorText';
import styles from './Fonts.module.scss';

const POLL_INTERVAL = 2000;

function Fonts() {
  // null until loaded
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  // Whether a regeneration was started or seen running on this page, so its result is news
  const [isWatched, setIsWatched] = useState(false);
  const [hasNewFonts, setHasNewFonts] = useState(false);
  // A regeneration that was started somewhere else may not include them
  const isStartedHere = useRef(false);
  const isRegenerating = status?.status === 'running';

  useEffect(() => {
    fetchFontsStatus()
      .then(setStatus)
      .catch(err => setError(errorText(err)));
  }, []);

  useEffect(() => {
    if (!isRegenerating) return;
    setIsWatched(true);
    // One question at a time, and an answer about an earlier regeneration is outdated
    let isCurrent = true;
    let timer;
    const askLater = () => {
      timer = setTimeout(ask, POLL_INTERVAL);
    };
    const ask = async () => {
      try {
        const newStatus = await fetchFontsStatus();
        if (!isCurrent) return;
        setStatus(newStatus);
        if (newStatus.status === 'done' && isStartedHere.current) setHasNewFonts(false);
      } catch (err) {
        // Keep asking unless the session has expired: the server may only be busy
        if (isCurrent && err.message === 'UNAUTHORIZED') {
          setStatus(null);
          setError(errorText(err));
        }
      }
      if (isCurrent) askLater();
    };
    askLater();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [isRegenerating]);

  const handleRegenerate = async () => {
    setError('');
    try {
      setStatus((await regenerateFonts()).status);
      isStartedHere.current = true;
    } catch (err) {
      if (err.status === 409) {
        isStartedHere.current = false;
        setStatus(err.regeneration);
      } else {
        setError(errorText(err));
      }
    }
  };

  const handleFontsChange = useCallback(() => setHasNewFonts(true), []);

  return (
    <div className={styles.fonts}>
      <PageHeader>Fonts</PageHeader>
      <PageDescription>Manage the fonts for the editors and for the conversion to PDF. Regenerate the fonts to apply changes.</PageDescription>

      <div className={styles.status} role='status'>
        {error && <Note type='warning'>{error}</Note>}
        {isRegenerating && <Note>The fonts are being regenerated. This can take a few minutes, and the services restart at the end.</Note>}
        {isWatched && status?.status === 'error' && <Note type='warning'>The regeneration failed: {status.error}</Note>}
        {isWatched && status?.status === 'idle' && (
          <Note type='warning'>The server was restarted during the regeneration, so its result is not known.</Note>
        )}
        {isWatched && status?.status === 'done' && !hasNewFonts && (
          <Note type='tip' title='Done'>
            The fonts were regenerated. Users see the changes when they open a document again.
          </Note>
        )}
      </div>

      <CustomFonts hasNewFonts={hasNewFonts} isRegenerating={isRegenerating} onChange={handleFontsChange} />
      <FontReplacements hasNewFonts={hasNewFonts} isRegenerating={isRegenerating} />

      <FixedSaveButton onClick={handleRegenerate} disabled={!status || isRegenerating} disableResult={true}>
        {isRegenerating ? 'Regenerating…' : 'Regenerate'}
      </FixedSaveButton>
    </div>
  );
}

export default Fonts;
