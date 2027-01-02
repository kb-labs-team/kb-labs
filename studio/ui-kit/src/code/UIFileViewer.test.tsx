// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ConfigProvider, theme } from 'antd';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { UIFileViewer } from './UIFileViewer';
import { UICodeDiffViewer } from './UICodeDiffViewer';
import { resetCodeHighlighterForTests } from './shiki-highlighter';

afterEach(() => {
  cleanup();
});

afterAll(() => {
  resetCodeHighlighterForTests();
});

describe('UIFileViewer & UICodeDiffViewer (real Shiki JS engine)', () => {
  // case: S-506.2, S-506.5
  it('renders plain text on frame 0 and upgrades to real Shiki JS-engine syntax tokens in Dark and Light themes', async () => {
    const code = 'export const answer: number = 42;\nexport function hello() { return answer; }';

    const { container, rerender } = render(
      <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
        <UIFileViewer content={code} path="src/answer.ts" />
      </ConfigProvider>,
    );

    expect(screen.getByText('src/answer.ts')).toBeInTheDocument();
    expect(screen.getByTestId('ui-file-viewer')).toHaveAttribute('data-theme', 'dark');

    await waitFor(
      () => {
        const colored = container.querySelectorAll('code span[style*="color"]');
        expect(colored.length).toBeGreaterThan(2);
      },
      { timeout: 10000 },
    );
    const darkColors = Array.from(container.querySelectorAll('code span[style*="color"]')).map(
      (el) => (el as HTMLElement).style.color,
    );

    rerender(
      <ConfigProvider theme={{ algorithm: theme.defaultAlgorithm }}>
        <UIFileViewer content={code} path="src/answer.ts" />
      </ConfigProvider>,
    );

    expect(screen.getByTestId('ui-file-viewer')).toHaveAttribute('data-theme', 'light');
    await waitFor(
      () => {
        const lightColors = Array.from(container.querySelectorAll('code span[style*="color"]')).map(
          (el) => (el as HTMLElement).style.color,
        );
        expect(lightColors.length).toBeGreaterThan(2);
        expect(lightColors).not.toEqual(darkColors);
      },
      { timeout: 10000 },
    );
  });

  // case: S-506.2
  it('highlights target lines, supports Markdown Preview/Source toggle, truncation banner, line click, and inline slots', () => {
    const onLineClick = vi.fn();
    const md = '# Title\n\nSome **bold** text.\n\nThird paragraph.';
    const { rerender } = render(
      <UIFileViewer content={md} path="docs/guide.md" />,
    );

    // Markdown defaults to Preview when no highlightLines are provided.
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(screen.getByText('# Title')).toBeInTheDocument();

    // When highlightLines is provided, viewer switches to source and marks the target band.
    rerender(
      <UIFileViewer
        content={md}
        path="docs/guide.md"
        highlightLines={{ start: 3, end: 3 }}
        truncated
        truncatedMessage="Showing first 50 KB"
        onLineClick={onLineClick}
        renderInlineSlot={(line) => (line === 3 ? <div data-testid="file-slot">Note</div> : null)}
      />,
    );

    expect(screen.getByTestId('file-viewer-truncated')).toHaveTextContent('Showing first 50 KB');
    expect(document.querySelector('[data-line-number="3"]')).toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByTestId('file-slot')).toHaveTextContent('Note');

    fireEvent.click(screen.getByRole('button', { name: 'Line 3' }));
    expect(onLineClick).toHaveBeenCalledWith(3, 'Some **bold** text.');
  });

  // case: S-506.2
  it('renders image preview mode and toggles Wrap button cleanly', () => {
    const { rerender } = render(
      <UIFileViewer
        content=""
        path="assets/demo.png"
        imageSrc="data:image/png;base64,iVBORw0KGgo="
      />,
    );
    expect(screen.getByRole('img', { name: 'assets/demo.png' })).toBeInTheDocument();

    rerender(<UIFileViewer content="const a = 1;" path="a.ts" />);
    const wrapBtn = screen.getByRole('button', { name: 'Wrap' });
    expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(wrapBtn);
    expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');
  });

  // case: S-506.4
  it('supports scoped Mod+F search inside UIFileViewer', () => {
    render(<UIFileViewer content={'alpha\nbeta\nalpha again'} path="notes.txt" />);
    const viewer = screen.getByTestId('ui-file-viewer');
    viewer.focus();
    fireEvent.keyDown(viewer, { key: 'f', ctrlKey: true });

    const search = screen.getByRole('search');
    const input = within(search).getByLabelText('Search query');
    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(within(search).getByText('1 / 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(within(search).getByText('2 / 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
  });

  // case: S-506.5
  it('degrades gracefully without freezing on unknown languages or >5,000 line files', async () => {
    const big = Array.from({ length: 5050 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const { container } = render(<UIFileViewer content={big} path="huge.ts" />);
    expect(screen.getByText('5050 lines')).toBeInTheDocument();
    // Oversized file skips Shiki tokenization and stays plain text.
    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelectorAll('code span[style*="color"]')).toHaveLength(0);
  });

  // case: S-506.3
  it('wires real Shiki JS-engine syntax tokens into UICodeDiffViewer', async () => {
    const diff = `diff --git a/src/util.ts b/src/util.ts
--- a/src/util.ts
+++ b/src/util.ts
@@ -1,3 +1,3 @@
 export const enabled: boolean = false;
-export function mode() { return 'dev'; }
+export function mode() { return 'prod'; }
`;
    const { container } = render(
      <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
        <UICodeDiffViewer diff={diff} />
      </ConfigProvider>,
    );

    await waitFor(
      () => {
        expect(container.querySelectorAll('code span[style*="color"]').length).toBeGreaterThan(2);
      },
      { timeout: 10000 },
    );
  });
});
