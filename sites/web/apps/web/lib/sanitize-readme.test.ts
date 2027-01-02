import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import {
  sanitizeUntrustedReadmeForMdx,
  toSafeReadmeUrl,
  renderSafeReadmeMarkdown,
} from './sanitize-readme';

describe('S-380.5 — untrusted Marketplace README safe Markdown rendering & sanitization', () => {
  // case: S-380.5
  it('strips ESM import/export lines and neutralizes MDX expressions and raw HTML', () => {
    const raw = [
      'import fs from "node:fs";',
      'export const x = process.env.SECRET;',
      '# Title',
      'Value: {process.env.SECRET}',
      '<script>alert(1)</script>',
      '<img src=x onerror="alert(1)" />',
      '[click](javascript:alert(1)) and [ok](https://kblabs.ru) and [html](data:text/html,<script>x</script>)',
      '[vb](vbscript:msgbox(1))',
    ].join('\n');

    const safe = sanitizeUntrustedReadmeForMdx(raw);
    expect(safe).not.toMatch(/^\s*(import|export)\b/m);
    expect(safe).not.toContain('{process.env.SECRET}');
    expect(safe).toContain('&#123;process.env.SECRET&#125;');
    expect(safe).not.toContain('<script>');
    expect(safe).toContain('&lt;script&gt;');
    expect(safe).not.toContain('<img ');
    expect(safe).not.toMatch(/javascript:/i);
    expect(safe).not.toMatch(/data:text\/html/i);
    expect(safe).not.toMatch(/vbscript:/i);
    expect(safe).toContain('[click](#) and [ok](https://kblabs.ru) and [html](#)');
    expect(safe).toContain('[vb](#)');
  });

  // case: S-380.5
  it('preserves fenced and inline code blocks untouched', () => {
    const raw = [
      'Use `const a = { ok: true };` inline.',
      '```ts',
      'import { x } from "@kb-labs/sdk";',
      'const el = <div>{x}</div>;',
      '```',
    ].join('\n');

    const safe = sanitizeUntrustedReadmeForMdx(raw);
    expect(safe).toContain('`const a = { ok: true };`');
    expect(safe).toContain('import { x } from "@kb-labs/sdk";');
    expect(safe).toContain('const el = <div>{x}</div>;');
  });

  // case: S-380.5
  it('blocks all 5 Reviewer 1 MDX/URL sanitizer bypasses', () => {
    // 1. Mismatched double/single backtick inline code span
    const bypass1 = '``a`b``{process.exit(1)}`c`';
    const safe1 = sanitizeUntrustedReadmeForMdx(bypass1);
    expect(safe1).not.toContain('{process.exit(1)}');
    expect(safe1).toContain('&#123;process.exit(1)&#125;');

    // 2. Multiline inline code span hiding an MDX expression after the closing tick
    const bypass2 = '`foo\nbar`{process.exit(1)}';
    const safe2 = sanitizeUntrustedReadmeForMdx(bypass2);
    expect(safe2).not.toContain('{process.exit(1)}');
    expect(safe2).toContain('&#123;process.exit(1)&#125;');

    // 3. 4-space indented backtick fence (CommonMark §4.5: NOT a code fence)
    const bypass3 = '    ```\n{process.exit(1)}\n    ```';
    const safe3 = sanitizeUntrustedReadmeForMdx(bypass3);
    expect(safe3).not.toContain('{process.exit(1)}');
    expect(safe3).toContain('&#123;process.exit(1)&#125;');

    // 4. Backtick fence info string containing a backtick (CommonMark §4.5: NOT a code fence)
    const bypass4 = '```ts`\n{process.exit(1)}\n```';
    const safe4 = sanitizeUntrustedReadmeForMdx(bypass4);
    expect(safe4).not.toContain('{process.exit(1)}');
    expect(safe4).toContain('&#123;process.exit(1)&#125;');

    // 5. Reference links, HTML-entity-encoded schemes, backslash-escaped schemes, and /\evil.example
    const bypass5 = [
      '[click][1]',
      '',
      '[1]: javascript:alert(1)',
      '[ent](jav&#x61;script:alert(1))',
      '[esc](javascript\\:alert(1))',
      '[bs](/\\evil.example)',
    ].join('\n');
    const safe5 = sanitizeUntrustedReadmeForMdx(bypass5);
    expect(safe5).not.toMatch(/javascript/i);
    expect(safe5).not.toContain('evil.example');
    expect(safe5).toContain('[click](#)');
    expect(safe5).toContain('[1]: #');
    expect(safe5).toContain('[ent](#)');
    expect(safe5).toContain('[esc](#)');
    expect(safe5).toContain('[bs](#)');
  });

  // case: S-380.5
  it('validates link and image URLs strictly with toSafeReadmeUrl', () => {
    expect(toSafeReadmeUrl('https://kblabs.ru/docs', 'link')).toBe('https://kblabs.ru/docs');
    expect(toSafeReadmeUrl('http://localhost:3000/a', 'link')).toBe('http://localhost:3000/a');
    expect(toSafeReadmeUrl('mailto:security@kblabs.ru', 'link')).toBe('mailto:security@kblabs.ru');
    expect(toSafeReadmeUrl('mailto:security@kblabs.ru', 'image')).toBeNull();
    expect(toSafeReadmeUrl('#section-1', 'link')).toBe('#section-1');
    expect(toSafeReadmeUrl('#section-1', 'image')).toBeNull();
    expect(toSafeReadmeUrl('/product/marketplace', 'link')).toBe('/product/marketplace');
    expect(toSafeReadmeUrl('/img/logo.png', 'image')).toBe('/img/logo.png');

    expect(toSafeReadmeUrl('//evil.example/x', 'link')).toBeNull();
    expect(toSafeReadmeUrl('/\\evil.example', 'link')).toBeNull();
    expect(toSafeReadmeUrl('javascript:alert(1)', 'link')).toBeNull();
    expect(toSafeReadmeUrl('jav&#x61;script:alert(1)', 'link')).toBeNull();
    expect(toSafeReadmeUrl('java&tab;script&colon;alert(1)', 'link')).toBeNull();
    expect(toSafeReadmeUrl('javascript\\:alert(1)', 'link')).toBeNull();
    expect(toSafeReadmeUrl('java\nscript:alert(1)', 'link')).toBeNull();
    expect(toSafeReadmeUrl('data:text/html,<script>alert(1)</script>', 'link')).toBeNull();
    expect(toSafeReadmeUrl('data:image/svg+xml,<svg/>', 'image')).toBeNull();
  });

  // case: S-380.5
  it('renders safe React elements with no raw HTML injection or disallowed URLs', () => {
    const md = [
      '# Hello **World**',
      '',
      'Read [docs](https://kblabs.ru), [bad](jav&#x61;script:alert(1)), [ref][1], and [bs](/\\evil.example).',
      '![ok](https://kblabs.ru/logo.png) ![bad](javascript:alert(1))',
      '',
      'Code: ``a`b`` and `{process.exit(1)}` and <script>alert(1)</script>',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '> Quoted text',
      '',
      '- item one',
      '- item two',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '---',
      '',
      '[1]: javascript:alert(1)',
    ].join('\n');

    const html = renderToStaticMarkup(React.createElement('div', null, renderSafeReadmeMarkdown(md)));
    expect(html).toContain('<h1>Hello <strong>World</strong></h1>');
    expect(html).toContain('<a href="https://kblabs.ru" rel="noopener noreferrer nofollow">docs</a>');
    expect(html).toContain('<a href="#" rel="noopener noreferrer nofollow">bad</a>');
    expect(html).toContain('<a href="#" rel="noopener noreferrer nofollow">ref</a>');
    expect(html).toContain('<a href="#" rel="noopener noreferrer nofollow">bs</a>');
    expect(html).toContain('<img src="https://kblabs.ru/logo.png" alt="ok" referrerPolicy="no-referrer" loading="lazy"/>');
    expect(html).not.toContain('alt="bad"');
    expect(html).toContain('<code>a`b</code>');
    expect(html).toContain('<code>{process.exit(1)}</code>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<pre><code class="language-ts">const x = 1;</code></pre>');
    expect(html).toContain('<blockquote><p>Quoted text</p></blockquote>');
    expect(html).toContain('<ul><li>item one</li><li>item two</li></ul>');
    expect(html).toContain('<table><thead><tr><th>Col A</th><th>Col B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>');
    expect(html).toContain('<hr/>');
    expect(html).not.toMatch(/javascript:/i);
  });

  // case: S-380.7
  it('caps inline nesting recursion depth and oversized README input without throwing RangeError', () => {
    const deepBrackets = '['.repeat(50) + 'link' + '](https://kblabs.ru)'.repeat(50);
    const deepBold = '**'.repeat(50) + 'bold' + '**'.repeat(50);
    const deepMixed = '**[x](https://kblabs.ru) '.repeat(50);

    expect(() => {
      const htmlBrackets = renderToStaticMarkup(
        React.createElement('div', null, renderSafeReadmeMarkdown(deepBrackets)),
      );
      expect(htmlBrackets).toContain('link');
      const anchorCount = (htmlBrackets.match(/<a /g) ?? []).length;
      expect(anchorCount).toBeLessThanOrEqual(12);
    }).not.toThrow();

    expect(() => {
      const htmlBold = renderToStaticMarkup(
        React.createElement('div', null, renderSafeReadmeMarkdown(deepBold)),
      );
      expect(htmlBold).toContain('bold');
    }).not.toThrow();

    expect(() => {
      renderToStaticMarkup(React.createElement('div', null, renderSafeReadmeMarkdown(deepMixed)));
    }).not.toThrow();

    // > 300 KiB README must be truncated cleanly
    const hugeReadme = '# Header\n\n' + 'hello world '.repeat(30_000);
    expect(hugeReadme.length).toBeGreaterThan(300 * 1024);
    const htmlHuge = renderToStaticMarkup(
      React.createElement('div', null, renderSafeReadmeMarkdown(hugeReadme)),
    );
    expect(htmlHuge).toContain('<h1>Header</h1>');
    expect(htmlHuge.length).toBeLessThan(hugeReadme.length);

    // 50-deep nested blockquotes must cap depth without throwing RangeError
    const deepQuotes = '> '.repeat(50) + 'deep';
    const htmlQuotes = renderToStaticMarkup(
      React.createElement('div', null, renderSafeReadmeMarkdown(deepQuotes)),
    );
    expect(htmlQuotes).toContain('deep');
    expect((htmlQuotes.match(/<blockquote>/g) ?? []).length).toBeLessThanOrEqual(12);

    // Truncating right across a UTF-16 surrogate pair must not emit a lone surrogate
    const emojiBoundary = 'a'.repeat(256 * 1024 - 1) + '🚀' + 'b'.repeat(100);
    const htmlEmoji = renderToStaticMarkup(
      React.createElement('div', null, renderSafeReadmeMarkdown(emojiBoundary)),
    );
    expect(htmlEmoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(htmlEmoji).not.toContain('🚀');
  });
});
