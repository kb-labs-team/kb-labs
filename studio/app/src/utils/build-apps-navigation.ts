/**
 * @module @kb-labs/studio-app/utils/build-apps-navigation
 * Pure transform: Apps items + plugin section hints + user diff preferences → grouped NavigationItem[].
 */

import {
  STUDIO_NAVIGATION_SECTIONS,
  normalizeStudioNavigationSection,
  type StudioNavigationSection,
} from '@kb-labs/plugin-contracts/studio-navigation';
import type { NavigationItem } from '@/components/ui';
import type { NavigationPreferences } from './navigation-settings-migration';

export interface AppNavigationEntry {
  item: NavigationItem;
  section: StudioNavigationSection;
}

export interface OrderedNavigationSection {
  id: string;
  label: string;
  builtin: boolean;
}

/** Return built-in and personal sections in the user's effective display order. */
export function getOrderedSections(
  prefs: Pick<NavigationPreferences, 'customSections' | 'sectionOrder'>,
  builtinSections: readonly { id: string; label: string }[] = STUDIO_NAVIGATION_SECTIONS,
): OrderedNavigationSection[] {
  const byId = new Map<string, OrderedNavigationSection>();
  for (const section of builtinSections) {
    byId.set(section.id, { id: section.id, label: section.label, builtin: true });
  }
  for (const section of prefs.customSections) {
    if (!byId.has(section.id)) {
      byId.set(section.id, {
        id: section.id,
        label: section.label.trim() || 'Untitled section',
        builtin: false,
      });
    }
  }

  const ordered: OrderedNavigationSection[] = [];
  const added = new Set<string>();
  const push = (id: string) => {
    if (added.has(id)) { return; }
    const section = byId.get(id);
    if (section) {
      ordered.push(section);
      added.add(id);
    }
  };

  for (const id of prefs.sectionOrder) { push(id); }
  for (const section of builtinSections) { push(section.id); }
  for (const section of prefs.customSections) { push(section.id); }
  return ordered;
}

/** Return the effective section ID for an App, ignoring stale placements. */
export function resolveAppSection(
  key: string,
  declaredSection: StudioNavigationSection,
  prefs: Pick<NavigationPreferences, 'customSections' | 'placement'>,
  builtinSections: readonly { id: string }[] = STUDIO_NAVIGATION_SECTIONS,
): string {
  const validIds = new Set([
    ...builtinSections.map((s) => s.id),
    ...prefs.customSections.map((s) => s.id),
  ]);
  const override = prefs.placement[key];
  if (override && validIds.has(override)) { return override; }
  const normalized = normalizeStudioNavigationSection(declaredSection);
  return validIds.has(normalized) ? normalized : 'other';
}

/**
 * Group visible Apps under built-in and personal sections.
 *
 * - Hidden items are omitted
 * - Valid `placement[key]` overrides the plugin's declared section; stale keys are ignored
 * - Sections follow `sectionOrder` (then missing built-in sections, then missing custom sections)
 * - Empty sections are omitted
 * - Apps inside each section are sorted alphabetically by label
 */
export function buildAppsNavigation(
  entries: AppNavigationEntry[],
  prefs: Pick<NavigationPreferences, 'customSections' | 'sectionOrder' | 'placement' | 'hidden'>,
  builtinSections: readonly { id: string; label: string }[] = STUDIO_NAVIGATION_SECTIONS,
): NavigationItem[] {
  const hidden = new Set(prefs.hidden);
  const sections = getOrderedSections(prefs, builtinSections);
  const buckets = new Map<string, NavigationItem[]>(sections.map((section) => [section.id, []]));
  const seenKeys = new Set<string>();

  for (const entry of entries) {
    const { key } = entry.item;
    if (hidden.has(key) || seenKeys.has(key)) { continue; }
    seenKeys.add(key);

    const sectionId = resolveAppSection(key, entry.section, prefs, builtinSections);
    const bucket = buckets.get(sectionId) ?? buckets.get('other');
    if (bucket) {
      bucket.push(entry.item);
    }
  }

  const result: NavigationItem[] = [];
  for (const section of sections) {
    const children = buckets.get(section.id) ?? [];
    if (children.length === 0) { continue; }
    children.sort((a, b) => a.label.localeCompare(b.label));
    result.push({
      key: `section-${section.id}`,
      label: section.label,
      type: 'group',
      children,
    });
  }

  return result;
}
