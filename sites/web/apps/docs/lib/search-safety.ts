export const ALLOWED_SEARCH_LOCALES: ReadonlySet<string> = new Set(['en', 'ru']);

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function parseSearchLocale(raw: string | null): string | null {
  if (raw === null) {
    return 'en';
  }
  if (!ALLOWED_SEARCH_LOCALES.has(raw)) {
    return null;
  }
  return raw;
}

export function isSafeRelativeSlug(slug: string): boolean {
  return slug.startsWith('/') && !slug.startsWith('//') && !/[\u0000-\u0020\u007f\\]/.test(slug);
}

export function splitHighlightedSegments(text: string, query: string): HighlightSegment[] {
  const trimmed = query.trim().slice(0, 120);
  if (!trimmed) {
    return [{ text, match: false }];
  }
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(escaped, 'gi');
  const segments: HighlightSegment[] = [];
  let cursor = 0;

  for (const hit of text.matchAll(matcher)) {
    const start = hit.index ?? 0;
    const value = hit[0];
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), match: false });
    }
    if (value) {
      segments.push({ text: value, match: true });
    }
    cursor = start + value.length;
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length > 0 ? segments : [{ text, match: false }];
}
