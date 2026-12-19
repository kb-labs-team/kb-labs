/**
 * @module @kb-labs/studio-app/utils/navigation-settings-migration
 * Pure normalization and legacy migration for personal Studio navigation settings.
 */

import { STUDIO_NAVIGATION_SECTIONS } from '@kb-labs/plugin-contracts/studio-navigation';

export interface CustomNavigationSection {
  id: string;
  label: string;
}

export interface NavigationPreferences {
  pinnedKeys: string[];
  customSections: CustomNavigationSection[];
  sectionOrder: string[];
  placement: Record<string, string>;
  hidden: string[];
  expanded: string[];
}

export const EMPTY_NAVIGATION_PREFERENCES: NavigationPreferences = {
  pinnedKeys: [],
  customSections: [],
  sectionOrder: [],
  placement: {},
  hidden: [],
  expanded: [],
};

interface LegacyNavigationCategory {
  id?: unknown;
  label?: unknown;
  order?: unknown;
  itemKeys?: unknown;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) { return []; }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && !seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return {}; }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

function asCustomSections(value: unknown): CustomNavigationSection[] {
  if (!Array.isArray(value)) { return []; }
  const seen = new Set<string>();
  const result: CustomNavigationSection[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') { continue; }
    const candidate = entry as { id?: unknown; label?: unknown };
    if (typeof candidate.id !== 'string' || !candidate.id || seen.has(candidate.id)) { continue; }
    seen.add(candidate.id);
    result.push({
      id: candidate.id,
      label: typeof candidate.label === 'string' ? candidate.label : '',
    });
  }
  return result;
}

/**
 * Migrate raw navigation settings (including legacy `categories`) into the
 * diff-based `NavigationPreferences` shape.
 */
export function migrateNavigationSettings(
  raw: unknown,
  builtinSections: readonly { id: string }[] = STUDIO_NAVIGATION_SECTIONS,
): NavigationPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      pinnedKeys: [],
      customSections: [],
      sectionOrder: [],
      placement: {},
      hidden: [],
      expanded: [],
    };
  }

  const input = raw as Record<string, unknown>;
  const pinnedKeys = asStringArray(input.pinnedKeys);
  const hidden = asStringArray(input.hidden);
  const expanded = asStringArray(input.expanded);
  const customSections = asCustomSections(input.customSections);
  const placement = asStringRecord(input.placement);
  const sectionOrder = asStringArray(input.sectionOrder);

  if (Array.isArray(input.categories) && input.categories.length > 0) {
    const legacy = input.categories
      .filter((entry): entry is LegacyNavigationCategory => Boolean(entry) && typeof entry === 'object')
      .map((entry, index) => ({
        id: typeof entry.id === 'string' ? entry.id : '',
        label: typeof entry.label === 'string' ? entry.label : '',
        order: typeof entry.order === 'number' && Number.isFinite(entry.order) ? entry.order : index,
        itemKeys: asStringArray(entry.itemKeys),
      }))
      .filter((entry) => entry.id.length > 0)
      .sort((a, b) => a.order - b.order);

    if (legacy.length > 0) {
      const existingSectionIds = new Set(customSections.map((s) => s.id));
      for (const cat of legacy) {
        if (!existingSectionIds.has(cat.id)) {
          customSections.push({ id: cat.id, label: cat.label });
          existingSectionIds.add(cat.id);
        }
        for (const itemKey of cat.itemKeys) {
          if (!(itemKey in placement)) {
            placement[itemKey] = cat.id;
          }
        }
      }

      if (sectionOrder.length === 0) {
        const merged = [
          ...builtinSections.map((s) => s.id),
          ...legacy.map((cat) => cat.id),
        ];
        const seen = new Set<string>();
        for (const id of merged) {
          if (!seen.has(id)) {
            seen.add(id);
            sectionOrder.push(id);
          }
        }
      }
    }
  }

  return {
    pinnedKeys,
    customSections,
    sectionOrder,
    placement,
    hidden,
    expanded,
  };
}
