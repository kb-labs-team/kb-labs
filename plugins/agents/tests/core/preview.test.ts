import { describe, expect, it } from 'vitest';
import { DEFAULT_TOOL_PREVIEW, toolPreview } from '../../src/core/output-processors/preview.js';

describe('toolPreview', () => {
  it('returns short text untouched including exact limit', () => {
    const exact = 'a'.repeat(DEFAULT_TOOL_PREVIEW);
    expect(toolPreview('hello')).toBe('hello');
    expect(toolPreview(exact)).toBe(exact);
    expect(toolPreview('abcde', 5)).toBe('abcde');
  });

  it('truncates the middle while keeping head, tail, and staying within budget', () => {
    const text = 'START-' + 'x'.repeat(200) + '-END';
    const limit = 100;
    const preview = toolPreview(text, limit);

    expect(preview.length).toBeLessThanOrEqual(limit);
    expect(preview).toContain(`[TRUNCATED: middle omitted from ${text.length} characters]`);
    expect(preview.startsWith('START-')).toBe(true);
    expect(preview.endsWith('-END')).toBe(true);
  });

  it('slices the marker itself when limit is smaller than or equal to marker length', () => {
    const text = 'x'.repeat(100);
    const marker = `\n[TRUNCATED: middle omitted from ${text.length} characters]\n`;

    expect(toolPreview(text, marker.length)).toBe(marker);
    expect(toolPreview(text, 10)).toBe(marker.slice(0, 10));
    expect(toolPreview(text, 0)).toBe('');
    expect(toolPreview(text, -5)).toBe('');
  });

  it('avoids splitting UTF-16 surrogate pairs at the head or tail cut', () => {
    const emoji = '🚀';
    const text = emoji.repeat(120);
    const marker = `\n[TRUNCATED: middle omitted from ${text.length} characters]\n`;
    const preview = toolPreview(text, marker.length + 11);

    const [head, tail] = preview.split(marker);
    expect(head).toBeDefined();
    expect(tail).toBeDefined();
    // No lone high surrogate at end of head or lone low surrogate at start of tail.
    expect(/[\uD800-\uDBFF]$/.test(head!)).toBe(false);
    expect(/^[\uDC00-\uDFFF]/.test(tail!)).toBe(false);
  });
});
