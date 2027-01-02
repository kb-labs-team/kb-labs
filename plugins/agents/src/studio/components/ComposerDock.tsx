import React, { useMemo, useState } from 'react';
import {
  UIButton,
  UIDrawer,
  UIIcon,
  UISegmented,
  usePluginI18n,
  useViewport,
} from '@kb-labs/sdk/studio';
import type { RunTreeNode, SubAgentStep, Turn } from '../../contracts/index.js';
import type { AgentTabSnapshot } from '../hooks/useWorkspaceTabs';
import styles from './ComposerDock.module.css';

export interface SwarmDockItem extends AgentTabSnapshot {
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  depth: 0 | 1;
}

export interface SwarmDockWave {
  items: SwarmDockItem[];
  running: number;
  completed: number;
  failed: number;
  interrupted: number;
  total: number;
  isActive: boolean;
  isSettledLatest: boolean;
  visible: boolean;
  priorityAlertItem: SwarmDockItem | null;
}

export interface NetDiffStatsSummary {
  files: number;
  added: number;
  removed: number;
}

type RosterFilter = 'all' | 'active' | 'failed';

const STATUS_RANK: Record<SwarmDockItem['status'], number> = {
  failed: 0,
  running: 1,
  interrupted: 2,
  completed: 3,
};

function parseDurationMs(startedAt: string, completedAt?: string): number | undefined {
  if (!completedAt) { return undefined; }
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export function formatDockDuration(ms: number | undefined, locale = 'en'): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) { return null; }
  const isRu = locale.startsWith('ru');
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return isRu ? `${mins} мин ${secs} с` : `${mins}m ${secs}s`;
  }
  if (ms >= 1000) { return isRu ? `${(ms / 1000).toFixed(1)} с` : `${(ms / 1000).toFixed(1)}s`; }
  return isRu ? `${Math.round(ms)} мс` : `${Math.round(ms)}ms`;
}

/**
 * Extract the current/latest swarm wave for the Composer Dock (`S-484.12`).
 * - Shows running/failed/interrupted waves regardless of turn position.
 * - Shows settled waves only when they belong to the latest assistant turn.
 * - Merges 1-level nested children from `runTree` without duplicating `runId`s.
 */
