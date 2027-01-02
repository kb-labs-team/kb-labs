import { describe, expect, it } from 'vitest';
import { classifyMarkdownLink, extractWorkspaceFileReferences } from './workspace-link';

describe('workspace-link (S-511.4)', () => {
  it('classifies relative paths with line and range suffixes cleanly', () => {
    expect(classifyMarkdownLink('src/index.ts')).toEqual({
      kind: 'workspace-file',
      path: 'src/index.ts',
    });
    expect(classifyMarkdownLink('./src/app.ts:42')).toEqual({
      kind: 'workspace-file',
      path: 'src/app.ts',
      highlightLines: { start: 42, end: 42 },
    });
    expect(classifyMarkdownLink('src/app.ts:10-25')).toEqual({
      kind: 'workspace-file',
      path: 'src/app.ts',
      highlightLines: { start: 10, end: 25 },
    });
    expect(classifyMarkdownLink('src/app.ts:42:7')).toEqual({
      kind: 'workspace-file',
      path: 'src/app.ts',
      highlightLines: { start: 42, end: 42 },
    });
    expect(classifyMarkdownLink('src/app.ts#L12')).toEqual({
      kind: 'workspace-file',
      path: 'src/app.ts',
      highlightLines: { start: 12, end: 12 },
    });
    expect(classifyMarkdownLink('src/app.ts#L12-L30')).toEqual({
      kind: 'workspace-file',
      path: 'src/app.ts',
      highlightLines: { start: 12, end: 30 },
    });
  });

  it('isolates external URLs, anchors, studio routes, architecture viewer docs, and traversal attempts', () => {
    expect(classifyMarkdownLink('https://example.com/a.ts')).toEqual({ kind: 'external' });
    expect(classifyMarkdownLink('#heading')).toEqual({ kind: 'anchor' });
    expect(classifyMarkdownLink('/p/activity')).toEqual({ kind: 'studio-route' });
    expect(classifyMarkdownLink('../etc/passwd')).toEqual({ kind: 'anchor' });
    expect(classifyMarkdownLink('docs/architecture/overview.md')).toEqual({
      kind: 'viewer',
      path: 'docs/architecture/overview.md',
    });
    expect(classifyMarkdownLink('docs/architecture/overview.md#L5-L9')).toEqual({
      kind: 'workspace-file',
      path: 'docs/architecture/overview.md',
      highlightLines: { start: 5, end: 9 },
    });
  });

  it('extracts clickable workspace file references from shell_exec stack traces', () => {
    const output = [
      'Error: boom',
      '    at compute (src/math/calc.ts:18:5)',
      '    at ignore (node_modules/pkg/index.js:1:1)',
      '    see packages/core/utils.ts:10-14 and https://example.com/foo/bar.ts',
    ].join('\n');

    const refs = extractWorkspaceFileReferences(output);
    expect(refs.map((r) => ({ path: r.path, highlightLines: r.highlightLines }))).toEqual([
      { path: 'src/math/calc.ts', highlightLines: { start: 18, end: 18 } },
      { path: 'packages/core/utils.ts', highlightLines: { start: 10, end: 14 } },
    ]);
  });
});
