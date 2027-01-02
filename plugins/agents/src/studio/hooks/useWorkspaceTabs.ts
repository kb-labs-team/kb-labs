import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StudioSurfaceDescriptor } from '@kb-labs/sdk/studio';
import type { FileLineRange } from '../workspace-link';
import { useAgentInspector, type InspectorTab } from './useAgentInspector';

export type CoreInspectorTabId = InspectorTab;

export interface AgentTabSnapshot {
  runId: string;
  title: string;
  task?: string;
  status?: 'running' | 'completed' | 'failed' | 'interrupted';
  summary?: string;
  error?: string;
  durationMs?: number;
  parentTitle?: string;
}

export type WorkspaceTab =
  | { id: 'changes'; kind: 'changes' }
  | { id: 'plan'; kind: 'plan' }
  | { id: 'runs'; kind: 'runs' }
  | { id: 'context'; kind: 'context' }
  | { id: `agent:${string}`; kind: 'agent'; agent: AgentTabSnapshot }
  | { id: `surface:${string}`; kind: 'surface'; instanceId: string; descriptor: StudioSurfaceDescriptor }
  | { id: `file:${string}`; kind: 'file'; path: string; highlightLines?: FileLineRange };

export interface SessionTabState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
}

const CORE_TABS = new Set<string>(['changes', 'plan', 'runs', 'context']);

export function isCoreTabId(id: string | null | undefined): id is CoreInspectorTabId {
  return Boolean(id && CORE_TABS.has(id));
}

function makeCoreTab(tab: CoreInspectorTabId): WorkspaceTab {
  switch (tab) {
    case 'changes': return { id: 'changes', kind: 'changes' };
    case 'plan': return { id: 'plan', kind: 'plan' };
    case 'runs': return { id: 'runs', kind: 'runs' };
    case 'context': return { id: 'context', kind: 'context' };
  }
}

export function agentTabId(runId: string): `agent:${string}` {
  return `agent:${runId}`;
}

export function surfaceTabId(instanceId: string): `surface:${string}` {
  return `surface:${instanceId}`;
}

export function fileTabId(filePath: string): `file:${string}` {
  return `file:${filePath}`;
}

export function addOrUpdateTab(state: SessionTabState, nextTab: WorkspaceTab): SessionTabState {
  const existingIdx = state.tabs.findIndex((item) => item.id === nextTab.id);
  if (existingIdx >= 0) {
    const nextTabs = state.tabs.slice();
    nextTabs[existingIdx] = nextTab;
    return { tabs: nextTabs, activeTabId: nextTab.id };
  }
  return { tabs: [...state.tabs, nextTab], activeTabId: nextTab.id };
}

