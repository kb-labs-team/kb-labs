export interface ChangelogSection {
  id: string;
  heading?: string;
  body: string;
  searchText: string;
}

const FALLBACK_CHUNK_SIZE = 6_000;

function stripLeadingChangelogTitle(text: string): string {
  return text.replace(/^\s*#\s+changelog\s*(?:\r?\n|$)/i, '').trim();
}

function splitIntoChunks(content: string): ChangelogSection[] {
  const paragraphs = content.split(/\n{2,}/);
  const sections: ChangelogSection[] = [];
  let buffer = '';

  const flush = () => {
    const trimmed = buffer.trim();
    if (!trimmed) { return; }
    sections.push({
      id: `chunk-${sections.length}`,
      body: trimmed,
      searchText: trimmed.toLowerCase(),
    });
    buffer = '';
  };

  for (const para of paragraphs) {
    if (buffer && buffer.length + para.length + 2 > FALLBACK_CHUNK_SIZE) {
      flush();
    }
    buffer = buffer ? `${buffer}\n\n${para}` : para;
  }
  flush();
  return sections;
}

/**
 * Split a markdown CHANGELOG into release sections on `## ` headings so large
 * changelogs (hundreds of KB) only parse & sanitize visible releases.
 */
export function parseChangelogSections(markdown: string): ChangelogSection[] {
  const cleaned = stripLeadingChangelogTitle(markdown);
  if (!cleaned) {
    return [];
  }

  const headingRegex = /^##\s+(.+)$/gm;
  const matches = Array.from(cleaned.matchAll(headingRegex));
  if (matches.length === 0) {
    return splitIntoChunks(cleaned);
  }

  const sections: ChangelogSection[] = [];
  const preamble = cleaned.slice(0, matches[0]!.index).trim();
  if (preamble) {
    sections.push({
      id: 'preamble',
      body: preamble,
      searchText: preamble.toLowerCase(),
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const start = current.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? cleaned.length) : cleaned.length;
    const heading = current[1]?.trim() ?? '';
    const body = cleaned.slice(start, end).trim();
    sections.push({
      id: `release-${i}-${heading.slice(0, 24)}`,
      heading,
      body,
      searchText: body.toLowerCase(),
    });
  }

  return sections;
}
