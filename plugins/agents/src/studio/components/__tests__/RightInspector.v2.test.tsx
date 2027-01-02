// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTab } from '../../hooks/useWorkspaceTabs';

const mockUseData = vi.fn();
const mockUseMutateData = vi.fn();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    useData: (...args: unknown[]) => mockUseData(...args),
    useMutateData: (...args: unknown[]) => mockUseMutateData(...args),
    usePluginI18n: () => ({
      locale: 'en',
      t: (_key: string, params: Record<string, unknown> | undefined, fallback: string) => {
        if (!params) { return fallback; }
        return fallback
          .replace(/\{count,\s*plural,\s*one\s*\{([^}]+)\}\s*other\s*\{([^}]+)\}\}/g, (_, one: string, other: string) =>
            (Number(params.count) === 1 ? one : other).replace('#', String(params.count)),
          )
          .replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
      },
    }),
  };
});

import { RightInspector } from '../RightInspector';

const SAMPLE_DIFF = `diff --git a/src/util.ts b/src/util.ts
--- a/src/util.ts
+++ b/src/util.ts
@@ -1,3 +1,3 @@
 export function greet() {
-  return 'old';
+  return 'new';
 }
`;

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  mockUseData.mockReset();
  mockUseMutateData.mockReset();
  mockUseMutateData.mockReturnValue({ mutateAsync: vi.fn(), isLoading: false });
});