export function extractSwarmDockWave(turns: Turn[], runTree?: RunTreeNode[]): SwarmDockWave {
  let latestAssistantIdx = -1;
  let latestSwarmIdx = -1;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.type !== 'assistant') { continue; }
    latestAssistantIdx = i;
    if (turn.steps.some((step) => step.type === 'subagent')) {
      latestSwarmIdx = i;
    }
  }

  const byId = new Map<string, SwarmDockItem>();
  const rootTurnRunIds = new Set<string>();
  for (const t of turns) {
    if (t.metadata?.runId) { rootTurnRunIds.add(t.metadata.runId); }
    if (t.metadata?.agentId) { rootTurnRunIds.add(t.metadata.agentId); }
  }
  const isSettledLatest = latestSwarmIdx >= 0 && latestSwarmIdx === latestAssistantIdx;

  if (latestSwarmIdx >= 0) {
    const swarmTurn = turns[latestSwarmIdx]!;
    const isStreaming = swarmTurn.status === 'streaming';
    const subagentSteps = swarmTurn.steps.filter((s): s is SubAgentStep => s.type === 'subagent');
    for (const step of subagentSteps) {
      const effectiveStatus: SwarmDockItem['status'] =
        step.status === 'running' && !isStreaming ? 'interrupted' : step.status;
      const runId = step.turnId || step.id;
      byId.set(runId, {
        runId,
        title: step.agentName || step.task,
        task: step.task,
        status: effectiveStatus,
        summary: step.summary,
        error: step.status === 'failed' ? step.summary : undefined,
        depth: 0,
      });
    }
  }

  // Merge 1-level nested children from runTree (only attaching/adding when tree exists).
  const rootGroups: Array<{ parent: SwarmDockItem; children: SwarmDockItem[] }> = [];
  if (Array.isArray(runTree) && runTree.length > 0) {
    for (const root of runTree) {
      // Skip the conversation's own parent run so external/nested subagents are not double-counted.
      if (!byId.has(root.id) && rootTurnRunIds.has(root.id)) {
        if (Array.isArray(root.children) && root.children.length > 0) {
          for (const child of root.children) {
            const existingChild = byId.get(child.id);
            const childItem: SwarmDockItem = existingChild
              ? {
                ...existingChild,
                status: child.status,
                summary: child.summary ?? existingChild.summary,
                error: child.status === 'failed' ? (child.summary ?? existingChild.error) : existingChild.error,
                durationMs: parseDurationMs(child.startedAt, child.completedAt) ?? existingChild.durationMs,
                depth: 0,
              }
              : {
                runId: child.id,
                title: child.task,
                task: child.task,
                status: child.status,
                summary: child.summary,
                error: child.status === 'failed' ? child.summary : undefined,
                durationMs: parseDurationMs(child.startedAt, child.completedAt),
                depth: 0,
              };
            byId.set(child.id, childItem);
            rootGroups.push({ parent: childItem, children: [] });
          }
        }
        continue;
      }

      const existingRoot = byId.get(root.id);
      const rootItem: SwarmDockItem = existingRoot
        ? {
          ...existingRoot,
          status: root.status,
          summary: root.summary ?? existingRoot.summary,
          error: root.status === 'failed' ? (root.summary ?? existingRoot.error) : existingRoot.error,
          durationMs: parseDurationMs(root.startedAt, root.completedAt) ?? existingRoot.durationMs,
        }
        : {
          runId: root.id,
          title: root.task,
          task: root.task,
          status: root.status,
          summary: root.summary,
          error: root.status === 'failed' ? root.summary : undefined,
          durationMs: parseDurationMs(root.startedAt, root.completedAt),
          depth: 0,
        };
      byId.set(root.id, rootItem);

      const children: SwarmDockItem[] = [];
      if (Array.isArray(root.children)) {
        for (const child of root.children) {
          if (byId.has(child.id)) {
            const existingChild = byId.get(child.id)!;
            children.push({
              ...existingChild,
              status: child.status,
              summary: child.summary ?? existingChild.summary,
              error: child.status === 'failed' ? (child.summary ?? existingChild.error) : existingChild.error,
              durationMs: parseDurationMs(child.startedAt, child.completedAt) ?? existingChild.durationMs,
              depth: 1,
              parentTitle: rootItem.title,
            });
            byId.delete(child.id);
          } else {
            children.push({
              runId: child.id,
              title: child.task,
              task: child.task,
              status: child.status,
              summary: child.summary,
              error: child.status === 'failed' ? child.summary : undefined,
              durationMs: parseDurationMs(child.startedAt, child.completedAt),
              depth: 1,
              parentTitle: rootItem.title,
            });
          }
        }
      }
      rootGroups.push({ parent: rootItem, children });
    }
  }

  // Order roots by urgency, preserving children tucked right under their parent.
  const usedIds = new Set<string>();
  const orderedGroups: Array<{ parent: SwarmDockItem; children: SwarmDockItem[] }> = [];
  for (const g of rootGroups) {
    usedIds.add(g.parent.runId);
    g.children.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
    orderedGroups.push(g);
  }
  for (const item of byId.values()) {
    if (!usedIds.has(item.runId)) {
      orderedGroups.push({ parent: item, children: [] });
    }
  }

  const groupRank = (g: { parent: SwarmDockItem; children: SwarmDockItem[] }) =>
    Math.min(STATUS_RANK[g.parent.status], ...g.children.map((c) => STATUS_RANK[c.status]));
  orderedGroups.sort((a, b) => groupRank(a) - groupRank(b));

  const items: SwarmDockItem[] = [];
  for (const g of orderedGroups) {
    items.push(g.parent);
    for (const child of g.children) {
      items.push(child);
    }
  }

  // Prefer leaf workers when counting only if there's an explicit swarm turn? Count all unique items honestly.
  let running = 0;
  let completed = 0;
  let failed = 0;
  let interrupted = 0;
  for (const item of items) {
    if (item.status === 'running') { running++; }
    else if (item.status === 'completed') { completed++; }
    else if (item.status === 'failed') { failed++; }
    else if (item.status === 'interrupted') { interrupted++; }
  }

  const total = items.length;
  const isActive = running > 0 || failed > 0 || interrupted > 0;
  const visible = isActive || (isSettledLatest && total > 0);
  const priorityAlertItem =
    items.find((item) => item.status === 'failed')
    ?? items.find((item) => item.status === 'interrupted')
    ?? null;

  return {
    items,
    running,
    completed,
    failed,
    interrupted,
    total,
    isActive,
    isSettledLatest,
    visible,
    priorityAlertItem,
  };
}

