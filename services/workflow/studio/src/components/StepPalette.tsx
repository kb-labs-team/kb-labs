import React, { useMemo, useRef, useState } from 'react';
import {
  listBuiltinSchemas,
  type BuiltinStepSchema,
} from '@kb-labs/workflow-contracts/authoring';
import { Search, X } from 'lucide-react';
import { useDialogFocus } from '../hooks/use-dialog-focus';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export interface StepPaletteProps {
  open: boolean;
  targetJobKey: string;
  t: TranslateFn;
  onSelectBuiltin: (schema: BuiltinStepSchema) => void;
  onClose: () => void;
}

export const StepPalette: React.FC<StepPaletteProps> = ({
  open,
  targetJobKey,
  t,
  onSelectBuiltin,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(open, dialogRef, onClose);

  const builtins = useMemo(() => listBuiltinSchemas(), []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return builtins;
    }
    return builtins.filter((schema) => {
      const title = t(schema.titleKey).toLowerCase();
      const desc = t(schema.descriptionKey).toLowerCase();
      return (
        schema.uses.toLowerCase().includes(q) ||
        title.includes(q) ||
        desc.includes(q)
      );
    });
  }, [builtins, query, t]);

  if (!open) {
    return null;
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => Math.min(filtered.length - 1, prev + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = filtered[activeIndex];
      if (chosen) {
        onSelectBuiltin(chosen);
      }
    }
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.overlayBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('palette.title')}
      data-testid="step-palette"
      onKeyDown={handleKeyDown}
    >
      <div className={styles.paletteModal}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 12px',
            borderBottom: '1px solid var(--border-primary, #27272a)',
          }}
        >
          <Search size={14} aria-hidden="true" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder={t('palette.searchPlaceholder')}
            aria-label={t('palette.searchPlaceholder')}
            className={styles.input}
            style={{ border: 0, padding: '4px 0' }}
            data-testid="step-palette-search"
          />
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('palette.close')}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>

        <div
          style={{
            padding: '6px 12px',
            fontSize: 11,
            color: 'var(--text-tertiary, #71717a)',
            borderBottom: '1px solid var(--border-primary, #27272a)',
          }}
        >
          {t('palette.sectionBuiltins')} · {targetJobKey}
        </div>

        <div role="listbox" aria-label={t('palette.sectionBuiltins')}>
          {filtered.length === 0 ? (
            <div style={{ padding: 16, fontSize: 12, color: 'var(--text-tertiary, #71717a)' }}>
              {t('palette.empty')}
            </div>
          ) : (
            filtered.map((schema, index) => (
              <button
                key={schema.uses}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={`${styles.paletteItem} ${
                  index === activeIndex ? styles.paletteItemActive : ''
                }`}
                onClick={() => onSelectBuiltin(schema)}
                data-testid={`palette-item-${schema.uses}`}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    width: '100%',
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{t(schema.titleKey)}</span>
                  <span className={styles.trustBadge}>
                    {t(`palette.badge.${schema.testBehavior}`)}
                  </span>
                </div>
                <span className={styles.stepSublabel}>{schema.uses}</span>
                <span style={{ fontSize: 11, color: 'var(--text-secondary, #a1a1aa)' }}>
                  {t(schema.descriptionKey)}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
