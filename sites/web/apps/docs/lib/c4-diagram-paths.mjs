import { existsSync, readFileSync } from 'node:fs';

const DIAGRAM_KEY_RE = /^ {2}'([a-z0-9-]+)':\s*\{/gm;
const EXPORT_FN_RE = /\nexport function\b/;
const PATHS_BLOCK_RE = /paths:\s*\[([^\]]*)\]/g;
const QUOTED_STRING_RE = /['"]([^'"]+)['"]/g;
const MDX_C4_USAGE_RE = /<C4Diagram\s+[^>]*id="([^"]+)"/g;

/**
 * Extract diagram IDs and deduplicated repo-relative `paths` arrays from `lib/c4-diagrams.ts`.
 * Pure Node ESM with zero external dependencies so audit and staleness scripts can share it.
 */
export function extractC4DiagramPaths(c4FilePath) {
  const diagrams = new Map();
  const allEntries = [];
  if (!existsSync(c4FilePath)) {
    return { diagrams, allEntries };
  }

  const raw = readFileSync(c4FilePath, 'utf8');
  const exportMatch = raw.match(EXPORT_FN_RE);
  const bodyEnd = exportMatch ? exportMatch.index : raw.length;
  const body = raw.slice(0, bodyEnd);

  const keys = [];
  for (const match of body.matchAll(DIAGRAM_KEY_RE)) {
    keys.push({ diagramId: match[1], start: match.index });
  }

  for (let i = 0; i < keys.length; i += 1) {
    const { diagramId, start } = keys[i];
    const end = i + 1 < keys.length ? keys[i + 1].start : body.length;
    const section = body.slice(start, end);
    const seen = new Set();

    for (const block of section.matchAll(PATHS_BLOCK_RE)) {
      for (const quoted of block[1].matchAll(QUOTED_STRING_RE)) {
        const relPath = quoted[1].trim();
        if (!relPath || seen.has(relPath)) continue;
        seen.add(relPath);
        allEntries.push({ diagramId, path: relPath });
      }
    }

    diagrams.set(diagramId, [...seen]);
  }

  return { diagrams, allEntries };
}

/**
 * Extract unique `<C4Diagram id="..." />` diagram IDs referenced in an MDX document.
 */
export function extractC4DiagramUsagesFromMdx(mdxContent) {
  const ids = new Set();
  for (const match of mdxContent.matchAll(MDX_C4_USAGE_RE)) {
    ids.add(match[1]);
  }
  return [...ids];
}
