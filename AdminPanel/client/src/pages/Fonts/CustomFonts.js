/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {useCallback, useEffect, useRef, useState} from 'react';
import {deleteFont, fetchFonts, uploadFont} from '../../api';
import Button from '../../components/Button/Button';
import Note from '../../components/Note/Note';
import Section from '../../components/Section/Section';
import {errorText} from './errorText';
import styles from './Fonts.module.scss';

function formatSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function CustomFonts({hasNewFonts, isRegenerating, onChange}) {
  // null until loaded
  const [fonts, setFonts] = useState(null);
  const [errors, setErrors] = useState([]);
  const [isBusy, setIsBusy] = useState(false);
  const fileInput = useRef(null);

  const load = useCallback(async () => {
    try {
      setFonts(await fetchFonts());
    } catch (err) {
      setErrors(prev => [...prev, `Failed to load the fonts: ${errorText(err)}`]);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleUpload = async event => {
    const files = [...event.target.files];
    // The same file can be chosen again
    event.target.value = '';
    setErrors([]);
    setIsBusy(true);
    for (const file of files) {
      try {
        await uploadFont(file);
        onChange();
      } catch (err) {
        setErrors(prev => [...prev, `${file.name}: ${errorText(err)}`]);
      }
    }
    await load();
    setIsBusy(false);
  };

  const handleDelete = async name => {
    if (!window.confirm(`Delete ${name}?`)) return;
    setErrors([]);
    setIsBusy(true);
    try {
      await deleteFont(name);
      onChange();
    } catch (err) {
      setErrors([`${name}: ${errorText(err)}`]);
    }
    await load();
    setIsBusy(false);
  };

  return (
    <Section title='Custom Fonts' description='Add your own fonts (TTF, OTF, TTC, WOFF or WOFF2). A file with the same name is replaced.'>
      {fonts?.length > 0 && (
        <ul className={styles.list}>
          {fonts.map(({name, size}) => (
            <li key={name} className={styles.file}>
              <span className={styles.fileName}>{name}</span>
              <span className={styles.fileSize}>{formatSize(size)}</span>
              <button
                className={styles.removeButton}
                onClick={() => handleDelete(name)}
                disabled={isBusy || isRegenerating}
                aria-label={`Delete ${name}`}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      {fonts?.length === 0 && <p className={styles.empty}>No custom fonts</p>}

      <div className={styles.notes} role='status'>
        {errors.length > 0 && (
          <Note type='warning'>
            {errors.map((message, index) => (
              <div key={index}>{message}</div>
            ))}
          </Note>
        )}
        {hasNewFonts && !isRegenerating && <Note>The changes take effect after the next regeneration.</Note>}
      </div>

      <input ref={fileInput} type='file' accept='.ttf,.otf,.ttc,.woff,.woff2' multiple hidden onChange={handleUpload} />
      <Button onClick={() => fileInput.current.click()} disabled={!fonts || isBusy || isRegenerating} disableResult={true}>
        {isBusy ? 'Please wait…' : 'Add Fonts'}
      </Button>
    </Section>
  );
}

export default CustomFonts;
