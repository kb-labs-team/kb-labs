import { describe, expect, it } from 'vitest';
import { classifyMarkdownLink } from '../../src/studio/workspace-link';

describe('classifyMarkdownLink', () => {
  it('leaves external URLs, anchors, and studio routes untouched', () => {
    expect(classifyMarkdownLink('https://example.com/docs')).toEqual({ kind: 'external' });
    expect(classifyMarkdownLink('mailto:dev@example.com')).toEqual({ kind: 'external' });
    expect(classifyMarkdownLink('#section-1')).toEqual({ kind: 'anchor' });
    expect(classifyMarkdownLink('/p/viewer?file=docs/architecture/a.md')).toEqual({ kind: 'studio-route' });
  });

  it('routes architecture viewer documents to the viewer plugin', () => {
    expect(classifyMarkdownLink('docs/architecture/overview.md')).toEqual({
      kind: 'viewer',
      path: 'docs/architecture/overview.md',
    });
    expect(classifyMarkdownLink('./docs/architecture/system.mmd#L10')).toEqual({
      kind: 'viewer',
      path: 'docs/architecture/system.mmd',
    });
  });

  it('treats relative workspace paths safely instead of broken root URLs', () => {
    expect(classifyMarkdownLink('README.md')).toEqual({
      kind: 'workspace-path',
      path: 'README.md',
    });
    expect(classifyMarkdownLink('./src/index.ts:42')).toEqual({
      kind: 'workspace-path',
      path: 'src/index.ts:42',
    });
    expect(classifyMarkdownLink('../../etc/passwd')).toEqual({ kind: 'anchor' });
  });
});
