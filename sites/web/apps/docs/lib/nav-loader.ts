import { getTabNavigation, TABS, type DocLocale, type NavGroup, type TabId } from './resolved-docs';

export type { NavGroup };

export function buildNavFromContent(locale: string, activeTab?: TabId): NavGroup[] {
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  if (activeTab) {
    return getTabNavigation(safeLocale, activeTab);
  }
  return TABS.flatMap((tab) => getTabNavigation(safeLocale, tab.id));
}
