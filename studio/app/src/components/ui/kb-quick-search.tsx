import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UICommandPalette, UIIcon, type UICommandPaletteItem } from '@kb-labs/studio-ui-kit';

export interface SearchableItem {
  id: string;
  title: string;
  description?: string;
  keywords?: string[];
  category: 'page' | 'plugin' | 'widget' | 'workflow' | 'setting' | 'navigation' | 'action';
  path: string;
  icon?: React.ReactNode;
  badge?: string;
}

export interface KBQuickSearchProps {
  open: boolean;
  onClose: () => void;
  items: SearchableItem[];
  onNavigate: (path: string) => void;
  placeholder?: string;
}

const categories = {
  navigation: { key: 'navigation', defaultLabel: 'Navigation', icon: 'navigation' },
  plugin: { key: 'apps', defaultLabel: 'Apps', icon: 'box' },
  page: { key: 'pages', defaultLabel: 'Pages', icon: 'file-text' },
  widget: { key: 'widgets', defaultLabel: 'Widgets', icon: 'activity' },
  workflow: { key: 'workflows', defaultLabel: 'Workflows', icon: 'bar-chart' },
  action: { key: 'actions', defaultLabel: 'Actions', icon: 'zap' },
  setting: { key: 'settings', defaultLabel: 'Settings', icon: 'settings' },
} as const;

export function KBQuickSearch({ open, onClose, items, onNavigate, placeholder }: KBQuickSearchProps) {
  const { t } = useLocale();
  const commands = React.useMemo<UICommandPaletteItem[]>(() => items.map(item => {
    const { key, defaultLabel, icon } = categories[item.category];
    return {
      id: item.id,
      label: item.category === 'navigation' ? item.title.replace(/^Go to /, '') : item.title,
      section: t(`shell.quickSearch.categories.${key}`, undefined, defaultLabel),
      description: item.description,
      keywords: [...(item.keywords ?? []), item.path],
      icon: item.icon ?? <UIIcon name={icon} size="base" />,
      context: item.category === 'plugin' ? item.description : undefined,
      shortcut: item.badge,
      onSelect: () => onNavigate(item.path),
    };
  }), [items, onNavigate, t]);

  return <UICommandPalette open={open} onClose={onClose} items={commands} placeholder={placeholder} />;
}