function statusIcon(status: SwarmDockItem['status']) {
  if (status === 'failed') { return { name: 'x-circle' as const, color: 'error' as const, spin: false }; }
  if (status === 'running') { return { name: 'loader' as const, color: 'warning' as const, spin: true }; }
  if (status === 'interrupted') { return { name: 'alert-circle' as const, color: 'warning' as const, spin: false }; }
  return { name: 'check-circle' as const, color: 'success' as const, spin: false };
}

interface ComposerDockProps {
  wave: SwarmDockWave;
  netDiffStats?: NetDiffStatsSummary | null;
  rosterOpen: boolean;
  onRosterOpenChange: (open: boolean) => void;
  onSelectAgent: (agent: AgentTabSnapshot) => void;
  onOpenFullTree: () => void;
  onReviewChanges: () => void;
}

/**
 * Calm, docked status cartridge perched directly above the composer (`S-484.12`).
 * Renders zero pixels when there is neither a visible swarm wave nor net file changes.
 */
export function ComposerDock({
  wave,
  netDiffStats,
  rosterOpen,
  onRosterOpenChange,
  onSelectAgent,
  onOpenFullTree,
  onReviewChanges,
}: ComposerDockProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const viewport = useViewport();
  const isMobile = viewport.isMobile;
  const [filter, setFilter] = useState<RosterFilter>('all');

  const showSwarm = wave.visible;
  const showDiff = Boolean(netDiffStats && netDiffStats.files > 0);
  const hasMixedStatuses =
    [wave.running > 0, wave.failed > 0 || wave.interrupted > 0, wave.completed > 0].filter(Boolean).length >= 2;
  const showFilters = wave.total >= 5 && hasMixedStatuses;

  const filteredItems = useMemo(() => {
    if (!showFilters || filter === 'all') { return wave.items; }
    if (filter === 'active') {
      return wave.items.filter((item) => item.status === 'running' || item.status === 'interrupted');
    }
    return wave.items.filter((item) => item.status === 'failed' || item.status === 'interrupted');
  }, [wave.items, filter, showFilters]);

  if (!showSwarm && !showDiff) { return null; }

  const singleItem = wave.total === 1 ? wave.items[0]! : null;
  const statusParts: Array<{ key: string; text: string; compact: string; tone?: 'running' | 'failed' | 'interrupted' }> = [];
  if (wave.running > 0) {
    statusParts.push({
      key: 'running',
      text: t('dock.swarmRunning', { count: wave.running }, `${wave.running} running`),
      compact: `● ${wave.running}`,
      tone: 'running',
    });
  }
  if (wave.completed > 0) {
    statusParts.push({
      key: 'done',
      text: t('dock.swarmDone', { count: wave.completed }, `${wave.completed} done`),
      compact: `✓ ${wave.completed}`,
    });
  }
  if (wave.failed > 0) {
    statusParts.push({
      key: 'failed',
      text: t('dock.swarmFailed', { count: wave.failed }, `${wave.failed} failed`),
      compact: `✕ ${wave.failed}`,
      tone: 'failed',
    });
  }
  if (wave.interrupted > 0) {
    statusParts.push({
      key: 'interrupted',
      text: t('dock.swarmInterrupted', { count: wave.interrupted }, `${wave.interrupted} interrupted`),
      compact: `! ${wave.interrupted}`,
      tone: 'interrupted',
    });
  }

  const rosterBody = (
    <>
      {showFilters && (
        <div className={styles.rosterFilters}>
          <UISegmented
            block
            size="sm"
            aria-label={t('dock.swarmAria', undefined, 'Swarm status')}
            value={filter}
            onChange={(next) => setFilter(String(next) as RosterFilter)}
            options={[
              { value: 'all', label: t('dock.filterAll', undefined, 'All') },
              { value: 'active', label: t('dock.filterActive', undefined, 'Active') },
              { value: 'failed', label: t('dock.filterFailed', undefined, 'Failed') },
            ]}
          />
        </div>
      )}

      <div className={styles.rosterList}>
        {filteredItems.map((item) => {
          const icon = statusIcon(item.status);
          const dur = formatDockDuration(item.durationMs, locale);
          const detail = item.status === 'failed'
            ? (item.error ?? item.summary ?? item.task)
            : (item.summary ?? item.task);
          return (
            <UIButton
              key={item.runId}
              size="small"
              variant="text"
              className={`${styles.rosterRow} ${item.depth === 1 ? styles.rosterRowChild : ''}`}
              onClick={() => {
                onRosterOpenChange(false);
                onSelectAgent(item);
              }}
            >
              <UIIcon name={icon.name} size="xs" color={icon.color} spin={icon.spin} />
              <span className={styles.rosterRowText}>
                <span className={styles.rosterRowTitle}>{item.title}</span>
                {detail && detail !== item.title && (
                  <span className={`${styles.rosterRowDetail} ${item.status === 'failed' ? styles.rosterRowError : ''}`}>
                    {detail}
                  </span>
                )}
              </span>
              {dur && <span className={styles.rosterRowDur}>{dur}</span>}
              <UIIcon name="RightOutlined" size="xs" color="tertiary" />
            </UIButton>
          );
        })}
      </div>
    </>
  );

  return (
    <div className={styles.dockWrap}>
      {showSwarm && rosterOpen && (isMobile ? (
        <UIDrawer
          open
          mobileBottomSheet
          snapPoints={[0.62, 0.92]}
          onClose={() => onRosterOpenChange(false)}
          aria-label={t('dock.swarmAria', undefined, 'Swarm status')}
          title={(
            <div className={styles.rosterTitleGroup}>
              <UIIcon name="git-fork" size="xs" color="secondary" />
              <span className={styles.rosterTitle}>
                {t('dock.swarmCount', { count: wave.total }, `Swarm · ${wave.total}`)}
              </span>
              <UIButton
                size="small"
                variant="text"
                className={styles.rosterLinkBtn}
                onClick={() => {
                  onRosterOpenChange(false);
                  onOpenFullTree();
                }}
              >
                {t('dock.openFullTree', undefined, 'Open full tree')}
              </UIButton>
            </div>
          )}
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 } }}
        >
          {rosterBody}
        </UIDrawer>
      ) : (
        <section
          role="dialog"
          aria-label={t('dock.swarmAria', undefined, 'Swarm status')}
          className={styles.rosterPopover}
        >
          <header className={styles.rosterHeader}>
            <div className={styles.rosterTitleGroup}>
              <UIIcon name="git-fork" size="xs" color="secondary" />
              <span className={styles.rosterTitle}>
                {t('dock.swarmCount', { count: wave.total }, `Swarm · ${wave.total}`)}
              </span>
            </div>
            <div className={styles.rosterHeaderActions}>
              <UIButton
                size="small"
                variant="text"
                className={styles.rosterLinkBtn}
                onClick={() => {
                  onRosterOpenChange(false);
                  onOpenFullTree();
                }}
              >
                {t('dock.openFullTree', undefined, 'Open full tree')}
              </UIButton>
              <UIButton
                size="small"
                variant="text"
                aria-label={t('dock.collapseRoster', undefined, 'Collapse swarm list')}
                icon={<UIIcon name="CloseOutlined" size="xs" />}
                onClick={() => onRosterOpenChange(false)}
              />
            </div>
          </header>
          {rosterBody}
        </section>
      ))}

      <div className={styles.dock} role="region" aria-label={t('dock.swarmAria', undefined, 'Swarm status')}>
        {showSwarm && (
          <div className={styles.swarmRow}>
            {singleItem ? (
              <UIButton
                size="small"
                variant="text"
                className={styles.swarmTrigger}
                onClick={() => onSelectAgent(singleItem)}
              >
                <UIIcon
                  name={statusIcon(singleItem.status).name}
                  size="xs"
                  color={statusIcon(singleItem.status).color}
                  spin={statusIcon(singleItem.status).spin}
                />
                <span className={styles.swarmLead}>{singleItem.title}</span>
                {singleItem.task && singleItem.task !== singleItem.title && (
                  <span className={styles.swarmSingleTask}>{singleItem.task}</span>
                )}
              </UIButton>
            ) : (
              <UIButton
                size="small"
                variant="text"
                aria-expanded={rosterOpen}
                className={styles.swarmTrigger}
                onClick={() => onRosterOpenChange(!rosterOpen)}
              >
                <UIIcon name="git-fork" size="xs" color="secondary" />
                <span className={styles.swarmLead}>
                  {t('dock.swarmCount', { count: wave.total }, `Swarm · ${wave.total}`)}
                </span>
                <span className={styles.swarmMeta} aria-label={statusParts.map((p) => p.text).join(' · ')}>
                  {statusParts.map((part, idx) => (
                    <React.Fragment key={part.key}>
                      {idx > 0 && <span className={styles.swarmSep} aria-hidden="true">·</span>}
                      <span className={styles.swarmCountPart} data-tone={part.tone}>
                        <span className={styles.swarmCountFull}>{part.text}</span>
                        <span className={styles.swarmCountCompact} aria-hidden="true">{part.compact}</span>
                      </span>
                    </React.Fragment>
                  ))}
                </span>
              </UIButton>
            )}

            <div className={styles.swarmActions}>
              {!singleItem && wave.priorityAlertItem && (
                <UIButton
                  size="small"
                  variant="text"
                  className={styles.alertJumpBtn}
                  data-tone={wave.priorityAlertItem.status}
                  onClick={() => onSelectAgent(wave.priorityAlertItem!)}
                  title={wave.priorityAlertItem.title}
                >
                  <UIIcon
                    name={statusIcon(wave.priorityAlertItem.status).name}
                    size="xs"
                    color={statusIcon(wave.priorityAlertItem.status).color}
                  />
                  <span className={styles.alertJumpLabel}>{wave.priorityAlertItem.title}</span>
                </UIButton>
              )}
              <UIButton
                size="small"
                variant="text"
                className={styles.chevronBtn}
                aria-expanded={rosterOpen}
                aria-label={rosterOpen
                  ? t('dock.collapseRoster', undefined, 'Collapse swarm list')
                  : t('dock.expandRoster', undefined, 'Expand swarm list')}
                icon={<UIIcon name={rosterOpen ? 'DownOutlined' : 'UpOutlined'} size="xs" />}
                onClick={() => onRosterOpenChange(!rosterOpen)}
              />
            </div>
          </div>
        )}

        {showDiff && netDiffStats && (
          <div className={`${styles.diffRow} ${showSwarm ? styles.diffRowBorder : ''}`}>
            <div className={styles.diffSummary}>
              <span className={styles.diffFiles}>
                {t(
                  'dock.filesChanged',
                  { count: netDiffStats.files },
                  `${netDiffStats.files} ${netDiffStats.files === 1 ? 'file' : 'files'} changed`,
                )}
              </span>
              <span className={styles.diffAdded}>+{netDiffStats.added}</span>
              <span className={styles.diffRemoved}>-{netDiffStats.removed}</span>
            </div>
            <UIButton
              size="small"
              variant="text"
              className={styles.reviewBtn}
              onClick={onReviewChanges}
            >
              {t('dock.review', undefined, 'Review')}
            </UIButton>
          </div>
        )}
      </div>
    </div>
  );
}
