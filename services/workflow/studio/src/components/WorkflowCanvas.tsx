import React, { useMemo, useRef, useState } from 'react';
import {
  getWorkflowStatusPresentation,
  type GraphValidationIssue,
  type SourceSyntaxError,
  type UnsupportedYamlConstruct,
} from '@kb-labs/workflow-contracts/authoring';
import { AlertTriangle, Clock, Code2, GitCompare, Plus, RotateCcw, Shield, Zap } from 'lucide-react';
import type { DryRunResponse } from '../api/authoring-client';
import {
  ROW_GAP,
  type ClientGraphEdge,
  type ClientGraphProjection,
  type ClientJobNode,
  type ClientStepNode,
} from '../graph/layout';
import { formatPlural, type StudioLocale, type TranslateFn } from '../i18n/messages';
import type { LiveRunOverlay, StudioLayers, StudioMode } from '../state/use-studio-store';
import type { AiDiffBadgeKind } from './AiProposalDrawer';
import styles from '../styles/studio.module.css';

export interface WorkflowCanvasProps {
  projection: ClientGraphProjection | null;
  parseStatus: 'valid' | 'invalid';
  syntaxErrors?: readonly SourceSyntaxError[];
  unsupportedConstructs: readonly UnsupportedYamlConstruct[];
  validationIssues: readonly GraphValidationIssue[];
  mode: StudioMode;
  layers: StudioLayers;
  selectedNodeId: string | null;
  outlineOpen: boolean;
  splitYamlOpen?: boolean;
  externalTriggerCount: number;
  dryRunResult: DryRunResponse | null;
  liveRunOverlay: LiveRunOverlay | null;
  compareWithRunOpen?: boolean;
  aiDiffByNodeId?: Readonly<Record<string, AiDiffBadgeKind>>;
  locale?: StudioLocale;
  t: TranslateFn;
  onSelectNode: (nodeId: string | null) => void;
  onRequestInsertStep: (jobKey: string, insertIndex?: number) => void;
  onOpenYamlEditor?: () => void;
  onToggleCompareWithRun?: () => void;
  onOpenRerun?: () => void;
}

interface OutlineEntry {
  id: string;
  label: string;
  kind: 'trigger' | 'job' | 'step';
  jobKey?: string;
  indent: number;
  meta?: string;
}

function resolveStepKindLabel(uses?: string): string {
  if (!uses) {
    return 'STEP';
  }
  if (uses === 'builtin:shell') {
    return 'SHELL';
  }
  if (uses === 'builtin:approval') {
    return 'APPROVAL';
  }
  if (uses === 'builtin:gate') {
    return 'GATE';
  }
  if (uses === 'builtin:wait-event') {
    return 'WAIT';
  }
  if (uses === 'builtin:workspace-patch') {
    return 'PATCH';
  }
  if (uses.startsWith('workflow:')) {
    return 'WORKFLOW';
  }
  if (uses.startsWith('command:')) {
    return 'COMMAND';
  }
  return 'PLUGIN';
}