describe('RightInspector v2 (S-507.4, S-507.5)', () => {
  it('auto-selects Working tree when net-diff is empty, supports width toggle, batched inline review, and Copy Markdown/Commit changes', async () => {
    const onInsertDraft = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    mockUseData.mockImplementation((url: string) => {
      if (url.endsWith('/net-diff')) {
        return {
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
          data: { sessionId: 's1', files: [], revertedFiles: [], diffStats: { files: 0, added: 0, removed: 0 } },
        };
      }
      if (url.endsWith('/git-diff')) {
        return {
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
          data: {
            sessionId: 's1',
            available: true,
            branch: 'main',
            files: [{ filePath: 'src/util.ts', status: 'modified', added: 1, removed: 1, untracked: false, binary: false, diff: SAMPLE_DIFF }],
            diffStats: { files: 1, added: 1, removed: 1 },
            truncated: false,
          },
        };
      }
      return { isLoading: false, isError: false, refetch: vi.fn(), data: undefined };
    });

    const { container } = render(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onInsertDraft={onInsertDraft}
      />,
    );

    // Controlled width toggle 460 -> 860
    const aside = container.querySelector('aside') as HTMLElement;
    expect(aside.style.width).toBe('460px');
    fireEvent.click(screen.getByRole('button', { name: 'Expand inspector width' }));
    expect(aside.style.width).toBe('860px');

    // Auto-switched to Working tree and rendered lazy Shiki diff
    expect(await screen.findByText('src/util.ts', {}, { timeout: 10000 })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('ui-diff-viewer')).toBeInTheDocument(), { timeout: 10000 });

    // Queue batched inline review comment quoting lineContent
    const addButtons = screen.getAllByRole('button', { name: 'Add inline comment' });
    fireEvent.click(addButtons[2]!);
    const input = screen.getByLabelText('Add inline review note…');
    fireEvent.change(input, { target: { value: 'Use a constant here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));

    expect(screen.getByTestId('review-batch-bar')).toHaveTextContent('1 review comment ready');
    fireEvent.click(screen.getByRole('button', { name: 'Send review to chat' }));
    expect(onInsertDraft).toHaveBeenCalledWith(expect.stringContaining('src/util.ts:2'));
    expect(onInsertDraft).toHaveBeenCalledWith(expect.stringContaining("> return 'new';"));
    expect(onInsertDraft).toHaveBeenCalledWith(expect.stringContaining('Use a constant here'));

    // Copy Markdown & Commit changes
    fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining('`src/util.ts` (+1 -1)')));

    fireEvent.click(screen.getByRole('button', { name: 'Commit changes…' }));
    expect(onInsertDraft).toHaveBeenCalledWith(expect.stringContaining('Please commit these changes'));
  });

  it('renders closeable dynamic file tab, Context hero KPI, and Runs tool timeline with clickable file links', async () => {
    const onOpenFile = vi.fn();
    const onCloseTabId = vi.fn();
    const tabs: WorkspaceTab[] = [
      { id: 'changes', kind: 'changes' },
      { id: 'plan', kind: 'plan' },
      { id: 'runs', kind: 'runs' },
      { id: 'context', kind: 'context' },
      { id: 'file:src/hello.ts', kind: 'file', path: 'src/hello.ts', highlightLines: { start: 2, end: 2 } },
    ];

    mockUseData.mockImplementation((url: string) => {
      if (url.includes('/file?path=')) {
        return {
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
          data: {
            path: 'src/hello.ts',
            sizeBytes: 42,
            isBinary: false,
            isImage: false,
            content: 'const a = 1;\nexport const b = 2;',
            truncated: false,
            lineCount: 2,
            mtimeMs: 1,
          },
        };
      }
      if (url.endsWith('/context')) {
        return {
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
          data: {
            sources: [{ kind: 'system', name: 'System', tokens: 25_000 }],
            totalTokens: 25_000,
            modelWindowTokens: 100_000,
            cache: { status: 'reported', inputTokens: 20_000, cachedTokens: 10_000 },
          },
        };
      }
      if (url.endsWith('/runs/run-1')) {
        return {
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
          data: {
            run: { id: 'run-1', runId: 'run-1', task: 'Edit hello', status: 'completed', startedAt: '2027-01-01T00:00:00Z', completedAt: '2027-01-01T00:00:02Z', children: [] },
            events: [
              { type: 'tool:start', toolCallId: 'tc-1', timestamp: '2027-01-01T00:00:00Z', data: { toolName: 'fs_read', input: { path: 'src/hello.ts' } } },
              { type: 'tool:end', toolCallId: 'tc-1', timestamp: '2027-01-01T00:00:01Z', data: { toolName: 'fs_read', success: true, durationMs: 42 } },
            ],
          },
        };
      }
      return { isLoading: false, isError: false, refetch: vi.fn(), data: undefined };
    });

    const { rerender } = render(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        tabs={tabs}
        activeTabId="file:src/hello.ts"
        onSelectTab={vi.fn()}
        onSelectTabId={vi.fn()}
        onCloseTabId={onCloseTabId}
        onOpenFile={onOpenFile}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('ui-file-viewer')).toBeInTheDocument(), { timeout: 10000 });
    fireEvent.click(screen.getByRole('button', { name: 'Close hello.ts' }));
    expect(onCloseTabId).toHaveBeenCalledWith('file:src/hello.ts');

    // Context hero KPI
    rerender(
      <RightInspector
        sessionId="s1"
        activeTab="context"
        tabs={tabs}
        activeTabId="context"
        onSelectTab={vi.fn()}
        onSelectTabId={vi.fn()}
        onCloseTabId={onCloseTabId}
        onOpenFile={onOpenFile}
        onClose={vi.fn()}
      />,
    );
    const kpi = screen.getByTestId('context-hero-kpi');
    expect(kpi).toHaveTextContent('25%');
    expect(kpi).toHaveTextContent('75K');
    expect(kpi).toHaveTextContent('50%');

    // Runs tool timeline with clickable file link
    rerender(
      <RightInspector
        sessionId="s1"
        activeTab="runs"
        tabs={tabs}
        activeTabId="runs"
        selectedRunId="run-1"
        onSelectRunId={vi.fn()}
        onSelectTab={vi.fn()}
        onSelectTabId={vi.fn()}
        onCloseTabId={onCloseTabId}
        onOpenFile={onOpenFile}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('Tool timeline')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'hello.ts' }));
    expect(onOpenFile).toHaveBeenCalledWith('src/hello.ts');
  });
});
