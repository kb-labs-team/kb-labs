export type MarkdownSegment =
  | { kind: 'markdown'; content: string }
  | { kind: 'mermaid'; content: string };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;

/**
 * Splits a Markdown document into plain Markdown segments and fenced Mermaid
 * diagram blocks, respecting CommonMark fence characters and lengths so
 * examples inside outer fences are left untouched.
 */
export function splitMarkdownMermaid(markdown: string): MarkdownSegment[] {
  if (!markdown) {
    return [];
  }
  const lines = markdown.split(/\r?\n/);
  const segments: MarkdownSegment[] = [];
  let mdLines: string[] = [];
  let mermaidLines: string[] = [];

  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;
  let inMermaid = false;

  const flushMarkdown = () => {
    const content = mdLines.join('\n');
    if (content.length > 0) {
      segments.push({ kind: 'markdown', content });
    }
    mdLines = [];
  };

  for (const line of lines) {
    if (!activeFenceChar) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open) {
        const fence = open[1]!;
        const info = open[2]!.trim().toLowerCase();
        const lang = info.split(/\s+/)[0] ?? '';
        activeFenceChar = fence[0]!;
        activeFenceLen = fence.length;
        if (lang === 'mermaid') {
          flushMarkdown();
          inMermaid = true;
          mermaidLines = [];
          continue;
        }
      }
      mdLines.push(line);
      continue;
    }

    const closeRe = new RegExp(`^ {0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
    if (closeRe.test(line)) {
      if (inMermaid) {
        const content = mermaidLines.join('\n').trim();
        if (content.length > 0) {
          segments.push({ kind: 'mermaid', content });
        }
        mermaidLines = [];
        inMermaid = false;
      } else {
        mdLines.push(line);
      }
      activeFenceChar = null;
      activeFenceLen = 0;
      continue;
    }

    if (inMermaid) {
      mermaidLines.push(line);
    } else {
      mdLines.push(line);
    }
  }

  if (inMermaid) {
    // Unclosed mermaid fence: fall back to literal markdown so nothing is dropped.
    const fence = activeFenceChar!.repeat(activeFenceLen);
    mdLines.push(`${fence}mermaid`, ...mermaidLines);
  }
  flushMarkdown();
  return segments;
}
