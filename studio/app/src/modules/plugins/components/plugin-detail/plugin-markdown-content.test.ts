import { describe, expect, it } from 'vitest';
import { cleanPluginReadme } from './plugin-markdown-content';

describe('cleanPluginReadme', () => {
  it('strips a duplicate leading H1 matching the plugin ID or display name', () => {
    const md = '# @kb-labs/github\n\n> GitHub integration\n\n## Overview\n\nHello.';
    expect(cleanPluginReadme(md, { title: 'GitHub', id: '@kb-labs/github' })).toBe(
      '> GitHub integration\n\n## Overview\n\nHello.',
    );
    expect(cleanPluginReadme('\n# GitHub\n\nBody text.', { title: 'github' })).toBe('Body text.');
  });

  it('preserves a non-duplicate leading H1', () => {
    const md = '# Custom Guide Title\n\nBody text.';
    expect(cleanPluginReadme(md, { title: 'GitHub', id: '@kb-labs/github' })).toBe(md);
  });

  it('strips standalone external badge lines while keeping prose and inline links', () => {
    const md = [
      '# @kb-labs/github',
      '',
      '> GitHub integration — fetch issues, post comments.',
      '',
      '[![license](https://img.shields.io/badge/license-MIT-blue)](https://example.com) ![platform](https://img.shields.io/badge/platform-KB-green) ![tags](https://img.shields.io/badge/tags-gh-orange)',
      '',
      '## Overview',
      '',
      'Read the [documentation](https://example.com/docs) for details.',
      '',
      '```md',
      '![example](https://example.com/code.png)',
      '```',
    ].join('\n');

    const cleaned = cleanPluginReadme(md, { title: 'GitHub', id: '@kb-labs/github' });
    expect(cleaned).not.toContain('img.shields.io');
    expect(cleaned).toContain('> GitHub integration — fetch issues, post comments.');
    expect(cleaned).toContain('Read the [documentation](https://example.com/docs) for details.');
    expect(cleaned).toContain('![example](https://example.com/code.png)');
  });
});
