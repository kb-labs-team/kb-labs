import type { NavigationItem } from '@/components/ui';

/** Resolve saved pins against the currently available contributions. */
export function splitPinnedNavigation(items: NavigationItem[], keys: string[]) {
  const byKey = new Map(items.map(item => [item.key, item]));
  const seen = new Set<string>();
  const pinned: NavigationItem[] = [];
  for (const key of keys) {
    const item = byKey.get(key);
    if (item && !seen.has(key)) {
      pinned.push(item);
      seen.add(key);
    }
  }
  return { pinned, remaining: items.filter(item => !seen.has(item.key)) };
}
