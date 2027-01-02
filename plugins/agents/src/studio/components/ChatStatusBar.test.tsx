// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudioSurfaceDescriptor } from '@kb-labs/sdk/studio';
import { ChatStatusBar } from './ChatStatusBar';

afterEach(() => {
  cleanup();
});

const makeSurface = (id: string, title: string): StudioSurfaceDescriptor => ({
  schema: 'kb.studio-surface/1',
  instanceId: id,
  provider: 'plugin',
  ownerId: '@kb-labs/agent-desk',
  surfaceId: 'session-card',
  propsVersion: 1,
  placement: 'inspector',
  props: {},
  fallback: { title, summary: 'preview' },
});

describe('ChatStatusBar (S-510.3, S-510.4)', () => {
  // case: S-510.3
  // case: S-510.4
  it('renders branch/worktree tooltip, non-interactive branch fallback, lifecycle/attention dots, overflow count, settings jump, and accessible status region', () => {
    const onOpenSurface = vi.fn();
    const onOpenSettings = vi.fn();
    const surfaces = [
      makeSurface('s1', 'Desk 1'),
      makeSurface('s2', 'Desk 2'),
      makeSurface('s3', 'Desk 3'),
      makeSurface('s4', 'Desk 4'),
    ];

    const { rerender } = render(
      <ChatStatusBar
        branchLabel="codex/m5"
        isWorktree
        runnerSummary="Codex · gpt-6-luna"
        surfaces={surfaces}
        surfaceAttention={{ s1: 'needs_approval', s2: 'needs_input' }}
        surfaceLifecycle={{ s3: 'error' }}
        contextChipText="1 AGENTS.md · 2 skills · 1 MCP"
        statusMessage=""
        onOpenSurface={onOpenSurface}
        onOpenSettings={onOpenSettings}
      />,
    );

    // Non-interactive branch span when onOpenChanges is omitted.
    const branchEl = screen.getByText('codex/m5');
    expect(branchEl.closest('button')).toBeNull();
    expect(branchEl.closest('[title]')).toHaveAttribute('title', 'Worktree · codex/m5');

    // Empty status message keeps live region mounted without failing role lookup.
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    // Surface pills expose honest status in aria-label and show +1 overflow beyond 3.
    fireEvent.click(screen.getByRole('button', { name: 'Open Desk 1 (Approval needed)' }));
    expect(onOpenSurface).toHaveBeenCalledWith(surfaces[0]);
    expect(screen.getByRole('button', { name: 'Open Desk 2 (Input needed)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Desk 3 (Error)' })).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '1 AGENTS.md · 2 skills · 1 MCP' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    rerender(
      <ChatStatusBar
        branchLabel="main"
        surfaces={[makeSurface('s1', 'Desk 1')]}
        surfaceAttention={{}}
        surfaceLifecycle={{ s1: 'reconnecting' }}
        statusMessage="Stopping after current work settles"
        onOpenChanges={vi.fn()}
        onOpenSurface={onOpenSurface}
      />,
    );
    expect(screen.getByRole('button', { name: /main/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Desk 1 (Reconnecting…)' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Stopping after current work settles');
  });
});
