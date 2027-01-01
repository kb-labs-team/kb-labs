import { describe, expect, it } from 'vitest';
import {
  addOrUpdateTab,
  agentTabId,
  isCoreTabId,
  mergeLiveTabData,
  removeTab,
  surfaceTabId,
  type SessionTabState,
} from './useWorkspaceTabs.js';

describe('studio/hooks/useWorkspaceTabs', () => {
  it('distinguishes core inspector tabs from agent/surface tabs', () => {
    expect(isCoreTabId('changes')).toBe(true);
    expect(isCoreTabId('plan')).toBe(true);
    expect(isCoreTabId('runs')).toBe(true);
    expect(isCoreTabId('context')).toBe(true);
    expect(isCoreTabId(agentTabId('r1'))).toBe(false);
    expect(isCoreTabId(surfaceTabId('s1'))).toBe(false);
    expect(isCoreTabId(null)).toBe(false);
  });

  it('adds, focuses, updates, and closes browser-style tabs cleanly', () => {
    let state: SessionTabState = { tabs: [], activeTabId: null };
    state = addOrUpdateTab(state, { id: 'changes', kind: 'changes' });
    state = addOrUpdateTab(state, { id: agentTabId('r1'), kind: 'agent', agent: { runId: 'r1', title: 'Worker 1', status: 'running' } });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe('agent:r1');

    // Updating existing tab replaces in place without duplicating.
    state = addOrUpdateTab(state, { id: agentTabId('r1'), kind: 'agent', agent: { runId: 'r1', title: 'Worker 1', status: 'completed' } });
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs[1]?.kind === 'agent' && state.tabs[1].agent.status).toBe('completed');

    // Closing active tab falls back to neighbor.
    state = removeTab(state, 'agent:r1');
    expect(state.tabs).toHaveLength(1);
    expect(state.activeTabId).toBe('changes');

    state = removeTab(state, 'changes');
    expect(state).toEqual({ tabs: [], activeTabId: null });
  });

  it('merges live agent snapshots without disturbing unchanged tabs', () => {
    const initial: SessionTabState = {
      tabs: [
        { id: 'runs', kind: 'runs' },
        { id: agentTabId('r1'), kind: 'agent', agent: { runId: 'r1', title: 'Worker 1', status: 'running' } },
      ],
      activeTabId: 'agent:r1',
    };
    const unchanged = mergeLiveTabData(initial, [{ runId: 'r1', title: 'Worker 1', status: 'running' }], []);
    expect(unchanged).toBe(initial);

    const updated = mergeLiveTabData(initial, [{ runId: 'r1', title: 'Worker 1', status: 'failed', error: 'Boom' }], []);
    expect(updated).not.toBe(initial);
    expect(updated.tabs[1]?.kind === 'agent' && updated.tabs[1].agent.error).toBe('Boom');
  });
});
