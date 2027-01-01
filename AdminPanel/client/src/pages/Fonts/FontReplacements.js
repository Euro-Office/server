/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {useCallback, useEffect, useRef, useState} from 'react';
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
// isNew: the row gets the focus, because it may be far above the button
const newRow = (font = '', replacement = '', isNew = false) => ({id: nextId++, font, replacement, isNew});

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
  // Apart from the other errors: it is over once the list was loaded
  const [loadError, setLoadError] = useState('');
  const [isConflict, setIsConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // Whether the user chose to replace the rows with the list that is being loaded. The rows are locked
  // until then, so that nothing can be typed that the answer would replace.
  const [isDiscarding, setIsDiscarding] = useState(false);
  const mustDiscard = useRef(false);
  // How often the list was asked for and saved: an answer that was asked for before the last time is outdated
  const loads = useRef(0);
  const saves = useRef(0);
  const isLocked = isSaving || isDiscarding;

  const load = useCallback(async () => {
    const thisLoad = ++loads.current;
    const savesBefore = saves.current;
    const isOutdated = () => thisLoad !== loads.current;
    const endDiscarding = () => {
      mustDiscard.current = false;
      setIsDiscarding(false);
    };
    try {
      const data = await fetchFontReplacements();
      if (isOutdated()) return;
      if (savesBefore === saves.current) {
        setSaved(data);
        // Keep what the user is typing, with the revision it is based on. The rows of the same list
        // stay too: an empty row is not a change yet
        const isKept = !mustDiscard.current;
        setEdit(prev => (prev && isKept && (isChanged(prev) || prev.revision === data.revision) ? prev : startEdit(data)));
        // Until then, the button to load the list again stays
        if (!isKept) {
          setError('');
          setIsConflict(false);
        }
      }
      endDiscarding();
      setLoadError('');
      const fonts = await fetchFontFamilies();
      if (isOutdated()) return;
      setFamilies(fonts.families);
    } catch (err) {
      if (isOutdated()) return;
      endDiscarding();
      // The list was saved since, and that answer is newer
      if (savesBefore !== saves.current) return;
      setLoadError(`Failed to load the font replacements: ${errorText(err)}`);
    }
  }, []);

  // Also after an upload and after a regeneration, which change the status of the lines
  useEffect(() => {
    if (!isRegenerating) load();
  }, [hasNewFonts, isRegenerating, load]);

  const setRows = change => setEdit(prev => ({...prev, rows: change(prev.rows)}));
  const setRow = (id, change) => setRows(rows => rows.map(row => (row.id === id ? {...row, ...change} : row)));

  const handleSave = async () => {
    const replacements = toList(edit.rows);
    setError('');
    setLoadError('');
    setIsConflict(false);
    if (replacements.some(({font, replacement}) => !font || !replacement)) {
      setError('Enter both the missing font and the font to use instead.');
      return;
    }
    setIsSaving(true);
    const loadsBefore = loads.current;
    try {
      const data = await saveFontReplacements(edit.revision, replacements);
      saves.current++;
      setLoadError('');
      setSaved(data);
      setEdit(startEdit(data));
      // A regeneration ended while saving, and this answer may have the status from before
      if (loadsBefore !== loads.current) load();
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
    mustDiscard.current = true;
    setIsDiscarding(true);
    await load();
  };

  const statusText = row => {
    const [item] = toList([row]);
    if (!item) return '';
    const status = saved.replacements.find(line => isSame(line, item))?.status;
    // The font lists are written before the services have restarted
    if (isRegenerating && (status === 'active' || status === 'pending')) return 'Regenerating…';
    return STATUS_TEXT[status] ?? 'Not saved';
  };

  const rows = edit?.rows ?? [];

  return (
    <Section
      title='Font Replacements'
      description='Choose which installed font to use when a document asks for a font that is not installed. The document itself is not changed.'
    >
      {rows.length > 0 && (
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
            {rows.map(row => (
              <tr key={row.id}>
                <td>
                  <Input
                    aria-label='Missing font'
                    value={row.font}
                    onChange={font => setRow(row.id, {font})}
                    disabled={isLocked}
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
                    disabled={isLocked}
                  />
                </td>
                <td>{statusText(row)}</td>
                <td>
                  <button
                    className={styles.removeButton}
                    onClick={() => setRows(rows => rows.filter(({id}) => id !== row.id))}
                    disabled={isLocked}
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
      {edit && rows.length === 0 && <p className={styles.empty}>No font replacements</p>}

      <div className={styles.notes} role='status'>
        {(loadError || error) && (
          <Note type='warning'>
            {loadError || error}
            {isConflict && (
              <button className={styles.linkButton} onClick={handleDiscard} disabled={isLocked}>
                Discard my changes and load the list again
              </button>
            )}
          </Note>
        )}
        {saved?.needsRegeneration && !isRegenerating && <Note>The saved font replacements take effect after the next regeneration.</Note>}
      </div>

      <div className={styles.buttons}>
        <button className={styles.addButton} onClick={() => setRows(rows => [...rows, newRow('', '', true)])} disabled={!edit || isLocked}>
          Add Replacement
        </button>
        <Button onClick={handleSave} disabled={!edit || isLocked || !isChanged(edit)} disableResult={true}>
          Save Changes
        </Button>
      </div>
    </Section>
  );
}

export default FontReplacements;
