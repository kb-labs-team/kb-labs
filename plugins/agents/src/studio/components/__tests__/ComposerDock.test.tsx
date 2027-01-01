// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunTreeNode, Turn } from '../../../contracts/index.js';
import { ComposerDock, extractSwarmDockWave } from '../ComposerDock.js';

const stamp = '2026-12-15T10:00:00Z';

function makeSwarmTurn(steps: Array<{ id: string; agentName: string; task: string; status: 'running' | 'completed' | 'failed'; summary?: string }>, status: Turn['status'] = 'streaming'): Turn {
  return {
    id: 'turn-swarm',
    type: 'assistant',
    sequence: 2,
    startedAt: stamp,
    completedAt: status === 'completed' ? stamp : null,
    status,
    metadata: { agentId: 'orchestrator' },
    steps: steps.map((s) => ({
      type: 'subagent' as const,
      id: s.id,
      turnId: s.id,
      timestamp: stamp,
      agentName: s.agentName,
      task: s.task,
      status: s.status,
      summary: s.summary,
    })),
  };
}

afterEach(() => {
  cleanup();
});

describe('ComposerDock', () => {
  it('renders nothing when there is no swarm wave and no net diff', () => {
    const wave = extractSwarmDockWave([]);
    const { container } = render(
      <ComposerDock
        wave={wave}
        netDiffStats={{ files: 0, added: 0, removed: 0 }}
        rosterOpen={false}
        onRosterOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onOpenFullTree={vi.fn()}
        onReviewChanges={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('normalizes stale running workers to interrupted and hides settled older waves', () => {
    const olderSwarm = makeSwarmTurn([
      { id: 'w1', agentName: 'Auditor', task: 'Audit CSS', status: 'completed' },
    ], 'completed');
    const newerPlainTurn: Turn = {
      id: 'turn-plain',
      type: 'assistant',
      sequence: 4,
      startedAt: stamp,
      completedAt: stamp,
      status: 'completed',
      metadata: { agentId: 'orchestrator' },
      steps: [{ type: 'text', id: 'txt-1', timestamp: stamp, role: 'assistant', content: 'Done.' }],
    };
    const hiddenWave = extractSwarmDockWave([olderSwarm, newerPlainTurn]);
    expect(hiddenWave.visible).toBe(false);

    const interruptedTurn = makeSwarmTurn([
      { id: 'w2', agentName: 'Verifier', task: 'Check build', status: 'running' },
    ], 'completed');
    const interruptedWave = extractSwarmDockWave([interruptedTurn]);
    expect(interruptedWave.visible).toBe(true);
    expect(interruptedWave.interrupted).toBe(1);
    expect(interruptedWave.priorityAlertItem?.runId).toBe('w2');
  });

  it('renders a 7-agent swarm pulse with priority failure jump, filters, and nested children', () => {
    const turn = makeSwarmTurn([
      { id: 'w1', agentName: 'Perf Scanner', task: 'Profile renders', status: 'running' },
      { id: 'w2', agentName: 'Bundle Verifier', task: 'Build Rspack remote', status: 'failed', summary: 'ERROR: hardcoded hex fallback' },
      { id: 'w3', agentName: 'UX Auditor', task: 'Audit contrast', status: 'completed' },
      { id: 'w4', agentName: 'i18n Parity', task: 'Check locales', status: 'completed' },
      { id: 'w5', agentName: 'API Reviewer', task: 'Verify contracts', status: 'running' },
      { id: 'w6', agentName: 'A11y Check', task: 'Check focus rings', status: 'completed' },
      { id: 'w7', agentName: 'Test Runner', task: 'Run vitest', status: 'running' },
    ], 'streaming');

    const runTree: RunTreeNode[] = [
      {
        id: 'w1',
        task: 'Perf Scanner',
        status: 'running',
        startedAt: stamp,
        children: [
          {
            id: 'w1-child',
            task: 'DOM Thrash Probe',
            status: 'completed',
            startedAt: stamp,
            completedAt: '2026-12-15T10:00:02Z',
            children: [],
          },
        ],
      },
    ];

    const wave = extractSwarmDockWave([turn], runTree);
    expect(wave.total).toBe(8);
    expect(wave.failed).toBe(1);
    expect(wave.priorityAlertItem?.title).toBe('Bundle Verifier');

    const onSelectAgent = vi.fn();
    const onRosterOpenChange = vi.fn();
    const onReviewChanges = vi.fn();

    const { rerender } = render(
      <ComposerDock
        wave={wave}
        netDiffStats={{ files: 3, added: 7, removed: 4 }}
        rosterOpen={false}
        onRosterOpenChange={onRosterOpenChange}
        onSelectAgent={onSelectAgent}
        onOpenFullTree={vi.fn()}
        onReviewChanges={onReviewChanges}
      />,
    );

    expect(screen.getByText('Swarm · 8')).toBeInTheDocument();
    expect(screen.getByText('3 files changed')).toBeInTheDocument();
    expect(screen.getByText('+7')).toBeInTheDocument();
    expect(screen.getByText('-4')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Bundle Verifier' }));
    expect(onSelectAgent).toHaveBeenCalledWith(expect.objectContaining({ runId: 'w2', title: 'Bundle Verifier' }));

    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(onReviewChanges).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Expand swarm list' }));
    expect(onRosterOpenChange).toHaveBeenCalledWith(true);

    rerender(
      <ComposerDock
        wave={wave}
        netDiffStats={{ files: 3, added: 7, removed: 4 }}
        rosterOpen
        onRosterOpenChange={onRosterOpenChange}
        onSelectAgent={onSelectAgent}
        onOpenFullTree={vi.fn()}
        onReviewChanges={onReviewChanges}
      />,
    );

    expect(screen.getByText('DOM Thrash Probe')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Failed' }));
    expect(screen.getByText('ERROR: hardcoded hex fallback')).toBeInTheDocument();
    expect(screen.queryByText('UX Auditor')).toBeNull();
  });

  // case: S-492.15
  it('excludes the parent conversation root run from swarm counts when external subagents are present', () => {
    const turn: Turn = {
      id: 'turn-parent',
      type: 'assistant',
      sequence: 2,
      startedAt: stamp,
      completedAt: stamp,
      status: 'completed',
      metadata: { agentId: 'agy-cli', runId: 'run-parent' },
      steps: [{
        type: 'subagent',
        id: 'agy-sub-5-0',
        turnId: 'sub-conv-9',
        timestamp: stamp,
        agentName: 'Root Package Inspector',
        task: 'Read package.json',
        status: 'completed',
        external: true,
      }],
    };
    const runTree: RunTreeNode[] = [
      {
        id: 'run-parent',
        task: 'Parent prompt',
        status: 'completed',
        startedAt: stamp,
        completedAt: stamp,
        children: [],
      },
      {
        id: 'agy-cli',
        task: 'Parent prompt via agentId',
        status: 'completed',
        startedAt: stamp,
        completedAt: stamp,
        children: [],
      },
    ];

    const wave = extractSwarmDockWave([turn], runTree);
    expect(wave.total).toBe(1);
    expect(wave.completed).toBe(1);
    expect(wave.items.map((item) => item.runId)).toEqual(['sub-conv-9']);
    expect(wave.items.some((item) => item.runId === 'run-parent' || item.runId === 'agy-cli')).toBe(false);
  });
});
