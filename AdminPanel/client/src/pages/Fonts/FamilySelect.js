/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {useState} from 'react';
import Input from '../../components/Input/Input';
import styles from './Fonts.module.scss';

// Choose an installed font. A font that was just uploaded is not known yet, so its name can be typed.
function FamilySelect({families, value, onChange, ...props}) {
  const [isTyping, setIsTyping] = useState(false);

  if (isTyping) return <Input {...props} value={value} onChange={onChange} width='100%' placeholder='Name of the font' autoFocus />;

  const handleChange = event => {
    // The last option is "Other font…"
    const isOther = event.target.selectedIndex === event.target.length - 1;
    setIsTyping(isOther);
    onChange(isOther ? '' : event.target.value);
  };

  const options = !value || families.includes(value) ? families : [value, ...families];
  return (
    <select {...props} className={styles.select} value={value} onChange={handleChange}>
      <option value='' disabled hidden>
        Choose a font
      </option>
      {options.map(family => (
        <option key={family} value={family}>
          {family}
        </option>
      ))}
      <option>Other font…</option>
    </select>
  );
}

export default FamilySelect;
