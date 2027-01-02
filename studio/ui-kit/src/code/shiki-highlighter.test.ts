// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeTokenLines } from '../content/UIDiffViewer';
import {
  resetCodeHighlighterForTests,
  tokenizeLinesTimeSliced,
} from './shiki-highlighter';

function waitForTokens(
  lines: string[],
  lang: string | undefined,
  isDark: boolean,
  options?: { chunkSize?: number; maxLines?: number; maxBytes?: number },
): Promise<CodeTokenLines[]> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const updates: CodeTokenLines[] = [];
    tokenizeLinesTimeSliced(
      lines,
      lang,
      isDark,
      (tokens) => {
        updates.push(tokens);
        if (tokens.filter(Boolean).length >= lines.length) {
          resolve(updates);
        }
      },
      controller.signal,
      options,
    );
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  resetCodeHighlighterForTests();
});

describe('shiki-highlighter (real @shikijs/engine-javascript)', () => {
  it('emits distinct syntax colors for dark and light themes on TypeScript lines', async () => {
    const lines = [
      'export const answer: number = 42;',
      "export function greet(name: string) { return 'hi ' + name; }",
    ];

    const darkUpdates = await waitForTokens(lines, 'ts', true);
    const lightUpdates = await waitForTokens(lines, 'ts', false);

    const darkColors = darkUpdates.at(-1)!.flat().map((t) => t.color).filter((c): c is string => Boolean(c));
    const lightColors = lightUpdates.at(-1)!.flat().map((t) => t.color).filter((c): c is string => Boolean(c));

    expect(darkColors.some((c) => /^#[0-9a-f]{3,8}$/i.test(c))).toBe(true);
    expect(lightColors.some((c) => /^#[0-9a-f]{3,8}$/i.test(c))).toBe(true);
    expect(new Set(darkColors).size).toBeGreaterThan(1);
    expect(lightColors).not.toEqual(darkColors);
  }, 15000);

  it('resolves language aliases and ignores plaintext/unknown languages', async () => {
    const yamlUpdates = await waitForTokens(['name: kb-labs', 'enabled: true'], 'yml', true);
    expect(yamlUpdates.at(-1)!.flat().some((t) => Boolean(t.color))).toBe(true);

    const cppUpdates = await waitForTokens(['int main() { return 0; }'], 'c++', true);
    expect(cppUpdates.at(-1)!.flat().some((t) => Boolean(t.color))).toBe(true);

    const onUpdate = vi.fn();
    const controller = new AbortController();
    tokenizeLinesTimeSliced(['plain text'], 'text', true, onUpdate, controller.signal);
    tokenizeLinesTimeSliced(['mystery'], 'does-not-exist', true, onUpdate, controller.signal);
    tokenizeLinesTimeSliced([''], undefined, true, onUpdate, controller.signal);
    await new Promise((r) => setTimeout(r, 40));
    expect(onUpdate).not.toHaveBeenCalled();
  }, 15000);

  it('cancels pending updates when AbortSignal is aborted', async () => {
    const onUpdate = vi.fn();
    const controller = new AbortController();
    controller.abort();
    tokenizeLinesTimeSliced(['export const a = 1;'], 'ts', true, onUpdate, controller.signal);
    await new Promise((r) => setTimeout(r, 40));
    expect(onUpdate).not.toHaveBeenCalled();

    const midController = new AbortController();
    const midUpdates = vi.fn();
    const manyLines = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`);
    tokenizeLinesTimeSliced(
      manyLines,
      'ts',
      true,
      (tokens) => {
        midUpdates(tokens);
        midController.abort();
      },
      midController.signal,
      { chunkSize: 3 },
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(midUpdates).toHaveBeenCalledTimes(1);
  }, 15000);

  it('skips highlighting cleanly when maxLines or maxBytes thresholds are exceeded', async () => {
    const onUpdate = vi.fn();
    const controller = new AbortController();

    tokenizeLinesTimeSliced(
      ['const a = 1;', 'const b = 2;', 'const c = 3;'],
      'ts',
      true,
      onUpdate,
      controller.signal,
      { maxLines: 2 },
    );
    tokenizeLinesTimeSliced(
      [`const payload = '${'x'.repeat(100)}';`],
      'ts',
      true,
      onUpdate,
      controller.signal,
      { maxBytes: 40 },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(onUpdate).not.toHaveBeenCalled();
  });
});
