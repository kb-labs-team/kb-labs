// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ConfigProvider, theme } from 'antd';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { UICodeDiffViewer } from './UICodeDiffViewer';
import { resetCodeHighlighterForTests } from './shiki-highlighter';

const MULTI_HUNK_DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -1,3 +1,3 @@
 export function add(a: number, b: number) {
-  return a + b;
+  return Number(a) + Number(b);
 }
@@ -10,3 +10,3 @@
 export function mul(a: number, b: number) {
-  return a * b;
+  return Math.imul(a, b);
 }
`;

afterEach(() => {
  cleanup();
});

afterAll(() => {
  resetCodeHighlighterForTests();
});

describe('UICodeDiffViewer (real Shiki JS engine)', () => {
  it('colorizes multi-hunk unified diff lines with Shiki, supports Split view, and reports line actions', async () => {
    const onLineAction = vi.fn();
    const { container } = render(
      <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
        <UICodeDiffViewer
          diff={MULTI_HUNK_DIFF}
          language="ts"
          onLineAction={onLineAction}
        />
      </ConfigProvider>,
    );

    const hunkHeaders = screen.getAllByTestId('diff-hunk-header');
    expect(hunkHeaders).toHaveLength(2);
    expect(hunkHeaders[0]).toHaveTextContent('@@ -1,3 +1,3 @@');
    expect(hunkHeaders[1]).toHaveTextContent('@@ -10,3 +10,3 @@');

    await waitFor(
      () => {
        const colored = container.querySelectorAll('code span[style*="color"]');
        expect(colored.length).toBeGreaterThan(4);
      },
      { timeout: 15000 },
    );

    const oldGutters = Array.from(document.querySelectorAll('[data-gutter="old"]')).map((el) => el.textContent);
    const newGutters = Array.from(document.querySelectorAll('[data-gutter="new"]')).map((el) => el.textContent);
    expect(oldGutters).toContain('1');
    expect(oldGutters).toContain('11');
    expect(newGutters).toContain('2');
    expect(newGutters).toContain('11');

    const actionButtons = screen.getAllByRole('button', { name: 'Add inline comment' });
    fireEvent.click(actionButtons[2]!);
    expect(onLineAction).toHaveBeenCalledWith({
      side: 'new',
      oldLineNumber: null,
      newLineNumber: 2,
      content: '  return Number(a) + Number(b);',
      hunkIndex: 0,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByTestId('ui-diff-viewer')).toHaveAttribute('data-view-mode', 'split');
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(2);
  }, 20000);

  it('prefers document.documentElement dark class over a light AntD token for Shiki dark tokens', async () => {
    document.documentElement.classList.add('dark');
    try {
      const { container } = render(
        <ConfigProvider theme={{ algorithm: theme.defaultAlgorithm }}>
          <UICodeDiffViewer diff={MULTI_HUNK_DIFF} language="ts" />
        </ConfigProvider>,
      );

      await waitFor(
        () => {
          const keyword = Array.from(container.querySelectorAll('code span[style*="color"]'))
            .find((el) => el.textContent === 'export');
          expect(keyword).toBeTruthy();
          // github-dark-default keyword color is #ff7b72 -> rgb(255, 123, 114), NOT light #cf222e -> rgb(207, 34, 46)
          expect((keyword as HTMLElement).style.color).toBe('rgb(255, 123, 114)');
        },
        { timeout: 15000 },
      );
    } finally {
      document.documentElement.classList.remove('dark');
    }
  }, 20000);
});
