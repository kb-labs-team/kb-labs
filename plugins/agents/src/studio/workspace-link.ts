export type ClassifiedMarkdownLink =
  | { kind: 'external' }
  | { kind: 'anchor' }
  | { kind: 'studio-route' }
  | { kind: 'viewer'; path: string }
  | { kind: 'workspace-path'; path: string };

const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const VIEWABLE_DOC_EXT_RE = /\.(?:md|mdx|mmd|mermaid|pdf|doc|docx)$/i;

/**
 * Classifies an href emitted from Markdown inside the Agents Studio plugin so
 * relative workspace links never navigate to a broken root route like `/README.md`.
 */
export function classifyMarkdownLink(rawHref: string | null | undefined): ClassifiedMarkdownLink {
  const href = (rawHref ?? '').trim();
  if (!href || href.startsWith('#')) {
    return { kind: 'anchor' };
  }
  if (EXTERNAL_SCHEME_RE.test(href)) {
    return { kind: 'external' };
  }
  if (/^\/(?:p|settings|login|api)\b/.test(href)) {
    return { kind: 'studio-route' };
  }
  const normalized = href
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .split('#')[0] ?? '';
  if (!normalized || normalized.includes('..')) {
    return { kind: 'anchor' };
  }
  const cleanPath = normalized.replace(/:\d+(?::\d+)?$/, '');
  if (cleanPath.startsWith('docs/architecture/') && VIEWABLE_DOC_EXT_RE.test(cleanPath)) {
    return { kind: 'viewer', path: cleanPath };
  }
  return { kind: 'workspace-path', path: normalized };
}
