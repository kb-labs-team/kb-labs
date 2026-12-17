import * as React from 'react';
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
  navigation: { label: 'Navigation', icon: Navigation },
  plugin: { label: 'Apps', icon: Box },
  page: { label: 'Pages', icon: FileText },
  widget: { label: 'Widgets', icon: Activity },
  workflow: { label: 'Workflows', icon: BarChart },
  action: { label: 'Actions', icon: Zap },
  setting: { label: 'Settings', icon: Settings },
} as const;

export function KBQuickSearch({ open, onClose, items, onNavigate, placeholder }: KBQuickSearchProps) {
  const commands = React.useMemo<UICommandPaletteItem[]>(() => items.map(item => {
    const { label, icon: Icon } = categories[item.category];
    return {
      id: item.id,
      label: item.category === 'navigation' ? item.title.replace(/^Go to /, '') : item.title,
      section: label,
      description: item.description,
      keywords: [...(item.keywords ?? []), item.path],
      icon: item.icon ?? <Icon size={16} strokeWidth={1.7} />,
      context: item.category === 'plugin' ? item.description : undefined,
      shortcut: item.badge,
      onSelect: () => onNavigate(item.path),
    };
  }), [items, onNavigate]);

  return <UICommandPalette open={open} onClose={onClose} items={commands} placeholder={placeholder} />;
}