export function removeTab(state: SessionTabState, tabId: string): SessionTabState {
  const idx = state.tabs.findIndex((item) => item.id === tabId);
  if (idx < 0) { return state; }
  const nextTabs = state.tabs.filter((item) => item.id !== tabId);
  if (state.activeTabId !== tabId) {
    return { tabs: nextTabs, activeTabId: state.activeTabId };
  }
  if (nextTabs.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  const fallback = nextTabs[Math.max(0, idx - 1)] ?? nextTabs[0]!;
  return { tabs: nextTabs, activeTabId: fallback.id };
}

export function mergeLiveTabData(
  state: SessionTabState,
  agents: AgentTabSnapshot[],
  surfaces: StudioSurfaceDescriptor[],
): SessionTabState {
  if (state.tabs.length === 0) { return state; }
  const agentMap = new Map(agents.map((a) => [a.runId, a]));
  const surfaceMap = new Map(surfaces.map((s) => [s.instanceId, s]));
  let changed = false;
  const nextTabs = state.tabs.map((tab) => {
    if (tab.kind === 'agent') {
      const updated = agentMap.get(tab.agent.runId);
      if (
        updated
        && (
          updated.status !== tab.agent.status
          || updated.summary !== tab.agent.summary
          || updated.error !== tab.agent.error
          || updated.durationMs !== tab.agent.durationMs
          || updated.title !== tab.agent.title
          || updated.task !== tab.agent.task
        )
      ) {
        changed = true;
        return { ...tab, agent: { ...tab.agent, ...updated } };
      }
    } else if (tab.kind === 'surface') {
      const updated = surfaceMap.get(tab.instanceId);
      if (updated && updated !== tab.descriptor) {
        changed = true;
        return { ...tab, descriptor: updated };
      }
    }
    return tab;
  });
  return changed ? { ...state, tabs: nextTabs } : state;
}

const EMPTY_SESSION_STATE: SessionTabState = { tabs: [], activeTabId: null };

/**
 * Per-session browser-style workspace tabs synchronized with `?inspector=` (`S-484.2`, `S-484.7`).
 * Strictly isolates tabs per `sessionId` and collapses without losing open tabs on panel toggle.
 */
export function useWorkspaceTabs(sessionId: string | null) {
  const inspector = useAgentInspector();
  const [bySession, setBySession] = useState<Map<string, SessionTabState>>(() => new Map());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const sessionState = useMemo(
    () => (sessionId ? (bySession.get(sessionId) ?? EMPTY_SESSION_STATE) : EMPTY_SESSION_STATE),
    [bySession, sessionId],
  );

  // When URL has `?inspector=<core>` (e.g. reload or back/forward), ensure that core tab exists & is focused.
  useEffect(() => {
    if (!sessionId || !inspector.activeTab) { return; }
    const urlTab = inspector.activeTab;
    setBySession((prev) => {
      const current = prev.get(sessionId) ?? EMPTY_SESSION_STATE;
      const activeObj = current.tabs.find((t) => t.id === current.activeTabId);
      // Keep non-core tabs active when URL holds the backing core tab (`runs`/`changes`).
      if (activeObj && !isCoreTabId(activeObj.id)) {
        return prev;
      }
      if (activeObj?.id === urlTab) {
        return prev;
      }
      const next = new Map(prev);
      next.set(sessionId, addOrUpdateTab(current, makeCoreTab(urlTab)));
      return next;
    });
  }, [sessionId, inspector.activeTab]);

  const updateSession = useCallback((targetId: string, updater: (state: SessionTabState) => SessionTabState) => {
    setBySession((prev) => {
      const current = prev.get(targetId) ?? EMPTY_SESSION_STATE;
      const updated = updater(current);
      if (updated === current) { return prev; }
      const next = new Map(prev);
      next.set(targetId, updated);
      return next;
    });
  }, []);

  const openCoreTab = useCallback((tab: CoreInspectorTabId) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    updateSession(sid, (state) => addOrUpdateTab(state, makeCoreTab(tab)));
    inspector.openTab(tab);
  }, [inspector, updateSession]);

  const openAgentTab = useCallback((agent: AgentTabSnapshot) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    const id = agentTabId(agent.runId);
    updateSession(sid, (state) => addOrUpdateTab(state, { id, kind: 'agent', agent }));
    if (inspector.activeTab !== 'runs') {
      inspector.openTab('runs');
    }
  }, [inspector, updateSession]);

  const openSurfaceTab = useCallback((descriptor: StudioSurfaceDescriptor) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    const id = surfaceTabId(descriptor.instanceId);
    updateSession(sid, (state) => addOrUpdateTab(state, { id, kind: 'surface', instanceId: descriptor.instanceId, descriptor }));
    if (!inspector.isOpen) {
      inspector.openTab('changes');
    }
  }, [inspector, updateSession]);

  const openFileTab = useCallback((filePath: string, highlightLines?: FileLineRange) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    const id = fileTabId(filePath);
    updateSession(sid, (state) =>
      addOrUpdateTab(state, {
        id,
        kind: 'file',
        path: filePath,
        ...(highlightLines ? { highlightLines } : {}),
      }),
    );
    if (!inspector.isOpen) {
      inspector.openTab('changes');
    }
  }, [inspector, updateSession]);

  const selectTab = useCallback((tabId: string) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    updateSession(sid, (state) => {
      if (!state.tabs.some((t) => t.id === tabId) || state.activeTabId === tabId) { return state; }
      return { ...state, activeTabId: tabId };
    });
    if (isCoreTabId(tabId)) {
      inspector.openTab(tabId);
    } else if (!inspector.isOpen) {
      inspector.openTab(tabId.startsWith('agent:') ? 'runs' : 'changes');
    }
  }, [inspector, updateSession]);

  const closeTab = useCallback((tabId: string) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    setBySession((prev) => {
      const current = prev.get(sid) ?? EMPTY_SESSION_STATE;
      const updated = removeTab(current, tabId);
      const next = new Map(prev);
      next.set(sid, updated);
      if (updated.activeTabId && isCoreTabId(updated.activeTabId) && updated.activeTabId !== inspector.activeTab) {
        const nextCore = updated.activeTabId;
        queueMicrotask(() => inspector.openTab(nextCore));
      } else if (!updated.activeTabId && !inspector.activeTab) {
        queueMicrotask(() => inspector.openTab('changes'));
      }
      return next;
    });
  }, [inspector]);

  const collapsePane = useCallback(() => {
    inspector.close();
  }, [inspector]);

  const togglePane = useCallback((fallbackCoreTab: CoreInspectorTabId = 'changes') => {
    const sid = sessionIdRef.current;
    if (inspector.isOpen) {
      inspector.close();
      return;
    }
    if (!sid) { return; }
    const current = bySession.get(sid) ?? EMPTY_SESSION_STATE;
    if (current.tabs.length > 0 && current.activeTabId) {
      const active = current.activeTabId;
      inspector.openTab(isCoreTabId(active) ? active : (active.startsWith('agent:') ? 'runs' : 'changes'));
      return;
    }
    updateSession(sid, (state) => addOrUpdateTab(state, makeCoreTab(fallbackCoreTab)));
    inspector.openTab(fallbackCoreTab);
  }, [bySession, inspector, updateSession]);

  const syncLiveData = useCallback((agents: AgentTabSnapshot[], surfaces: StudioSurfaceDescriptor[]) => {
    const sid = sessionIdRef.current;
    if (!sid) { return; }
    updateSession(sid, (state) => mergeLiveTabData(state, agents, surfaces));
  }, [updateSession]);

  const activeTab = useMemo(
    () => sessionState.tabs.find((t) => t.id === sessionState.activeTabId) ?? null,
    [sessionState],
  );

  const activeCoreTab: CoreInspectorTabId = useMemo(() => {
    if (activeTab && isCoreTabId(activeTab.id)) { return activeTab.id; }
    if (activeTab?.kind === 'agent') { return 'runs'; }
    return inspector.activeTab ?? 'changes';
  }, [activeTab, inspector.activeTab]);

  return {
    isOpen: inspector.isOpen,
    tabs: sessionState.tabs,
    activeTabId: sessionState.activeTabId,
    activeTab,
    activeCoreTab,
    openCoreTab,
    openAgentTab,
    openSurfaceTab,
    openFileTab,
    selectTab,
    closeTab,
    collapsePane,
    togglePane,
    syncLiveData,
  };
}
