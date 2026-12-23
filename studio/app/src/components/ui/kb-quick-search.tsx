import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UICommandPalette, type UICommandPaletteItem } from '@kb-labs/studio-ui-kit';
import { Activity, BarChart, Box, FileText, Navigation, Settings, Zap } from 'lucide-react';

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
  navigation: { key: 'navigation', defaultLabel: 'Navigation', icon: Navigation },
  plugin: { key: 'apps', defaultLabel: 'Apps', icon: Box },
  page: { key: 'pages', defaultLabel: 'Pages', icon: FileText },
  widget: { key: 'widgets', defaultLabel: 'Widgets', icon: Activity },
  workflow: { key: 'workflows', defaultLabel: 'Workflows', icon: BarChart },
  action: { key: 'actions', defaultLabel: 'Actions', icon: Zap },
  setting: { key: 'settings', defaultLabel: 'Settings', icon: Settings },
} as const;

export function KBQuickSearch({ open, onClose, items, onNavigate, placeholder }: KBQuickSearchProps) {
  const { t } = useLocale();
  const commands = React.useMemo<UICommandPaletteItem[]>(() => items.map(item => {
    const { key, defaultLabel, icon: Icon } = categories[item.category];
    return {
      id: item.id,
      label: item.category === 'navigation' ? item.title.replace(/^Go to /, '') : item.title,
      section: t(`shell.quickSearch.categories.${key}`, undefined, defaultLabel),
      description: item.description,
      keywords: [...(item.keywords ?? []), item.path],
      icon: item.icon ?? <Icon size={16} strokeWidth={1.7} />,
      context: item.category === 'plugin' ? item.description : undefined,
      shortcut: item.badge,
      onSelect: () => onNavigate(item.path),
    };
  }), [items, onNavigate, t]);

  return <UICommandPalette open={open} onClose={onClose} items={commands} placeholder={placeholder} />;
}
