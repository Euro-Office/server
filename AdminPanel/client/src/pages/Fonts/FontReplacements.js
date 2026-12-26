/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {useCallback, useEffect, useState} from 'react';
import {fetchFontFamilies, fetchFontReplacements, saveFontReplacements} from '../../api';
import Button from '../../components/Button/Button';
import Input from '../../components/Input/Input';
import Note from '../../components/Note/Note';
import Section from '../../components/Section/Section';
import {errorText} from './errorText';
import styles from './Fonts.module.scss';

const STATUS_TEXT = {
  active: 'Active',
  pending: 'Not applied yet',
  'replacement-missing': 'Replacement not installed',
  'font-installed': 'Not needed, the font is installed',
  'not-supported': 'Not possible for symbol fonts'
};

let nextId = 0;
const newRow = (font = '', replacement = '') => ({id: nextId++, font, replacement});

// The list as it is sent to the server: trimmed and without empty rows
const toList = rows => rows.map(row => ({font: row.font.trim(), replacement: row.replacement.trim()})).filter(row => row.font || row.replacement);

const isSame = (a, b) => a.font === b.font && a.replacement === b.replacement;

const isChanged = ({rows, original}) => {
  const list = toList(rows);
  return list.length !== original.length || list.some((item, index) => !isSame(item, original[index]));
};

// The rows being edited, with the list and the revision they started from
const startEdit = ({revision, replacements}) => ({
  revision,
  original: toList(replacements),
  rows: replacements.map(({font, replacement}) => newRow(font, replacement))
});

function FontReplacements({hasNewFonts, isRegenerating}) {
  // The list on the server with the status of each line, null until loaded
  const [saved, setSaved] = useState(null);
  const [edit, setEdit] = useState(null);
  const [families, setFamilies] = useState([]);
  const [error, setError] = useState('');
  const [isConflict, setIsConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const load = useCallback(async isDiscarding => {
    try {
      const data = await fetchFontReplacements();
      setSaved(data);
      // Keep what the user is typing, with the revision it is based on
      setEdit(prev => (prev && isChanged(prev) && !isDiscarding ? prev : startEdit(data)));
      setFamilies(await fetchFontFamilies());
    } catch (err) {
      setError(`Failed to load the font replacements: ${errorText(err)}`);
    }
  }, []);

  // Also after an upload and after a regeneration, which change the status of the lines
  useEffect(() => {
    if (!isRegenerating) load(false);
  }, [hasNewFonts, isRegenerating, load]);

  const setRows = change => setEdit(prev => ({...prev, rows: change(prev.rows)}));
  const setRow = (id, change) => setRows(rows => rows.map(row => (row.id === id ? {...row, ...change} : row)));

  const handleSave = async () => {
    const replacements = toList(edit.rows);
    setError('');
    setIsConflict(false);
    if (replacements.some(({font, replacement}) => !font || !replacement)) {
      setError('Enter both the missing font and the font to use instead.');
      return;
    }
    setIsSaving(true);
    try {
      const data = await saveFontReplacements(edit.revision, replacements);
      setSaved(data);
      setEdit(startEdit(data));
    } catch (err) {
      setIsConflict(err.status === 409);
      if (err.status === 409) {
        setError('The font replacements were changed somewhere else in the meantime. Your changes were not saved.');
      } else {
        setError(`Your changes were not saved: ${errorText(err)}`);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleDiscard = async () => {
    setError('');
    setIsConflict(false);
    await load(true);
  };

  const statusText = row => {
    const [item] = toList([row]);
    if (!item) return '';
    const status = saved.replacements.find(line => isSame(line, item))?.status;
    // The font lists are written before the services have restarted
    if (isRegenerating && (status === 'active' || status === 'pending')) return 'Regenerating…';
    return STATUS_TEXT[status] ?? 'Not saved';
  };

  return (
    <Section
      title='Font Replacements'
      description='Choose which installed font to use when a document asks for a font that is not installed. The document itself is not changed.'
    >
      {edit?.rows.length > 0 && (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Missing font</th>
              <th>Use instead</th>
              <th>Status</th>
              <th aria-label='Actions' />
            </tr>
          </thead>
          <tbody>
            {edit.rows.map(row => (
              <tr key={row.id}>
                <td>
                  <Input aria-label='Missing font' value={row.font} onChange={font => setRow(row.id, {font})} disabled={isSaving} width='100%' />
                </td>
                <td>
                  <Input
                    aria-label='Use instead'
                    value={row.replacement}
                    onChange={replacement => setRow(row.id, {replacement})}
                    disabled={isSaving}
                    width='100%'
                    list='font-families'
                  />
                </td>
                <td>{statusText(row)}</td>
                <td>
                  <button
                    className={styles.removeButton}
                    onClick={() => setRows(rows => rows.filter(({id}) => id !== row.id))}
                    disabled={isSaving}
                    aria-label={`Remove the replacement for ${row.font}`}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {edit?.rows.length === 0 && <p className={styles.empty}>No font replacements</p>}
      <datalist id='font-families'>
        {families.map(family => (
          <option key={family} value={family} />
        ))}
      </datalist>

      <div className={styles.notes} role='status'>
        {error && (
          <Note type='warning'>
            {error}
            {isConflict && (
              <button className={styles.linkButton} onClick={handleDiscard}>
                Discard my changes and load the list again
              </button>
            )}
          </Note>
        )}
        {saved?.needsRegeneration && !isRegenerating && <Note>The saved font replacements take effect after the next regeneration.</Note>}
      </div>

      <div className={styles.buttons}>
        <button className={styles.addButton} onClick={() => setRows(rows => [...rows, newRow()])} disabled={!edit || isSaving}>
          Add Replacement
        </button>
        <Button onClick={handleSave} disabled={!edit || isSaving || !isChanged(edit)} disableResult={true}>
          Save Changes
        </Button>
      </div>
    </Section>
  );
}

export default FontReplacements;
