import React, { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  listBuiltinSchemas,
  type BuiltinStepSchema,
} from '@kb-labs/workflow-contracts/authoring';
import { Search, X } from 'lucide-react';
import type { CatalogWorkflowEntry } from '../api/authoring-client';
import { useDialogFocus } from '../hooks/use-dialog-focus';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

type PaletteTab = 'all' | 'builtins' | 'plugins' | 'workflows';

type PaletteEntry =
  | { kind: 'builtin'; key: string; schema: BuiltinStepSchema; title: string; subtitle: string; desc: string; badge: string }
  | { kind: 'plugin'; key: string; item: CatalogWorkflowEntry; title: string; subtitle: string; desc: string; badge: string }
  | { kind: 'workflow'; key: string; item: CatalogWorkflowEntry; title: string; subtitle: string; desc: string; badge: string };

export interface StepPaletteProps {
  open: boolean;
  targetJobKey: string;
  catalogItems?: readonly CatalogWorkflowEntry[];
  catalogLoading?: boolean;
  t: TranslateFn;
  onSelectBuiltin: (schema: BuiltinStepSchema) => void;
  onSelectCatalogItem?: (item: CatalogWorkflowEntry) => void;
  onClose: () => void;
}

export const StepPalette: React.FC<StepPaletteProps> = ({
  open,
  targetJobKey,
  catalogItems = [],
  catalogLoading = false,
  t,
  onSelectBuiltin,
  onSelectCatalogItem,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<PaletteTab>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(open, dialogRef, onClose);

  const builtins = useMemo(() => listBuiltinSchemas(), []);

  const allEntries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = builtins.map((schema) => ({
      kind: 'builtin',
      key: schema.uses,
      schema,
      title: t(schema.titleKey),
      subtitle: schema.uses,
      desc: t(schema.descriptionKey),
      badge: t(`palette.badge.${schema.testBehavior}`),
    }));
    for (const item of catalogItems) {
      const isPlugin = item.source === 'manifest' || Boolean(item.pluginId);
      out.push({
        kind: isPlugin ? 'plugin' : 'workflow',
        key: item.id,
        item,
        title: item.name || item.id,
        subtitle: item.id,
        desc: item.description ?? '',
        badge: isPlugin ? (item.pluginId ?? t('palette.tab.plugins')) : t('palette.tab.workflows'),
      });
    }
    return out;
  }, [builtins, catalogItems, t]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (activeTab === 'builtins' && entry.kind !== 'builtin') return false;
      if (activeTab === 'plugins' && entry.kind !== 'plugin') return false;
      if (activeTab === 'workflows' && entry.kind !== 'workflow') return false;
      if (!q) return true;
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.subtitle.toLowerCase().includes(q) ||
        entry.desc.toLowerCase().includes(q) ||
        entry.badge.toLowerCase().includes(q)
      );
    });
  }, [allEntries, activeTab, query]);

  if (!open) {
    return null;
  }

  const pickEntry = (entry: PaletteEntry) => {
    if (entry.kind === 'builtin') {
      onSelectBuiltin(entry.schema);
    } else {
      onSelectCatalogItem?.(entry.item);
    }
  };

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
        pickEntry(chosen);
      }
    }
  };

  const tabs: Array<{ id: PaletteTab; label: string }> = [
    { id: 'all', label: t('palette.tab.all') },
    { id: 'builtins', label: t('palette.tab.builtins') },
    { id: 'plugins', label: t('palette.tab.plugins') },
    { id: 'workflows', label: t('palette.tab.workflows') },
  ];

  const content = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.overlayBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('palette.title')}
      data-testid="step-palette"
      onKeyDown={handleKeyDown}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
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

        <div className={styles.paletteTabs} role="tablist" aria-label={t('palette.title')}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`${styles.paletteTabBtn} ${
                activeTab === tab.id ? styles.paletteTabBtnActive : ''
              }`}
              onClick={() => {
                setActiveTab(tab.id);
                setActiveIndex(0);
              }}
              data-testid={`palette-tab-${tab.id}`}
            >
              {tab.label}
            </button>
          ))}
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
          {catalogLoading ? ' · …' : ''}
        </div>

        <div
          role="listbox"
          aria-label={t('palette.sectionBuiltins')}
          style={{ maxHeight: '55vh', overflowY: 'auto' }}
        >
          {filtered.length === 0 ? (
            <div style={{ padding: 16, fontSize: 12, color: 'var(--text-tertiary, #71717a)' }}>
              {t('palette.empty')}
            </div>
          ) : (
            filtered.map((entry, index) => (
              <button
                key={`${entry.kind}:${entry.key}`}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={`${styles.paletteItem} ${
                  index === activeIndex ? styles.paletteItemActive : ''
                }`}
                onClick={() => pickEntry(entry)}
                data-testid={`palette-item-${entry.key}`}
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
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{entry.title}</span>
                  <span className={styles.trustBadge}>{entry.badge}</span>
                </div>
                <span className={styles.stepSublabel}>{entry.subtitle}</span>
                {entry.desc && (
                  <span style={{ fontSize: 11, color: 'var(--text-secondary, #a1a1aa)' }}>
                    {entry.desc}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
