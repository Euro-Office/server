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
import FamilySelect from './FamilySelect';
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
// index: the place in the saved list, place: the automatic row that a new row is shown in place of,
// isNew: the row gets the focus, because it may be far above the button
const newRow = (font = '', replacement = '', position = {}) => ({id: nextId++, font, replacement, ...position});

// Two names are the same font if only case, spaces, dashes and commas differ, like on the server
const getKey = name => name.replace(/[-, ]/g, '').toLowerCase();

// The rows as they are shown: the saved ones, the new ones and, below a button that shows them, the
// automatic ones. A row that is changed or removed stays where it is until the list is saved, also
// when the automatic ones are hidden.
const getLines = ({rows, original}, automaticRows, isExpanded) => {
  const automatic = new Map(automaticRows.map(item => [getKey(item.font), rows.find(row => row.place === item.font) ?? item]));
  const saved = original.map(({font}, index) => {
    const key = getKey(font);
    const line = rows.find(row => row.index === index) ?? automatic.get(key);
    automatic.delete(key);
    return line;
  });
  const own = saved.filter(Boolean);
  const others = [...automatic.values()];
  const added = rows.filter(row => !own.includes(row) && !others.includes(row));
  const changed = others.filter(({id}) => id !== undefined);
  const count = others.length - changed.length;
  return [...own, ...added, ...(count ? [{count}] : []), ...(isExpanded ? others : changed)];
};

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
  rows: replacements.map(({font, replacement}, index) => newRow(font, replacement, {index}))
});

function FontReplacements({hasNewFonts, isRegenerating}) {
  // The list on the server with the status of each line, null until loaded
  const [saved, setSaved] = useState(null);
  const [edit, setEdit] = useState(null);
  const [families, setFamilies] = useState([]);
  // What the editors use by themselves for common fonts that are missing
  const [automatic, setAutomatic] = useState([]);
  const [isExpanded, setIsExpanded] = useState(false);
  const [error, setError] = useState('');
  const [isConflict, setIsConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const load = useCallback(async isDiscarding => {
    try {
      const data = await fetchFontReplacements();
      setSaved(data);
      // Keep what the user is typing, with the revision it is based on
      setEdit(prev => (prev && isChanged(prev) && !isDiscarding ? prev : startEdit(data)));
      const fonts = await fetchFontFamilies();
      setFamilies(fonts.families);
      setAutomatic(fonts.automatic ?? []);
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

  const lines = edit ? getLines(edit, automatic, isExpanded) : [];

  return (
    <Section
      title='Font Replacements'
      description='Choose which installed font to use when a document asks for a font that is not installed. The document itself is not changed.'
    >
      {lines.length > 0 && (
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
            {lines.map(row =>
              row.count ? (
                <tr key='toggle'>
                  <td colSpan={4} className={styles.toggle}>
                    <button className={styles.toggleButton} onClick={() => setIsExpanded(!isExpanded)} aria-expanded={isExpanded}>
                      <span aria-hidden='true'>{isExpanded ? '▾' : '▸'}</span> Automatic replacements ({row.count})
                    </button>
                  </td>
                </tr>
              ) : row.id === undefined ? (
                <tr key={row.font} className={styles.automatic}>
                  <td>{row.font}</td>
                  <td>{row.replacement}</td>
                  <td>Automatic</td>
                  <td>
                    <button
                      className={styles.removeButton}
                      onClick={() => setRows(rows => [...rows, newRow(row.font, row.replacement, {place: row.font})])}
                      disabled={isSaving}
                      aria-label={`Change the replacement for ${row.font}`}
                    >
                      Change
                    </button>
                  </td>
                </tr>
              ) : (
                <tr key={row.id}>
                  <td>
                    <Input
                      aria-label='Missing font'
                      value={row.font}
                      onChange={font => setRow(row.id, {font})}
                      disabled={isSaving}
                      width='100%'
                      autoFocus={row.isNew}
                    />
                  </td>
                  <td>
                    <FamilySelect
                      aria-label='Use instead'
                      families={families}
                      value={row.replacement}
                      onChange={replacement => setRow(row.id, {replacement})}
                      disabled={isSaving}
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
              )
            )}
          </tbody>
        </table>
      )}
      {edit && lines.length === 0 && <p className={styles.empty}>No font replacements</p>}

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
        <button className={styles.addButton} onClick={() => setRows(rows => [...rows, newRow('', '', {isNew: true})])} disabled={!edit || isSaving}>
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
