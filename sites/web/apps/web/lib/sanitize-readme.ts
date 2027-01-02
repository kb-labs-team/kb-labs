import React from 'react';

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  tab: '\t',
  newline: '\n',
  sol: '/',
  bsol: '\\',
};

const CONTROL_WS_OR_BACKSLASH = /[\u0000-\u0020\u007f\\]/;
const REFERENCE_DEF_LINE = /^ {0,3}\[([^\]]+)\]:[ \t]*(\S+)(?:[ \t]+.*)?$/;
const FENCE_OPEN_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_LINE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*$/;
const HR_LINE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const BLOCKQUOTE_LINE = /^ {0,3}> ?(.*)$/;
const UL_ITEM_LINE = /^ {0,3}[-*+][ \t]+(.*)$/;
const OL_ITEM_LINE = /^ {0,3}\d+[.)][ \t]+(.*)$/;
const TABLE_SEP_LINE = /^ {0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$|^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;

interface FenceState {
  char: string;
  len: number;
}

function decodeHtmlEntities(input: string): string {
  let current = input;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current.replace(
      /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
      (match, hex?: string, dec?: string, named?: string) => {
        if (hex !== undefined) {
          const code = Number.parseInt(hex, 16);
          if (code >= 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
          return match;
        }
        if (dec !== undefined) {
          const code = Number.parseInt(dec, 10);
          if (code >= 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
          return match;
        }
        if (named !== undefined) {
          const replacement = NAMED_HTML_ENTITIES[named.toLowerCase()];
          if (replacement !== undefined) {
            return replacement;
          }
        }
        return match;
      },
    );
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function unescapeCommonMarkPunct(input: string): string {
  return input.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function stripAngleBrackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripEncodedAngleBrackets(raw: string): string {
  return raw.trim().replace(/^&lt;|&gt;$/gi, '').trim();
}

function matchFenceOpen(line: string): { char: string; len: number; info: string } | null {
  const match = FENCE_OPEN_LINE.exec(line);
  if (!match) {
    return null;
  }
  const marker = match[1]!;
  const info = match[2] ?? '';
  const char = marker[0]!;
  // CommonMark §4.5: backtick fence info strings MUST NOT contain backticks.
  if (char === '`' && info.includes('`')) {
    return null;
  }
  return { char, len: marker.length, info };
}

function isFenceClose(line: string, active: FenceState): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) {
    return false;
  }
  const marker = match[1]!;
  return marker[0] === active.char && marker.length >= active.len;
}

function collectReferenceDefinitions(lines: string[]): Map<string, string> {
  const defs = new Map<string, string>();
  let activeFence: FenceState | null = null;

  for (const line of lines) {
    if (activeFence) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      activeFence = { char: fence.char, len: fence.len };
      continue;
    }

    const refMatch = REFERENCE_DEF_LINE.exec(line);
    if (refMatch) {
      const label = normalizeRefLabel(refMatch[1]!);
      const rawDest = stripAngleBrackets(refMatch[2]!);
      if (label && !defs.has(label)) {
        defs.set(label, rawDest);
      }
    }
  }

  return defs;
}

/**
 * Validates and normalizes an untrusted Markdown link or image URL.
 * Returns `null` for any disallowed scheme, control/whitespace character, or backslash.
 */
export function toSafeReadmeUrl(rawUrl: string, kind: 'link' | 'image'): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  const trimmed = stripAngleBrackets(stripEncodedAngleBrackets(rawUrl));
  if (!trimmed) {
    return null;
  }

  // Reject raw backslashes immediately so CommonMark escapes like `javascript\:`
  // or browser-normalized `/\evil.example` never slip through.
  if (trimmed.includes('\\')) {
    return null;
  }

  const decoded = unescapeCommonMarkPunct(decodeHtmlEntities(trimmed));
  if (!decoded || CONTROL_WS_OR_BACKSLASH.test(decoded)) {
    return null;
  }

  if (decoded.startsWith('#')) {
    return kind === 'link' ? decoded : null;
  }

  if (decoded.startsWith('/')) {
    if (decoded.startsWith('//')) {
      return null;
    }
    return decoded;
  }

  if (/^mailto:/i.test(decoded)) {
    return kind === 'link' ? decoded : null;
  }

  if (/^https?:\/\//i.test(decoded)) {
    try {
      const parsed = new URL(decoded);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return decoded;
      }
      return null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Finds the closing run of backticks with EXACT length `tickLen` (CommonMark §6.1).
 * Returns the start index of the closing run, or -1 if none matches.
 */
function findMatchingBacktickRun(text: string, fromIndex: number, tickLen: number): number {
  let i = fromIndex;
  while (i < text.length) {
    if (text[i] === '`') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '`') {
        runEnd += 1;
      }
      if (runEnd - i === tickLen) {
        return i;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findMatchingClosingBracket(text: string, openIndex: number): number {
  let depth = 1;
  let i = openIndex + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '[') {
      depth += 1;
    } else if (text[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findMatchingClosingParen(text: string, openIndex: number): number {
  let depth = 1;
  let i = openIndex + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '(') {
      depth += 1;
    } else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function extractInlineLinkTarget(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith('<')) {
    const closeAngle = trimmed.indexOf('>');
    if (closeAngle !== -1) {
      return trimmed.slice(1, closeAngle).trim();
    }
  }
  const spaceIdx = trimmed.search(/[ \t\r\n]/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

function normalizeCodeSpanContent(raw: string): string {
  let content = raw.replace(/\r?\n/g, ' ');
  if (
    content.length >= 2 &&
    content.startsWith(' ') &&
    content.endsWith(' ') &&
    /[^ ]/.test(content)
  ) {
    content = content.slice(1, -1);
  }
  return content;
}

const MAX_README_CHARS = 256 * 1024;
const MAX_INLINE_DEPTH = 12;
const MAX_BLOCK_DEPTH = 12;

function renderInline(
  text: string,
  refs: ReadonlyMap<string, string>,
  keyPrefix: string,
  depth = 0,
): React.ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH) {
    return text ? [text] : [];
  }

  const nodes: React.ReactNode[] = [];
  let buffer = '';
  let i = 0;
  let tokenIdx = 0;

  const flush = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = '';
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape for ASCII punctuation
    if (ch === '\\' && i + 1 < text.length && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(text[i + 1]!)) {
      buffer += text[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code span (CommonMark §6.1 exact backtick run matching)
    if (ch === '`') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '`') {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const closeStart = findMatchingBacktickRun(text, runEnd, tickLen);
      if (closeStart !== -1) {
        flush();
        const codeText = normalizeCodeSpanContent(text.slice(runEnd, closeStart));
        nodes.push(React.createElement('code', { key: `${keyPrefix}-c-${tokenIdx++}` }, codeText));
        i = closeStart + tickLen;
        continue;
      }
      buffer += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    // Image: ![alt](url) or ![alt][ref]
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = findMatchingClosingBracket(text, i + 1);
      if (closeBracket !== -1) {
        const alt = text.slice(i + 2, closeBracket);
        const afterBracket = text[closeBracket + 1];
        if (afterBracket === '(') {
          const closeParen = findMatchingClosingParen(text, closeBracket + 1);
          if (closeParen !== -1) {
            const rawTarget = extractInlineLinkTarget(text.slice(closeBracket + 2, closeParen));
            const safeSrc = toSafeReadmeUrl(rawTarget, 'image');
            flush();
            if (safeSrc) {
              nodes.push(
                React.createElement('img', {
                  key: `${keyPrefix}-img-${tokenIdx++}`,
                  src: safeSrc,
                  alt,
                  referrerPolicy: 'no-referrer',
                  loading: 'lazy',
                }),
              );
            }
            i = closeParen + 1;
            continue;
          }
        } else if (afterBracket === '[') {
          const refClose = findMatchingClosingBracket(text, closeBracket + 1);
          if (refClose !== -1) {
            const refLabel = normalizeRefLabel(text.slice(closeBracket + 2, refClose) || alt);
            const rawDest = refs.get(refLabel);
            if (rawDest !== undefined) {
              const safeSrc = toSafeReadmeUrl(rawDest, 'image');
              flush();
              if (safeSrc) {
                nodes.push(
                  React.createElement('img', {
                    key: `${keyPrefix}-img-${tokenIdx++}`,
                    src: safeSrc,
                    alt,
                    referrerPolicy: 'no-referrer',
                    loading: 'lazy',
                  }),
                );
              }
              i = refClose + 1;
              continue;
            }
          }
        }
      }
    }

    // Link: [label](url), [label][ref], [label][], or [label]
    if (ch === '[') {
      const closeBracket = findMatchingClosingBracket(text, i);
      if (closeBracket !== -1) {
        const label = text.slice(i + 1, closeBracket);
        const afterBracket = text[closeBracket + 1];

        if (afterBracket === '(') {
          const closeParen = findMatchingClosingParen(text, closeBracket + 1);
          if (closeParen !== -1) {
            const rawTarget = extractInlineLinkTarget(text.slice(closeBracket + 2, closeParen));
            const safeHref = toSafeReadmeUrl(rawTarget, 'link') ?? '#';
            flush();
            nodes.push(
              React.createElement(
                'a',
                {
                  key: `${keyPrefix}-a-${tokenIdx++}`,
                  href: safeHref,
                  rel: 'noopener noreferrer nofollow',
                },
                ...renderInline(label, refs, `${keyPrefix}-al-${tokenIdx}`, depth + 1),
              ),
            );
            i = closeParen + 1;
            continue;
          }
        } else if (afterBracket === '[') {
          const refClose = findMatchingClosingBracket(text, closeBracket + 1);
          if (refClose !== -1) {
            const refKeyRaw = text.slice(closeBracket + 2, refClose);
            const refLabel = normalizeRefLabel(refKeyRaw || label);
            const rawDest = refs.get(refLabel);
            if (rawDest !== undefined) {
              const safeHref = toSafeReadmeUrl(rawDest, 'link') ?? '#';
              flush();
              nodes.push(
                React.createElement(
                  'a',
                  {
                    key: `${keyPrefix}-a-${tokenIdx++}`,
                    href: safeHref,
                    rel: 'noopener noreferrer nofollow',
                  },
                  ...renderInline(label, refs, `${keyPrefix}-ar-${tokenIdx}`, depth + 1),
                ),
              );
              i = refClose + 1;
              continue;
            }
          }
        } else {
          const refLabel = normalizeRefLabel(label);
          const rawDest = refs.get(refLabel);
          if (rawDest !== undefined) {
            const safeHref = toSafeReadmeUrl(rawDest, 'link') ?? '#';
            flush();
            nodes.push(
              React.createElement(
                'a',
                {
                  key: `${keyPrefix}-a-${tokenIdx++}`,
                  href: safeHref,
                  rel: 'noopener noreferrer nofollow',
                },
                ...renderInline(label, refs, `${keyPrefix}-as-${tokenIdx}`, depth + 1),
              ),
            );
            i = closeBracket + 1;
            continue;
          }
        }
      }
    }

    // Bold: **text** or __text__
    if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
      const marker = ch + ch;
      const closeIdx = text.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        flush();
        nodes.push(
          React.createElement(
            'strong',
            { key: `${keyPrefix}-b-${tokenIdx++}` },
            ...renderInline(text.slice(i + 2, closeIdx), refs, `${keyPrefix}-bl-${tokenIdx}`, depth + 1),
          ),
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic: *text* or _text_
    if (ch === '*' || ch === '_') {
      const prevChar = i > 0 ? text[i - 1]! : '';
      const canOpen = ch === '*' || !/[A-Za-z0-9]/.test(prevChar);
      if (canOpen) {
        let closeIdx = i + 1;
        let found = -1;
        while (closeIdx < text.length) {
          if (text[closeIdx] === '\\') {
            closeIdx += 2;
            continue;
          }
          if (text[closeIdx] === '`') {
            let runEnd = closeIdx;
            while (runEnd < text.length && text[runEnd] === '`') {
              runEnd += 1;
            }
            const matchClose = findMatchingBacktickRun(text, runEnd, runEnd - closeIdx);
            closeIdx = matchClose !== -1 ? matchClose + (runEnd - closeIdx) : runEnd;
            continue;
          }
          if (text[closeIdx] === ch && closeIdx > i + 1) {
            const nextChar = closeIdx + 1 < text.length ? text[closeIdx + 1]! : '';
            if (ch === '*' || !/[A-Za-z0-9]/.test(nextChar)) {
              found = closeIdx;
              break;
            }
          }
          closeIdx += 1;
        }
        if (found !== -1) {
          flush();
          nodes.push(
            React.createElement(
              'em',
              { key: `${keyPrefix}-i-${tokenIdx++}` },
              ...renderInline(text.slice(i + 1, found), refs, `${keyPrefix}-il-${tokenIdx}`, depth + 1),
            ),
          );
          i = found + 1;
          continue;
        }
      }
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return nodes;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 2;
      continue;
    }
    if (trimmed[i] === '`') {
      let runEnd = i;
      while (runEnd < trimmed.length && trimmed[runEnd] === '`') {
        runEnd += 1;
      }
      const closeStart = findMatchingBacktickRun(trimmed, runEnd, runEnd - i);
      if (closeStart !== -1) {
        current += trimmed.slice(i, closeStart + (runEnd - i));
        i = closeStart + (runEnd - i);
        continue;
      }
      current += trimmed.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += trimmed[i]!;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  if (!line.trim()) {
    return true;
  }
  if (matchFenceOpen(line)) {
    return true;
  }
  if (ATX_HEADING_LINE.test(line)) {
    return true;
  }
  if (HR_LINE.test(line)) {
    return true;
  }
  if (BLOCKQUOTE_LINE.test(line)) {
    return true;
  }
  if (UL_ITEM_LINE.test(line) || OL_ITEM_LINE.test(line)) {
    return true;
  }
  if (REFERENCE_DEF_LINE.test(line)) {
    return true;
  }
  if (idx + 1 < lines.length && line.includes('|') && TABLE_SEP_LINE.test(lines[idx + 1]!)) {
    return true;
  }
  return false;
}

function renderBlocks(
  lines: string[],
  refs: ReadonlyMap<string, string>,
  keyPrefix: string,
  depth = 0,
): React.ReactNode[] {
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Skip reference link definitions (already pre-scanned)
    if (REFERENCE_DEF_LINE.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block (CommonMark §4.5)
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      const active: FenceState = { char: fence.char, len: fence.len };
      const lang = fence.info.trim().split(/\s+/)[0] ?? '';
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i]!, active)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      const codeProps = lang && /^[A-Za-z0-9_+-]+$/.test(lang)
        ? { className: `language-${lang}` }
        : undefined;
      blocks.push(
        React.createElement(
          'pre',
          { key: `${keyPrefix}-pre-${blockIdx++}` },
          React.createElement('code', codeProps, codeLines.join('\n')),
        ),
      );
      continue;
    }

    // ATX heading
    const headingMatch = ATX_HEADING_LINE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const content = headingMatch[2] ?? '';
      const key = `${keyPrefix}-h${level}-${blockIdx++}`;
      blocks.push(React.createElement(`h${level}`, { key }, ...renderInline(content, refs, key)));
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_LINE.test(line)) {
      blocks.push(React.createElement('hr', { key: `${keyPrefix}-hr-${blockIdx++}` }));
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_LINE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = BLOCKQUOTE_LINE.exec(lines[i]!);
        if (!qm) {
          break;
        }
        quoteLines.push(qm[1] ?? '');
        i += 1;
      }
      const key = `${keyPrefix}-bq-${blockIdx++}`;
      if (depth >= MAX_BLOCK_DEPTH) {
        blocks.push(
          React.createElement('p', { key }, ...renderInline(quoteLines.join('\n'), refs, key)),
        );
      } else {
        blocks.push(
          React.createElement('blockquote', { key }, ...renderBlocks(quoteLines, refs, key, depth + 1)),
        );
      }
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && line.includes('|') && TABLE_SEP_LINE.test(lines[i + 1]!)) {
      const headerCells = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        bodyRows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const key = `${keyPrefix}-tbl-${blockIdx++}`;
      blocks.push(
        React.createElement(
          'table',
          { key },
          React.createElement(
            'thead',
            null,
            React.createElement(
              'tr',
              null,
              headerCells.map((cell, cIdx) =>
                React.createElement('th', { key: `${key}-th-${cIdx}` }, ...renderInline(cell, refs, `${key}-th-${cIdx}`)),
              ),
            ),
          ),
          bodyRows.length > 0
            ? React.createElement(
                'tbody',
                null,
                bodyRows.map((row, rIdx) =>
                  React.createElement(
                    'tr',
                    { key: `${key}-tr-${rIdx}` },
                    headerCells.map((_, cIdx) =>
                      React.createElement(
                        'td',
                        { key: `${key}-td-${rIdx}-${cIdx}` },
                        ...renderInline(row[cIdx] ?? '', refs, `${key}-td-${rIdx}-${cIdx}`),
                      ),
                    ),
                  ),
                ),
              )
            : null,
        ),
      );
      continue;
    }

    // Unordered list
    if (UL_ITEM_LINE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const lm = UL_ITEM_LINE.exec(lines[i]!);
        if (!lm) {
          break;
        }
        items.push(lm[1] ?? '');
        i += 1;
      }
      const key = `${keyPrefix}-ul-${blockIdx++}`;
      blocks.push(
        React.createElement(
          'ul',
          { key },
          items.map((item, idx) =>
            React.createElement('li', { key: `${key}-li-${idx}` }, ...renderInline(item, refs, `${key}-li-${idx}`)),
          ),
        ),
      );
      continue;
    }

    // Ordered list
    if (OL_ITEM_LINE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const lm = OL_ITEM_LINE.exec(lines[i]!);
        if (!lm) {
          break;
        }
        items.push(lm[1] ?? '');
        i += 1;
      }
      const key = `${keyPrefix}-ol-${blockIdx++}`;
      blocks.push(
        React.createElement(
          'ol',
          { key },
          items.map((item, idx) =>
            React.createElement('li', { key: `${key}-li-${idx}` }, ...renderInline(item, refs, `${key}-li-${idx}`)),
          ),
        ),
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      if (paraLines.length > 0 && isBlockStart(lines, i)) {
        break;
      }
      paraLines.push(lines[i]!);
      i += 1;
    }
    const key = `${keyPrefix}-p-${blockIdx++}`;
    blocks.push(React.createElement('p', { key }, ...renderInline(paraLines.join('\n'), refs, key)));
  }

  return blocks;
}

/**
 * Safely renders untrusted Marketplace README Markdown directly to React elements
 * without MDX compilation, dynamic code evaluation, or `dangerouslySetInnerHTML`.
 */
export function renderSafeReadmeMarkdown(markdown: string): React.ReactNode {
  if (!markdown) {
    return null;
  }
  let bounded = markdown;
  if (markdown.length > MAX_README_CHARS) {
    let cut = MAX_README_CHARS;
    const prevCode = markdown.charCodeAt(cut - 1);
    // Avoid slicing between a UTF-16 high surrogate and its low surrogate pair.
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
    bounded = `${markdown.slice(0, cut)}\n\n… [README truncated]`;
  }
  const lines = bounded.split(/\r?\n/);
  const refs = collectReferenceDefinitions(lines);
  const children = renderBlocks(lines, refs, 'rm');
  return React.createElement(React.Fragment, null, ...children);
}

// ── Backwards-compatible MDX sanitizer (hardened) ────────────────────────────

function neutralizeMarkdownUrlsInProse(input: string, refs: ReadonlyMap<string, string>): string {
  let out = '';
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    // Inline link/image: [label](target)
    if (ch === ']' && input[i + 1] === '(') {
      const closeParen = findMatchingClosingParen(input, i + 1);
      if (closeParen !== -1) {
        const rawTarget = extractInlineLinkTarget(input.slice(i + 2, closeParen));
        if (toSafeReadmeUrl(rawTarget, 'link') === null) {
          out += '](#)';
        } else {
          out += input.slice(i, closeParen + 1);
        }
        i = closeParen + 1;
        continue;
      }
    }

    // Reference link/image: [label][ref]
    if (ch === '[' ) {
      const closeBracket = findMatchingClosingBracket(input, i);
      if (closeBracket !== -1) {
        const label = input.slice(i + 1, closeBracket);
        if (input[closeBracket + 1] === '[') {
          const refClose = findMatchingClosingBracket(input, closeBracket + 1);
          if (refClose !== -1) {
            const refKey = normalizeRefLabel(input.slice(closeBracket + 2, refClose) || label);
            const rawDest = refs.get(refKey);
            if (rawDest !== undefined && toSafeReadmeUrl(rawDest, 'link') === null) {
              out += `[${label}](#)`;
              i = refClose + 1;
              continue;
            }
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function escapeMdxProse(segment: string, refs: ReadonlyMap<string, string>): string {
  const safeUrls = neutralizeMarkdownUrlsInProse(segment, refs);
  return safeUrls
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeParagraphWithExactCodeSpans(
  text: string,
  refs: ReadonlyMap<string, string>,
): string {
  let out = '';
  let proseStart = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '`') {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const closeStart = findMatchingBacktickRun(text, runEnd, tickLen);
      if (closeStart !== -1) {
        out += escapeMdxProse(text.slice(proseStart, i), refs);
        out += text.slice(i, closeStart + tickLen);
        i = closeStart + tickLen;
        proseStart = i;
        continue;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }

  out += escapeMdxProse(text.slice(proseStart), refs);
  return out;
}

function sanitizeNonFenceChunk(chunkLines: string[], refs: ReadonlyMap<string, string>): string[] {
  const cleanedLines = chunkLines.map((line) => {
    if (/^\s*(?:import|export)\b/.test(line)) {
      return '';
    }
    const refMatch = REFERENCE_DEF_LINE.exec(line);
    if (refMatch) {
      const rawDest = refMatch[2]!;
      if (toSafeReadmeUrl(rawDest, 'link') === null) {
        return `[${refMatch[1]!}]: #`;
      }
    }
    return line;
  });

  // Group contiguous non-blank lines so inline code spans spanning multiple
  // lines are paired using exact CommonMark backtick run lengths.
  const out: string[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length === 0) {
      return;
    }
    const sanitized = sanitizeParagraphWithExactCodeSpans(para.join('\n'), refs);
    out.push(...sanitized.split('\n'));
    para = [];
  };

  for (const line of cleanedLines) {
    if (!line.trim()) {
      flushPara();
      out.push(line);
    } else if (/^ {4,}(?:`{3,}|~{3,})/.test(line) || /^ {0,3}`{3,}[^`\n]*`/.test(line)) {
      // CommonMark §4.5: 4+-space indented fence-like lines and backtick fences
      // whose info string contains a backtick MUST NOT start a fenced block OR
      // pair across subsequent lines as a multiline inline code span.
      flushPara();
      out.push(escapeMdxProse(line, refs));
    } else {
      para.push(line);
    }
  }
  flushPara();
  return out;
}

export function sanitizeUntrustedReadmeForMdx(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const refs = collectReferenceDefinitions(lines);
  const result: string[] = [];
  let nonFenceBuffer: string[] = [];
  let activeFence: FenceState | null = null;

  const flushNonFence = () => {
    if (nonFenceBuffer.length === 0) {
      return;
    }
    result.push(...sanitizeNonFenceChunk(nonFenceBuffer, refs));
    nonFenceBuffer = [];
  };

  for (const line of lines) {
    if (activeFence) {
      result.push(line);
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      flushNonFence();
      activeFence = { char: fence.char, len: fence.len };
      result.push(line);
      continue;
    }

    nonFenceBuffer.push(line);
  }

  flushNonFence();
  return result.join('\n');
}
