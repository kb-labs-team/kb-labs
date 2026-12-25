import { describe, expect, it } from 'vitest';
import { splitMarkdownMermaid } from '../../src/studio/markdown-mermaid.js';

describe('splitMarkdownMermaid', () => {
  it('extracts inline mermaid fenced blocks while preserving surrounding markdown', () => {
    const md = [
      '# Architecture',
      '',
      'Intro paragraph.',
      '',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      'After diagram.',
    ].join('\n');

    expect(splitMarkdownMermaid(md)).toEqual([
      { kind: 'markdown', content: '# Architecture\n\nIntro paragraph.\n' },
      { kind: 'mermaid', content: 'flowchart LR\n  A --> B' },
      { kind: 'markdown', content: '\nAfter diagram.' },
    ]);
  });

  it('ignores mermaid fences nested inside longer outer code fences', () => {
    const md = [
      '````markdown',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '````',
    ].join('\n');

    expect(splitMarkdownMermaid(md)).toEqual([
      { kind: 'markdown', content: md },
    ]);
  });

  it('falls back to markdown for unclosed mermaid fences', () => {
    const md = '```mermaid\nflowchart TD\n  A --> B';
    expect(splitMarkdownMermaid(md)).toEqual([
      { kind: 'markdown', content: md },
    ]);
  });
});
