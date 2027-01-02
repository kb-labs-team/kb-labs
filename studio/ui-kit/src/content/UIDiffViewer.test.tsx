// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UIDiffViewer, type DiffLineTarget } from './UIDiffViewer';

const DIFF = `diff --git a/src/example.ts b/src/example.ts
--- a/src/example.ts
+++ b/src/example.ts
@@ -10,4 +10,4 @@ function compute
 export function compute(value: number) {
-  return value + 1;
+  return value + 2;
 }
`;

afterEach(() => {
  cleanup();
});

describe('UIDiffViewer', () => {
  // case: S-506.3
  it('renders real @@ hunk headers, dual old/new gutters, and switches between Unified and Split', () => {
    render(<UIDiffViewer diff={DIFF} />);

    expect(screen.getByText('src/example.ts')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('-1')).toBeInTheDocument();
    expect(screen.getByTestId('diff-hunk-header')).toHaveTextContent('@@ -10,4 +10,4 @@ function compute');

    const oldGutters = Array.from(document.querySelectorAll('[data-gutter="old"]')).map(el => el.textContent);
    const newGutters = Array.from(document.querySelectorAll('[data-gutter="new"]')).map(el => el.textContent);
    expect(oldGutters).toEqual(['10', '11', '', '12']);
    expect(newGutters).toEqual(['10', '', '11', '12']);

    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByTestId('ui-diff-viewer')).toHaveAttribute('data-view-mode', 'split');
    expect(screen.getAllByTestId('diff-split-row')).toHaveLength(3);
  });

  // case: S-506.3
  it('renders calm empty and binary states', () => {
    const { rerender } = render(<UIDiffViewer diff="" />);
    expect(screen.getByText('No changes to display')).toBeInTheDocument();

    rerender(<UIDiffViewer diff={'diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n'} />);
    expect(screen.getByText('Binary file changed — text diff unavailable.')).toBeInTheDocument();
  });

  // case: S-506.3
  it('invokes onLineAction and renders inline slots with DiffLineTarget metadata', () => {
    const onLineAction = vi.fn();
    render(
      <UIDiffViewer
        diff={DIFF}
        onLineAction={onLineAction}
        renderInlineSlot={(target: DiffLineTarget) =>
          target.side === 'new' && target.newLineNumber === 11
            ? <div data-testid="inline-comment-slot">Draft review comment</div>
            : null
        }
      />,
    );

    expect(screen.getByTestId('inline-comment-slot')).toHaveTextContent('Draft review comment');
    const buttons = screen.getAllByRole('button', { name: 'Add inline comment' });
    fireEvent.click(buttons[2]!);
    expect(onLineAction).toHaveBeenCalledWith({
      side: 'new',
      oldLineNumber: null,
      newLineNumber: 11,
      content: '  return value + 2;',
      hunkIndex: 0,
    });
  });

  // case: S-506.4
  it('scopes Mod+F search to focus inside the viewer and cycles matches with Enter/Shift+Enter/Escape', () => {
    render(
      <div>
        <input aria-label="outside" />
        <UIDiffViewer diff={DIFF} />
      </div>,
    );

    const outside = screen.getByLabelText('outside');
    outside.focus();
    fireEvent.keyDown(outside, { key: 'f', metaKey: true });
    expect(screen.queryByRole('search')).toBeNull();

    const viewer = screen.getByTestId('ui-diff-viewer');
    viewer.focus();
    fireEvent.keyDown(viewer, { key: 'f', metaKey: true });

    const searchBox = screen.getByRole('search');
    const input = within(searchBox).getByLabelText('Search query');
    fireEvent.change(input, { target: { value: 'return value' } });
    expect(within(searchBox).getByText('1 / 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(within(searchBox).getByText('2 / 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(within(searchBox).getByText('1 / 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
  });
});
