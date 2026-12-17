import * as React from 'react';
import styles from './UIChoiceGroup.module.css';

export interface UIChoiceOption {
  value: string;
  label: string;
  description?: React.ReactNode;
  preview?: React.ReactNode;
  disabled?: boolean;
}

export interface UIChoiceGroupProps {
  label: string;
  value: string;
  options: UIChoiceOption[];
  onChange: (value: string) => void;
  layout?: 'cards' | 'compact';
}

/** A labelled radio group with full-size clickable choices. */
export function UIChoiceGroup({ label, value, options, onChange, layout = 'cards' }: UIChoiceGroupProps) {
  const name = React.useId();
  return (
    <div role="radiogroup" aria-label={label}
      className={`${styles.group} ${layout === 'compact' ? styles.compact : styles.cards}`}>
      {options.map(option => (
        <label key={option.value} data-choice-card="" data-selected={value === option.value}
          data-disabled={option.disabled || undefined} className={styles.choice}>
          {option.preview && <span className={styles.preview} aria-hidden="true">{option.preview}</span>}
          <span className={styles.labelRow}>
            <input type="radio" name={name} value={option.value} checked={value === option.value}
              disabled={option.disabled} onChange={() => onChange(option.value)} />
            <span className={styles.label}>{option.label}</span>
          </span>
          {option.description && <span className={styles.description}>{option.description}</span>}
        </label>
      ))}
    </div>
  );
}
