import React, { useMemo, useState } from 'react';
import {
  UIInput,
  UIModal,
  UITabs,
  UITag,
} from '@kb-labs/sdk/studio';
import {
  listBuiltinSchemas,
  type BuiltinStepSchema,
} from '@kb-labs/workflow-contracts/authoring';
import { Search } from 'lucide-react';
import type { CatalogWorkflowEntry } from '../api/authoring-client';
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
      if (activeTab === 'builtins' && entry.kind !== 'builtin') {return false;}
      if (activeTab === 'plugins' && entry.kind !== 'plugin') {return false;}
      if (activeTab === 'workflows' && entry.kind !== 'workflow') {return false;}
      if (!q) {return true;}
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.subtitle.toLowerCase().includes(q) ||
        entry.desc.toLowerCase().includes(q) ||
        entry.badge.toLowerCase().includes(q)
      );
    });
  }, [allEntries, activeTab, query]);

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

  const tabItems = useMemo(
    () =>
      (['all', 'builtins', 'plugins', 'workflows'] as const).map((id) => ({
        key: id,
        label: t(`palette.tab.${id}`),
        testId: `palette-tab-${id}`,
        children: null,
      })),
    [t],
  );

  return (
    <UIModal
      open={open}
      title={t('palette.title')}
      description={`${t('palette.sectionBuiltins')} · ${targetJobKey}${catalogLoading ? ' · …' : ''}`}
      width={500}
      footer={null}
      destroyOnHidden
      testId="step-palette"
      onCancel={onClose}
    >
      <div className={styles.paletteBody} onKeyDown={handleKeyDown}>
        <UIInput
          autoFocus
          allowClear
          prefix={<Search size={14} aria-hidden="true" />}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setActiveIndex(0);
          }}
          placeholder={t('palette.searchPlaceholder')}
          aria-label={t('palette.searchPlaceholder')}
          data-testid="step-palette-search"
        />

        <UITabs
          size="sm"
          activeKey={activeTab}
          items={tabItems}
          onChange={(key) => {
            setActiveTab(key as PaletteTab);
            setActiveIndex(0);
          }}
        />

        <div
          role="listbox"
          aria-label={t('palette.sectionBuiltins')}
          className={styles.paletteList}
        >
          {filtered.length === 0 ? (
            <div className={styles.paletteEmpty}>{t('palette.empty')}</div>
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
                <div className={styles.paletteItemTop}>
                  <span className={styles.paletteItemTitle}>{entry.title}</span>
                  <UITag variant="neutral" className={styles.compactTag}>{entry.badge}</UITag>
                </div>
                <span className={styles.stepSublabel}>{entry.subtitle}</span>
                {entry.desc && <span className={styles.paletteItemDesc}>{entry.desc}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </UIModal>
  );
};
