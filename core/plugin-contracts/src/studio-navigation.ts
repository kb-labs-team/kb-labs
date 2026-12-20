/**
 * Browser-safe Studio Apps navigation section contract.
 * Kept free of Node imports so Studio and docs bundles can import it directly.
 */

/**
 * Closed list of built-in Studio Apps navigation sections.
 * Plugins declare a hint from this list; unknown or omitted values resolve to `'other'`.
 */
export const STUDIO_NAVIGATION_SECTIONS = [
  { id: 'work', label: 'Work' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'insights', label: 'Insights' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'other', label: 'Other' },
] as const;

export type StudioNavigationSection = (typeof STUDIO_NAVIGATION_SECTIONS)[number]['id'];

const STUDIO_NAVIGATION_SECTION_IDS: ReadonlySet<string> = new Set(
  STUDIO_NAVIGATION_SECTIONS.map((section) => section.id),
);

/** Normalize an untrusted section value to a valid `StudioNavigationSection` (fallback: `'other'`). */
export function normalizeStudioNavigationSection(value: unknown): StudioNavigationSection {
  return typeof value === 'string' && STUDIO_NAVIGATION_SECTION_IDS.has(value)
    ? (value as StudioNavigationSection)
    : 'other';
}

/** Plugin-level Studio navigation placement hint. */
export interface StudioNavigationConfig {
  /** Built-in section ID where the plugin appears by default inside Apps. */
  section?: StudioNavigationSection;
}