function formatMs(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}s`;
  }
  return `${Math.round(value)}ms`;
}

function formatCost(value: number | null | undefined, naLabel: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return naLabel;
  }
  return `$${value.toFixed(4)}`;
}

function computeEdgePath(
  edge: ClientGraphEdge,
  jobsById: ReadonlyMap<string, ClientJobNode>,
  stepsById: ReadonlyMap<string, ClientStepNode>,
): string | null {
  const srcJob = jobsById.get(edge.source);
  const tgtJob = jobsById.get(edge.target);
  const srcStep = stepsById.get(edge.source);
  const tgtStep = stepsById.get(edge.target);

  if (edge.kind === 'needs' || edge.kind === 'artifact') {
    if (!srcJob || !tgtJob) {
      return null;
    }
    const sx = srcJob.x + srcJob.width / 2;
    const sy = srcJob.y + srcJob.height;
    const tx = tgtJob.x + tgtJob.width / 2;
    const ty = tgtJob.y;
    const midY = (sy + ty) / 2;
    return `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;
  }

  if (edge.kind === 'step') {
    if (!srcStep || !tgtStep) {
      return null;
    }
    const sx = srcStep.x + srcStep.width / 2;
    const sy = srcStep.y + srcStep.height;
    const tx = tgtStep.x + tgtStep.width / 2;
    const ty = tgtStep.y;
    return `M ${sx} ${sy} L ${tx} ${ty}`;
  }

  if (edge.kind === 'gate_restart' || edge.kind === 'gate_skip') {
    if (!srcStep) {
      return null;
    }
    const sx = srcStep.x + srcStep.width;
    const sy = srcStep.y + srcStep.height / 2;
    const targetBox = tgtStep ?? tgtJob;
    if (!targetBox) {
      return null;
    }
    const tx = targetBox.x + targetBox.width;
    const ty = targetBox.y + targetBox.height / 2;
    const gutterX = Math.max(sx, tx) + 34;
    return `M ${sx} ${sy} C ${gutterX} ${sy}, ${gutterX} ${ty}, ${tx} ${ty}`;
  }

  if (edge.kind === 'data') {
    const srcBox = srcJob ?? srcStep;
    const tgtBox = tgtStep ?? tgtJob;
    if (!srcBox || !tgtBox) {
      return null;
    }
    const sx = srcBox.x + srcBox.width / 2;
    const sy = srcBox.y + srcBox.height;
    const tx = tgtBox.x + tgtBox.width / 2;
    const ty = tgtBox.y;
    const midY = (sy + ty) / 2;
    return `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;
  }

  return null;
}

export const WorkflowCanvas: React.FC<WorkflowCanvasProps> = ({
  projection,
  parseStatus,
  syntaxErrors = [],
  unsupportedConstructs,
  validationIssues,
  mode,
  layers,
  selectedNodeId,
  outlineOpen,
  splitYamlOpen = false,
  externalTriggerCount,
  dryRunResult,
  liveRunOverlay,
  compareWithRunOpen = false,
  aiDiffByNodeId = {},
  locale = 'en',
  t,
  onSelectNode,
  onRequestInsertStep,
  onOpenYamlEditor,
  onToggleCompareWithRun,
  onOpenRerun,
}) => {
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const outlineRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const isStale = parseStatus === 'invalid';
  const hasUnsupported = unsupportedConstructs.length > 0;
  const isReadOnly = isStale || hasUnsupported;

  const jobsById = useMemo(() => {
    const map = new Map<string, ClientJobNode>();
    for (const job of projection?.jobs ?? []) {
      map.set(job.id, job);
    }
    return map;
  }, [projection]);

  const stepsById = useMemo(() => {
    const map = new Map<string, ClientStepNode>();
    for (const step of projection?.steps ?? []) {
      map.set(step.id, step);
    }
    return map;
  }, [projection]);

  const issuesByNode = useMemo(() => {
    const map = new Map<string, GraphValidationIssue[]>();
    for (const issue of validationIssues) {
      if (!issue.nodeId) {
        continue;
      }
      const list = map.get(issue.nodeId) ?? [];
      list.push(issue);
      map.set(issue.nodeId, list);
    }
    return map;
  }, [validationIssues]);

  const dryRunByNode = useMemo(() => {
    const map = new Map<string, DryRunResponse['steps'][number]>();
    for (const entry of dryRunResult?.steps ?? []) {
      map.set(entry.nodeId, entry);
    }
    return map;
  }, [dryRunResult]);

  const heatmapSummary = useMemo(() => {
    if (!liveRunOverlay) {
      return null;
    }
    const statuses = Object.values(liveRunOverlay.nodeStatuses);
    const computedSum = statuses.reduce((acc, s) => acc + (s.computeMs ?? s.durationMs ?? 0), 0);
    const queueSum = statuses.reduce((acc, s) => acc + (s.queueWaitMs ?? 0), 0);
    const approvalSum = statuses.reduce((acc, s) => acc + (s.approvalWaitMs ?? 0), 0);
    const wallClockMs =
      liveRunOverlay.wallClockMs ??
      Math.max(
        computedSum > 0 ? Math.max(...statuses.map((s) => s.durationMs ?? 0)) : 0,
        queueSum + approvalSum,
      );
    const computeMs = liveRunOverlay.computeMs ?? computedSum;
    const queueWaitMs = liveRunOverlay.queueWaitMs ?? queueSum;
    const approvalWaitMs = liveRunOverlay.approvalWaitMs ?? approvalSum;
    const maxBar = Math.max(1, wallClockMs, computeMs, queueWaitMs, approvalWaitMs);
    const hasMissingMetering =
      liveRunOverlay.totalCostUsd === null ||
      liveRunOverlay.totalCostUsd === undefined ||
      statuses.some((s) => s.costUsd === null || s.costUsd === undefined);
    const minSamples = liveRunOverlay.minComparableSamples ?? 10;
    const sampleCount = liveRunOverlay.comparableSampleCount ?? 0;
    const anomaliesSuppressed = sampleCount < minSamples;

    return {
      wallClockMs,
      computeMs,
      queueWaitMs,
      approvalWaitMs,
      maxBar,
      totalCostUsd: hasMissingMetering ? null : liveRunOverlay.totalCostUsd,
      hasMissingMetering,
      anomaliesSuppressed,
      sampleCount,
      minSamples,
    };
  }, [liveRunOverlay]);

  const visibleEdges = useMemo(() => {
    if (!projection) {
      return [];
    }
    return projection.edges.filter((edge) => {
      if (
        edge.kind === 'needs' ||
        edge.kind === 'step' ||
        edge.kind === 'gate_restart' ||
        edge.kind === 'gate_skip'
      ) {
        return true;
      }
      if (edge.kind === 'artifact') {
        return layers.artifacts;
      }
      if (edge.kind === 'data') {
        if (!layers.dataFlow) {
          return false;
        }
        const focusId = selectedNodeId ?? hoveredNodeId;
        if (!focusId) {
          return false;
        }
        return (
          edge.source === focusId ||
          edge.target === focusId ||
          (edge.targetJobKey ? `job:${edge.targetJobKey}` === focusId : false)
        );
      }
      return false;
    });
  }, [projection, layers.artifacts, layers.dataFlow, selectedNodeId, hoveredNodeId]);

  const connectedToHovered = useMemo(() => {
    if (!hoveredNodeId) {
      return null;
    }
    const set = new Set<string>([hoveredNodeId]);
    for (const edge of visibleEdges) {
      if (edge.source === hoveredNodeId || edge.target === hoveredNodeId) {
        set.add(edge.source);
        set.add(edge.target);
      }
    }
    const hoveredStep = stepsById.get(hoveredNodeId);
    if (hoveredStep) {
      set.add(hoveredStep.parentId);
    }
    return set;
  }, [hoveredNodeId, visibleEdges, stepsById]);

  const outlineEntries = useMemo<OutlineEntry[]>(() => {
    if (!projection) {
      return [];
    }
    const entries: OutlineEntry[] = [
      {
        id: 'trigger',
        label: t('canvas.triggerTitle'),
        kind: 'trigger',
        indent: 0,
        meta:
          projection.manualEnabled || externalTriggerCount > 0
            ? 'manual'
            : t('canvas.triggerNoActive'),
      },
    ];
    for (const job of projection.jobs) {
      entries.push({
        id: job.id,
        label: job.jobKey,
        kind: 'job',
        jobKey: job.jobKey,
        indent: 1,
        meta: job.runsOn,
      });
      for (const step of projection.steps.filter((s) => s.jobKey === job.jobKey)) {
        entries.push({
          id: step.id,
          label: step.label,
          kind: 'step',
          jobKey: job.jobKey,
          indent: 2,
          meta: step.uses ?? 'step',
        });
      }
    }
    return entries;
  }, [projection, externalTriggerCount, t]);

  const boardBounds = useMemo(() => {
    if (!projection || projection.jobs.length === 0) {
      return { width: 320, height: 240 };
    }
    let maxRight = 320;
    let maxBottom = 240;
    for (const job of projection.jobs) {
      maxRight = Math.max(maxRight, job.x + job.width + 64);
      maxBottom = Math.max(maxBottom, job.y + job.height + 48);
    }
    return { width: maxRight, height: maxBottom };
  }, [projection]);

  const handleOutlineKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = Math.min(outlineEntries.length - 1, index + 1);
      outlineRefs.current[next]?.focus();
      const entry = outlineEntries[next];
      if (entry) {
        onSelectNode(entry.id);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = Math.max(0, index - 1);
      outlineRefs.current[prev]?.focus();
      const entry = outlineEntries[prev];
      if (entry) {
        onSelectNode(entry.id);
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const entry = outlineEntries[index];
      if (entry) {
        onSelectNode(entry.id);
      }
    }
  };

  if (!projection) {
    if (isStale) {
      return (
        <div
          className={styles.invalidEmptyStage}
          data-testid="invalid-yaml-diagnostic"
          role="alert"
        >
          <div className={styles.invalidDiagnosticCard}>
            <div className={styles.invalidDiagnosticHeader}>
              <AlertTriangle size={18} aria-hidden="true" className={styles.invalidDiagnosticIcon} />
              <div>
                <h2 className={styles.invalidDiagnosticTitle}>
                  {t('canvas.invalidYamlTitle')}
                </h2>
                <p className={styles.invalidDiagnosticBody}>
                  {t('canvas.invalidYamlBody')}
                </p>
              </div>
            </div>

            {syntaxErrors.length > 0 && (
              <ul className={styles.invalidErrorList} data-testid="invalid-yaml-error-list">
                {syntaxErrors.map((err, idx) => {
                  const loc =
                    typeof err.line === 'number'
                      ? typeof err.column === 'number'
                        ? `${t('yaml.lineLabel', { line: err.line })}:${err.column}`
                        : t('yaml.lineLabel', { line: err.line })
                      : null;
                  return (
                    <li key={idx} className={styles.invalidErrorItem}>
                      {loc && <span className={styles.invalidErrorLoc}>{loc}</span>}
                      <span>{err.message}</span>
                    </li>
                  );
                })}
              </ul>
            )}

            {!splitYamlOpen && onOpenYamlEditor && (
              <div>
                <button
                  type="button"
                  className={styles.primaryCta}
                  onClick={onOpenYamlEditor}
                  data-testid="open-yaml-from-empty-btn"
                >
                  <Code2 size={13} aria-hidden="true" />
                  {t('canvas.openYamlEditor')}
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className={styles.canvasStage} data-testid="workflow-canvas-empty">
        <p>{t('canvas.emptyState')}</p>
      </div>
    );
  }

  const hasActiveTrigger = projection.manualEnabled || externalTriggerCount > 0;
  const naLabel = t('heatmap.costUnavailable');

  return (
    <div className={styles.canvasSplitRow}>
      {outlineOpen && (
        <aside
          className={styles.outlinePanel}
          aria-label={t('canvas.outlineTitle')}
          data-testid="structured-outline"
        >
          <div className={styles.outlineHeader}>{t('canvas.outlineTitle')}</div>
          <ul role="listbox" aria-label={t('canvas.outlineTitle')} className={styles.outlineList}>
            {outlineEntries.map((entry, idx) => {
              const selected = selectedNodeId === entry.id;
              return (
                <li key={entry.id} role="option" aria-selected={selected}>
                  <button
                    ref={(el) => {
                      outlineRefs.current[idx] = el;
                    }}
                    type="button"
                    className={`${styles.outlineItemBtn} ${
                      selected ? styles.outlineItemBtnSelected : ''
                    }`}
                    style={{ paddingLeft: 8 + entry.indent * 12 }}
                    onClick={() => onSelectNode(entry.id)}
                    onKeyDown={(e) => handleOutlineKeyDown(e, idx)}
                    data-testid={`outline-item-${entry.id}`}
                  >
                    <span>{entry.label}</span>
                    <span className={styles.stepKindLabel}>{entry.meta}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>
      )}

      <div className={styles.canvasMainCol}>
        {mode === 'live-run' && liveRunOverlay && (
          <div className={styles.liveRunBanner} data-testid="live-run-banner">
            <div className={styles.liveRunBannerInfo}>
              <Clock size={14} aria-hidden="true" />
              <span>
                {t('liveRun.viewingBanner', {
                  runId: liveRunOverlay.runId,
                  rev: (liveRunOverlay.revision ?? liveRunOverlay.sourceHash ?? 'unknown').slice(0, 7),
                })}
              </span>
            </div>
            <div className={styles.liveRunBannerActions}>
              {onToggleCompareWithRun && (
                <button
                  type="button"
                  className={`${styles.toolBtn} ${compareWithRunOpen ? styles.toolBtnActive : ''}`}
                  aria-pressed={compareWithRunOpen}
                  onClick={onToggleCompareWithRun}
                  data-testid="live-run-compare-toggle"
                >
                  <GitCompare size={12} aria-hidden="true" />
                  {t('header.compareWithRun')}
                </button>
              )}
              {onOpenRerun && (
                <button
                  type="button"
                  className={styles.toolBtn}
                  onClick={onOpenRerun}
                  data-testid="open-rerun-btn"
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  {t('rerun.triggerButton')}
                </button>
              )}
            </div>
          </div>
        )}

        {layers.heatmap && (
          <div className={styles.heatmapPanel} data-testid="heatmap-overlay">
            <div className={styles.heatmapTitleRow}>
              <strong className={styles.heatmapTitle}>{t('heatmap.title')}</strong>
              <span className={styles.metaBadge} data-testid="heatmap-total-cost">
                {t('heatmap.costLabel')}:{' '}
                {heatmapSummary ? formatCost(heatmapSummary.totalCostUsd, naLabel) : naLabel}
              </span>
            </div>
            {heatmapSummary ? (
              <>
                <div className={styles.heatmapBars}>
                  <div className={styles.heatmapBarRow}>
                    <span className={styles.heatmapBarLabel}>{t('heatmap.wallClock')}</span>
                    <div className={styles.heatmapBarTrack}>
                      <div
                        className={styles.heatmapBarWall}
                        style={{ width: `${(heatmapSummary.wallClockMs / heatmapSummary.maxBar) * 100}%` }}
                      />
                    </div>
                    <span className={styles.heatmapBarVal}>{formatMs(heatmapSummary.wallClockMs)}</span>
                  </div>
                  <div className={styles.heatmapBarRow}>
                    <span className={styles.heatmapBarLabel}>{t('heatmap.compute')}</span>
                    <div className={styles.heatmapBarTrack}>
                      <div
                        className={styles.heatmapBarCompute}
                        style={{ width: `${(heatmapSummary.computeMs / heatmapSummary.maxBar) * 100}%` }}
                      />
                    </div>
                    <span className={styles.heatmapBarVal}>{formatMs(heatmapSummary.computeMs)}</span>
                  </div>
                  <div className={styles.heatmapBarRow}>
                    <span className={styles.heatmapBarLabel}>{t('heatmap.queueWait')}</span>
                    <div className={styles.heatmapBarTrack}>
                      <div
                        className={styles.heatmapBarQueue}
                        style={{ width: `${(heatmapSummary.queueWaitMs / heatmapSummary.maxBar) * 100}%` }}
                      />
                    </div>
                    <span className={styles.heatmapBarVal}>{formatMs(heatmapSummary.queueWaitMs)}</span>
                  </div>
                  <div className={styles.heatmapBarRow}>
                    <span className={styles.heatmapBarLabel}>{t('heatmap.approvalWait')}</span>
                    <div className={styles.heatmapBarTrack}>
                      <div
                        className={styles.heatmapBarApproval}
                        style={{ width: `${(heatmapSummary.approvalWaitMs / heatmapSummary.maxBar) * 100}%` }}
                      />
                    </div>
                    <span className={styles.heatmapBarVal}>{formatMs(heatmapSummary.approvalWaitMs)}</span>
                  </div>
                </div>
                {heatmapSummary.anomaliesSuppressed && (
                  <div className={styles.stepSublabel} data-testid="heatmap-anomaly-suppressed">
                    {t('heatmap.anomalySuppressed', {
                      count: heatmapSummary.sampleCount,
                      min: heatmapSummary.minSamples,
                    })}
                  </div>
                )}
              </>
            ) : (
              <div className={styles.stepSublabel}>{t('heatmap.noRunData')}</div>
            )}
          </div>
        )}

        {isStale && (
          <div
            role="alert"
            className={styles.staleBanner}
            data-testid="stale-graph-banner"
          >
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <div className={styles.staleBannerTitle}>{t('canvas.staleBannerTitle')}</div>
              <div>{t('canvas.staleBannerBody')}</div>
            </div>
          </div>
        )}

        {!isStale && hasUnsupported && (
          <div
            role="alert"
            className={styles.staleBanner}
            data-testid="unsupported-construct-banner"
          >
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <div className={styles.staleBannerTitle}>{t('canvas.unsupportedBannerTitle')}</div>
              <div>{t('canvas.unsupportedBannerBody')}</div>
            </div>
          </div>
        )}

        <div
          className={`${styles.canvasStage} ${isStale ? styles.canvasStale : ''}`}
          role="region"
          aria-label={t('canvas.ariaLabel')}
          data-testid="workflow-canvas"
          data-stale={isStale ? 'true' : 'false'}
          data-readonly={isReadOnly ? 'true' : 'false'}
        >
          <button
            type="button"
            className={`${styles.triggerNode} ${
              selectedNodeId === 'trigger' ? styles.triggerNodeSelected : ''
            }`}
            onClick={() => onSelectNode('trigger')}
            data-testid="trigger-node"
          >
            <Zap size={13} aria-hidden="true" />
            <span className={styles.triggerTitle}>{t('canvas.triggerTitle')}</span>
            <span className={styles.triggerStatusLabel}>
              {hasActiveTrigger ? t('canvas.triggerManualEnabled') : t('canvas.triggerNoActive')}
            </span>
          </button>

          <div
            className={styles.dagBoard}
            style={{ width: boardBounds.width, height: boardBounds.height }}
          >
            <svg
              className={styles.edgeSvgLayer}
              width={boardBounds.width}
              height={boardBounds.height}
              aria-hidden="true"
            >
              {visibleEdges.map((edge) => {
                const pathD = computeEdgePath(edge, jobsById, stepsById);
                if (!pathD) {
                  return null;
                }
                const isData = edge.kind === 'data';
                const isRestart = edge.kind === 'gate_restart';
                const stroke = isData
                  ? 'var(--info, #06b6d4)'
                  : isRestart
                    ? 'var(--warning, #f59e0b)'
                    : edge.kind === 'needs'
                      ? 'var(--link, #3b82f6)'
                      : 'var(--border-secondary, #52525b)';
                const animatePulse = mode === 'live-run' || mode === 'dry-run';

                return (
                  <g key={edge.id} data-testid={`edge-${edge.id}`} data-edge-kind={edge.kind}>
                    <path
                      id={`path-${edge.id}`}
                      d={pathD}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isData || edge.kind === 'needs' ? 1.75 : 1.25}
                      strokeDasharray={isData || edge.kind === 'artifact' ? '4 4' : undefined}
                    />
                    {animatePulse && (
                      <circle
                        r={3.5}
                        fill={isRestart ? 'var(--warning, #f59e0b)' : 'var(--link, #3b82f6)'}
                      >
                        <animateMotion
                          dur={mode === 'dry-run' ? '0.6s' : '1.8s'}
                          repeatCount={mode === 'dry-run' ? '1' : 'indefinite'}
                          path={pathD}
                        />
                      </circle>
                    )}
                  </g>
                );
              })}
            </svg>

            {projection.jobs.map((job) => {
              const jobSelected = selectedNodeId === job.id;
              const jobDimmed = connectedToHovered !== null && !connectedToHovered.has(job.id);
              const jobSteps = projection.steps.filter((s) => s.jobKey === job.jobKey);
              const jobDiff = aiDiffByNodeId[job.id];

              return (
                <section
                  key={job.id}
                  aria-label={t('canvas.jobAriaLabel', { job: job.jobKey })}
                  data-testid={`job-node-${job.id}`}
                  data-node-id={job.id}
                  data-level={job.level}
                  className={`${styles.jobGroup} ${jobSelected ? styles.jobGroupSelected : ''} ${
                    jobDimmed ? styles.nodeDimmed : ''
                  }`}
                  style={{
                    left: job.x,
                    top: job.y,
                    width: job.width,
                    height: job.height,
                  }}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    className={styles.jobHeader}
                    onClick={() => onSelectNode(job.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectNode(job.id);
                      }
                    }}
                    onMouseEnter={() => setHoveredNodeId(job.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                  >
                    <span className={styles.jobTitle}>{job.jobKey}</span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {jobDiff && (
                        <span
                          className={
                            jobDiff === 'added'
                              ? styles.diffBadgeAdd
                              : jobDiff === 'removed'
                                ? styles.diffBadgeRem
                                : styles.diffBadgeMod
                          }
                        >
                          {jobDiff === 'added' ? '+' : jobDiff === 'removed' ? '−' : '~'}
                        </span>
                      )}
                      {job.outputs.length > 0 && (
                        <span className={styles.trustBadge}>
                          {formatPlural(t, locale, 'canvas.jobOutputs', job.outputs.length)}
                        </span>
                      )}
                      {layers.trustBoundaries && (
                        <span className={styles.trustBadge}>
                          <Shield size={10} aria-hidden="true" />
                          {job.runsOn}
                        </span>
                      )}
                    </div>
                  </div>

                  {jobSteps.map((step) => {
                    const stepSelected = selectedNodeId === step.id;
                    const stepIssues = issuesByNode.get(step.id) ?? [];
                    const hasStepError = stepIssues.some((i) => i.severity === 'error');
                    const stepDimmed =
                      connectedToHovered !== null && !connectedToHovered.has(step.id);

                    const liveStatus = liveRunOverlay?.nodeStatuses[step.id];
                    const presentation = liveStatus
                      ? getWorkflowStatusPresentation(liveStatus.status, liveStatus.metadata)
                      : null;
                    const dryRunStep = mode === 'dry-run' ? dryRunByNode.get(step.id) : undefined;
                    const stepDiff = aiDiffByNodeId[step.id];

                    const isBeaming =
                      presentation !== null &&
                      (presentation.status === 'running' ||
                        presentation.status === 'waiting_approval' ||
                        presentation.status === 'waiting_event');

                    const beamColor = presentation?.color ?? 'var(--link)';
                    const beamDuration = presentation?.status === 'running' ? '4s' : '6s';
                    const isSkipped =
                      presentation?.status === 'skipped' ||
                      presentation?.status === 'cancelled' ||
                      dryRunStep?.status === 'skipped';

                    return (
                      <React.Fragment key={step.id}>
                        <button
                          type="button"
                          data-testid={`step-node-${step.id}`}
                          data-node-id={step.id}
                          data-status={presentation?.status ?? dryRunStep?.status ?? 'idle'}
                          data-status-css-var={presentation?.cssVar ?? ''}
                          data-critical-path={liveStatus?.criticalPath ? 'true' : undefined}
                          className={`${styles.stepCard} ${
                            stepSelected ? styles.stepCardSelected : ''
                          } ${hasStepError ? styles.stepCardInvalid : ''} ${
                            isSkipped ? styles.stepCardSkipped : ''
                          } ${isBeaming ? styles.borderBeamActive : ''} ${
                            stepDimmed ? styles.nodeDimmed : ''
                          }`}
                          style={
                            {
                              left: step.relativeX,
                              top: step.relativeY,
                              width: step.width,
                              height: step.height,
                              '--beam-color': beamColor,
                              '--beam-duration': beamDuration,
                            } as React.CSSProperties
                          }
                          onClick={() => onSelectNode(step.id)}
                          onMouseEnter={() => setHoveredNodeId(step.id)}
                          onMouseLeave={() => setHoveredNodeId(null)}
                        >
                          <span
                            className={styles.nodeAccentBar}
                            style={{
                              background: hasStepError
                                ? 'var(--error, #ef4444)'
                                : layers.heatmap && liveStatus?.criticalPath
                                  ? 'var(--warning, #f59e0b)'
                                  : presentation
                                    ? presentation.color
                                    : undefined,
                            }}
                          />
                          <div className={styles.stepTopRow}>
                            <span className={styles.stepKindLabel}>
                              {resolveStepKindLabel(step.uses)}
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              {stepDiff && (
                                <span
                                  className={
                                    stepDiff === 'added'
                                      ? styles.diffBadgeAdd
                                      : stepDiff === 'removed'
                                        ? styles.diffBadgeRem
                                        : styles.diffBadgeMod
                                  }
                                  data-testid={`ai-canvas-badge-${step.id}`}
                                >
                                  {stepDiff === 'added'
                                    ? `+ ${t('ai.badge.added')}`
                                    : stepDiff === 'removed'
                                      ? `− ${t('ai.badge.removed')}`
                                      : `~ ${t('ai.badge.modified')}`}
                                </span>
                              )}
                              {layers.heatmap && liveStatus?.criticalPath && (
                                <span
                                  className={styles.criticalPathBadge}
                                  data-testid={`critical-path-${step.id}`}
                                >
                                  {t('heatmap.criticalPath')}
                                </span>
                              )}
                              {presentation && (
                                <span
                                  className={styles.statusPill}
                                  style={{ color: presentation.color }}
                                  data-testid={`step-status-${step.id}`}
                                >
                                  {t(presentation.labelKey, undefined, presentation.fallbackLabel)}
                                  {liveStatus?.durationMs !== undefined
                                    ? ` · ${liveStatus.durationMs}ms`
                                    : ''}
                                </span>
                              )}
                              {!presentation && dryRunStep && (
                                <span className={styles.statusPill}>
                                  {dryRunStep.status.toUpperCase()}
                                </span>
                              )}
                              {!presentation && hasStepError && (
                                <span
                                  className={styles.statusPill}
                                  style={{ color: 'var(--error, #ef4444)' }}
                                >
                                  {stepIssues.length} !
                                </span>
                              )}
                            </div>
                          </div>
                          <div className={styles.stepTitle}>{step.label}</div>
                          <div className={styles.stepSublabel}>
                            {layers.heatmap && liveStatus
                              ? `${formatMs(liveStatus.durationMs)} · ${formatCost(liveStatus.costUsd, naLabel)}`
                              : step.uses ?? step.stepKey}
                          </div>
                        </button>

                        {mode === 'edit' && (
                          <button
                            type="button"
                            className={styles.insertEdgeHitArea}
                            style={{
                              left: step.relativeX + step.width / 2,
                              top: step.relativeY + step.height + ROW_GAP / 2,
                            }}
                            disabled={isReadOnly}
                            aria-label={t('canvas.insertStepAria', {
                              job: job.jobKey,
                              index: step.index + 1,
                            })}
                            data-testid={`insert-after-${step.id}`}
                            onClick={() => onRequestInsertStep(job.jobKey, step.index + 1)}
                          >
                            <span className={styles.insertEdgeVisualDot}>
                              <Plus size={12} aria-hidden="true" />
                            </span>
                          </button>
                        )}
                      </React.Fragment>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
