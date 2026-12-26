import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getWorkflowStatusPresentation,
  type GraphValidationIssue,
  type SourceSyntaxError,
  type UnsupportedYamlConstruct,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AlertTriangle,
  Clock,
  Code2,
  FileDiff,
  GitCompare,
  GitFork,
  Maximize2,
  Minus,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Shield,
  Terminal,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import type { DryRunResponse, WorkflowRunSummary } from '../api/authoring-client';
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
  runsList?: readonly WorkflowRunSummary[];
  runsLoading?: boolean;
  runsError?: string | null;
  selectedRunId?: string | null;
  startingRun?: boolean;
  isNewWorkflow?: boolean;
  canvasNotice?: string | null;
  compareWithRunOpen?: boolean;
  aiDiffByNodeId?: Readonly<Record<string, AiDiffBadgeKind>>;
  locale?: StudioLocale;
  t: TranslateFn;
  onSelectNode: (nodeId: string | null) => void;
  onRequestInsertStep: (jobKey: string, insertIndex?: number) => void;
  onAddJob?: (afterJobKey?: string) => void;
  onToggleJobEdge?: (sourceJobKey: string, targetJobKey: string) => void;
  onOpenYamlEditor?: () => void;
  onToggleCompareWithRun?: () => void;
  onOpenRerun?: () => void;
  onSelectRun?: (runId: string) => void;
  onStartLiveRun?: () => void;
  onRefreshRuns?: () => void;
  onDismissNotice?: () => void;
}

interface OutlineEntry {
  id: string;
  label: string;
  kind: 'trigger' | 'job' | 'step';
  jobKey?: string;
  indent: number;
  meta?: string;
}

function resolveStepKindMeta(uses: string | undefined, t: TranslateFn): {
  label: string;
  icon: React.ReactNode;
} {
  if (!uses) {
    return { label: t('stepKind.step'), icon: <Terminal size={11} aria-hidden="true" /> };
  }
  if (uses === 'builtin:shell') {
    return { label: t('stepKind.shell'), icon: <Terminal size={11} aria-hidden="true" /> };
  }
  if (uses === 'builtin:approval') {
    return { label: t('stepKind.approval'), icon: <UserCheck size={11} aria-hidden="true" /> };
  }
  if (uses === 'builtin:gate') {
    return { label: t('stepKind.gate'), icon: <GitFork size={11} aria-hidden="true" /> };
  }
  if (uses === 'builtin:wait-event') {
    return { label: t('stepKind.waitEvent'), icon: <Clock size={11} aria-hidden="true" /> };
  }
  if (uses === 'builtin:workspace-patch') {
    return { label: t('stepKind.patch'), icon: <FileDiff size={11} aria-hidden="true" /> };
  }
  if (uses.startsWith('workflow:')) {
    return { label: t('stepKind.workflow'), icon: <GitFork size={11} aria-hidden="true" /> };
  }
  if (uses.startsWith('command:')) {
    return { label: t('stepKind.command'), icon: <Terminal size={11} aria-hidden="true" /> };
  }
  return { label: t('stepKind.plugin'), icon: <Puzzle size={11} aria-hidden="true" /> };
}

function resolveDryRunStatusMeta(status: string, t: TranslateFn): { label: string; hint: string } {
  const key = status.toLowerCase();
  if (key === 'sandbox_required') {
    return { label: t('dryRun.status.sandboxRequired'), hint: t('dryRun.hint.sandboxRequired') };
  }
  if (key === 'synthetic_decision') {
    return { label: t('dryRun.status.syntheticDecision'), hint: t('dryRun.hint.syntheticDecision') };
  }
  if (key === 'skipped') {
    return { label: t('dryRun.status.skipped'), hint: t('dryRun.hint.skipped') };
  }
  if (key === 'pure') {
    return { label: t('dryRun.status.pure'), hint: t('dryRun.hint.pure') };
  }
  if (key === 'simulated') {
    return { label: t('dryRun.status.simulated'), hint: t('dryRun.hint.simulated') };
  }
  return { label: t('dryRun.status.unknown'), hint: t('dryRun.hint.unknown') };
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
  runsList = [],
  runsLoading = false,
  runsError = null,
  selectedRunId = null,
  startingRun = false,
  isNewWorkflow = false,
  canvasNotice = null,
  compareWithRunOpen = false,
  aiDiffByNodeId = {},
  locale = 'en',
  t,
  onSelectNode,
  onRequestInsertStep,
  onAddJob,
  onToggleJobEdge,
  onOpenYamlEditor,
  onToggleCompareWithRun,
  onOpenRerun,
  onSelectRun,
  onStartLiveRun,
  onRefreshRuns,
  onDismissNotice,
}) => {
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const outlineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stageRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<{ x: number; y: number; zoom: number }>({
    x: 24,
    y: 56,
    zoom: 1,
  });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{ clientX: number; clientY: number; x: number; y: number } | null>(
    null,
  );
  const [connectingFromJob, setConnectingFromJob] = useState<string | null>(null);
  const [connectPointer, setConnectPointer] = useState<{ x: number; y: number } | null>(null);
  const dragConnectRef = useRef(false);
  const autoFittedKeyRef = useRef<string | null>(null);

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
            ? t('canvas.badgeManual')
            : t('canvas.badgeInactive'),
      },
    ];
    for (const job of projection.jobs) {
      entries.push({
        id: job.id,
        label: job.jobKey,
        kind: 'job',
        jobKey: job.jobKey,
        indent: 1,
        meta: job.runsOn === 'sandbox' ? t('env.sandboxShort') : t('env.localShort'),
      });
      for (const step of projection.steps.filter((s) => s.jobKey === job.jobKey)) {
        entries.push({
          id: step.id,
          label: step.label,
          kind: 'step',
          jobKey: job.jobKey,
          indent: 2,
          meta: resolveStepKindMeta(step.uses, t).label,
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
      maxRight = Math.max(maxRight, job.x + job.width + 48);
      maxBottom = Math.max(maxBottom, job.y + job.height + 48);
    }
    return { width: maxRight, height: maxBottom };
  }, [projection]);

  const fitToView = useCallback(() => {
    const el = stageRef.current;
    if (!el || !projection || projection.jobs.length === 0) {
      setViewport({ x: 32, y: 64, zoom: 1 });
      return;
    }
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (cw <= 0 || ch <= 0) {
      return;
    }
    const padX = 48;
    const padTop = 72;
    const padBottom = 64;
    const availW = Math.max(120, cw - padX * 2);
    const availH = Math.max(120, ch - padTop - padBottom);
    const rawFit = Math.min(availW / boardBounds.width, availH / boardBounds.height);
    // Keep desktop graph text crisp & readable (min 0.72) rather than shrinking to ants.
    const minZoom = cw >= 600 ? 0.72 : 0.42;
    const nextZoom = Math.min(1, Math.max(minZoom, rawFit));
    const renderedW = boardBounds.width * nextZoom;
    const x = Math.max(24, Math.round((cw - renderedW) / 2));
    setViewport({ x, y: padTop, zoom: Number(nextZoom.toFixed(3)) });
  }, [projection, boardBounds.width, boardBounds.height]);

  useEffect(() => {
    if (!projection) {
      return;
    }
    const fitKey = `${projection.workflowId}:${projection.jobs.length}`;
    if (autoFittedKeyRef.current === fitKey) {
      return;
    }
    autoFittedKeyRef.current = fitKey;
    const raf = window.requestAnimationFrame(() => fitToView());
    return () => window.cancelAnimationFrame(raf);
  }, [projection, fitToView]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return;
    }
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? el.clientWidth;
      if (Math.abs(nextWidth - lastWidth) > 80) {
        lastWidth = nextWidth;
        fitToView();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitToView]);

  useEffect(() => {
    if (!connectingFromJob) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConnectingFromJob(null);
        setConnectPointer(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [connectingFromJob]);

  const toWorldPoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) {
      return { x: 0, y: 0 };
    }
    return {
      x: (clientX - rect.left - viewport.x) / viewport.zoom,
      y: (clientY - rect.top - viewport.y) / viewport.zoom,
    };
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) {
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('button, select, input, [role="button"], [data-canvas-ui="true"]')) {
      return;
    }
    if (connectingFromJob) {
      setConnectingFromJob(null);
      setConnectPointer(null);
      return;
    }
    setIsPanning(true);
    panStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      x: viewport.x,
      y: viewport.y,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (connectingFromJob) {
      setConnectPointer(toWorldPoint(e.clientX, e.clientY));
      return;
    }
    if (!isPanning || !panStartRef.current) {
      return;
    }
    const dx = e.clientX - panStartRef.current.clientX;
    const dy = e.clientY - panStartRef.current.clientY;
    setViewport((prev) => ({
      ...prev,
      x: panStartRef.current!.x + dx,
      y: panStartRef.current!.y + dy,
    }));
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragConnectRef.current && connectingFromJob) {
      dragConnectRef.current = false;
      const targetEl = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const dropJobEl = targetEl?.closest('[data-job-key]') as HTMLElement | null;
      const targetJobKey = dropJobEl?.getAttribute('data-job-key');
      if (targetJobKey && targetJobKey !== connectingFromJob) {
        onToggleJobEdge?.(connectingFromJob, targetJobKey);
        setConnectingFromJob(null);
        setConnectPointer(null);
      }
      return;
    }
    if (isPanning) {
      setIsPanning(false);
      panStartRef.current = null;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    }
  };

  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = stageRef.current?.getBoundingClientRect();
      const delta = e.deltaY < 0 ? 0.08 : -0.08;
      setViewport((prev) => {
        const nextZoom = Math.min(1.75, Math.max(0.35, Number((prev.zoom + delta).toFixed(3))));
        if (!rect || nextZoom === prev.zoom) {
          return { ...prev, zoom: nextZoom };
        }
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const worldX = (px - prev.x) / prev.zoom;
        const worldY = (py - prev.y) / prev.zoom;
        return {
          x: px - worldX * nextZoom,
          y: py - worldY * nextZoom,
          zoom: nextZoom,
        };
      });
      return;
    }
    setViewport((prev) => ({
      ...prev,
      x: prev.x - e.deltaX,
      y: prev.y - e.deltaY,
    }));
  };

  const adjustZoom = (factor: number) => {
    setViewport((prev) => ({
      ...prev,
      zoom: Math.min(1.75, Math.max(0.35, Number((prev.zoom * factor).toFixed(3)))),
    }));
  };

  const handleStartConnect = (jobKey: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (isReadOnly || mode !== 'edit') {
      return;
    }
    if (connectingFromJob === jobKey) {
      setConnectingFromJob(null);
      setConnectPointer(null);
      return;
    }
    setConnectingFromJob(jobKey);
    const job = jobsById.get(`job:${jobKey}`);
    if (job) {
      setConnectPointer({ x: job.x + job.width / 2, y: job.y + job.height + 24 });
    }
  };

  const handleFinishConnect = (targetJobKey: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!connectingFromJob) {
      return;
    }
    if (connectingFromJob !== targetJobKey) {
      onToggleJobEdge?.(connectingFromJob, targetJobKey);
    }
    setConnectingFromJob(null);
    setConnectPointer(null);
  };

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
      <div className={styles.canvasMainCol}>
        {outlineOpen && (
          <aside
            className={styles.outlinePanelFloating}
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
                      <span className={styles.outlineItemLabel}>{entry.label}</span>
                      <span className={styles.outlineItemMeta}>{entry.meta}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>
        )}

        {mode === 'live-run' && (
          <div className={styles.liveRunBanner} data-testid="live-run-banner">
            <div className={styles.liveRunBannerInfo}>
              <Clock size={14} aria-hidden="true" />
              {liveRunOverlay ? (
                <span>
                  {t('liveRun.viewingBanner', {
                    runId: liveRunOverlay.runId.slice(0, 12),
                    rev: (liveRunOverlay.revision ?? liveRunOverlay.sourceHash ?? 'unknown').slice(
                      0,
                      7,
                    ),
                  })}
                </span>
              ) : (
                <span>
                  {runsLoading ? t('liveRun.loadingRuns') : t('liveRun.noRunsGuided')}
                </span>
              )}
              {runsList.length > 0 && onSelectRun && (
                <select
                  className={styles.liveRunSelect}
                  value={selectedRunId ?? liveRunOverlay?.runId ?? ''}
                  onChange={(e) => onSelectRun(e.target.value)}
                  aria-label={t('liveRun.selectRun')}
                  data-testid="live-run-select"
                >
                  {runsList.map((run) => (
                    <option key={run.id} value={run.id}>
                      {run.id.slice(0, 8)} · {run.status}
                      {run.createdAt ? ` · ${new Date(run.createdAt).toLocaleTimeString()}` : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className={styles.liveRunBannerActions}>
              {runsError && (
                <span className={styles.textWarning} role="alert" style={{ fontSize: 11 }}>
                  {runsError}
                </span>
              )}
              {onRefreshRuns && (
                <button
                  type="button"
                  className={styles.toolBtn}
                  onClick={onRefreshRuns}
                  disabled={runsLoading}
                  aria-label={t('liveRun.refresh')}
                  title={t('liveRun.refresh')}
                  data-testid="live-run-refresh-btn"
                >
                  <RefreshCw size={12} aria-hidden="true" />
                </button>
              )}
              {liveRunOverlay && onToggleCompareWithRun && (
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
              {liveRunOverlay && onOpenRerun && (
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

        {canvasNotice && (
          <div role="status" className={styles.staleBanner} data-testid="canvas-notice-banner">
            <AlertTriangle size={14} aria-hidden="true" />
            <span style={{ flex: 1 }}>{canvasNotice}</span>
            {onDismissNotice && (
              <button
                type="button"
                className={styles.toolBtn}
                onClick={onDismissNotice}
                aria-label={t('save.close')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {connectingFromJob && (
          <div role="status" className={styles.connectBanner} data-testid="connect-mode-banner">
            <span>{t('canvas.connectingHint', { from: connectingFromJob })}</span>
            <button
              type="button"
              className={styles.toolBtn}
              onClick={() => {
                setConnectingFromJob(null);
                setConnectPointer(null);
              }}
            >
              {t('canvas.cancelConnection')}
            </button>
          </div>
        )}

        <div
          ref={stageRef}
          className={`${styles.canvasStage} ${isPanning ? styles.canvasStagePanning : ''} ${
            isStale ? styles.canvasStale : ''
          }`}
          role="region"
          aria-label={t('canvas.ariaLabel')}
          data-testid="workflow-canvas"
          data-stale={isStale ? 'true' : 'false'}
          data-readonly={isReadOnly ? 'true' : 'false'}
          data-zoom={viewport.zoom}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
          onWheel={handleStageWheel}
        >
          <div
            className={styles.canvasViewport}
            style={{
              transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
              transformOrigin: '0 0',
            }}
          >
            <button
              type="button"
              className={`${styles.triggerNode} ${styles.triggerNodeFloating} ${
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
                <defs>
                  <marker
                    id="wf-arrow-needs"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--link, #3b82f6)" />
                  </marker>
                  <marker
                    id="wf-arrow-step"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="5"
                    markerHeight="5"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--border-secondary, #52525b)" />
                  </marker>
                </defs>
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
                        markerEnd={
                          edge.kind === 'needs'
                            ? 'url(#wf-arrow-needs)'
                            : edge.kind === 'step'
                              ? 'url(#wf-arrow-step)'
                              : undefined
                        }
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
                {connectingFromJob && connectPointer && (() => {
                  const srcJob = jobsById.get(`job:${connectingFromJob}`);
                  if (!srcJob) return null;
                  const sx = srcJob.x + srcJob.width / 2;
                  const sy = srcJob.y + srcJob.height;
                  const midY = (sy + connectPointer.y) / 2;
                  return (
                    <path
                      d={`M ${sx} ${sy} C ${sx} ${midY}, ${connectPointer.x} ${midY}, ${connectPointer.x} ${connectPointer.y}`}
                      fill="none"
                      stroke="var(--link, #3b82f6)"
                      strokeWidth={2}
                      strokeDasharray="6 4"
                    />
                  );
                })()}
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
                  data-job-key={job.jobKey}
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
                  {mode === 'edit' && !isReadOnly && (
                    <button
                      type="button"
                      className={`${styles.jobPortIn} ${
                        connectingFromJob && connectingFromJob !== job.jobKey
                          ? styles.jobPortReady
                          : ''
                      }`}
                      aria-label={t('canvas.connectInAria', { job: job.jobKey })}
                      title={t('canvas.connectInAria', { job: job.jobKey })}
                      data-testid={`job-in-port-${job.jobKey}`}
                      onClick={(e) => handleFinishConnect(job.jobKey, e)}
                    />
                  )}
                  <div
                    role="button"
                    tabIndex={0}
                    className={styles.jobHeader}
                    onClick={(e) => {
                      if (connectingFromJob && connectingFromJob !== job.jobKey) {
                        handleFinishConnect(job.jobKey, e);
                        return;
                      }
                      onSelectNode(job.id);
                    }}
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
                        <span
                          className={styles.trustBadge}
                          title={job.runsOn === 'sandbox' ? t('env.sandboxHint') : t('env.localHint')}
                        >
                          <Shield size={10} aria-hidden="true" />
                          {job.runsOn === 'sandbox' ? t('env.sandboxShort') : t('env.localShort')}
                        </span>
                      )}
                      {mode === 'edit' && !isReadOnly && (
                        <button
                          type="button"
                          className={styles.jobHeaderAddBtn}
                          aria-label={t('canvas.addStepToJob', { job: job.jobKey })}
                          title={t('canvas.addStepToJob', { job: job.jobKey })}
                          data-testid={`job-add-step-${job.jobKey}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRequestInsertStep(job.jobKey, jobSteps.length);
                          }}
                        >
                          <Plus size={12} aria-hidden="true" />
                        </button>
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
                            <span className={styles.stepKindBadge}>
                              {resolveStepKindMeta(step.uses, t).icon}
                              <span>{resolveStepKindMeta(step.uses, t).label}</span>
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
                              {!presentation && dryRunStep && (() => {
                                const meta = resolveDryRunStatusMeta(dryRunStep.status, t);
                                return (
                                  <span className={styles.statusPill} title={meta.hint}>
                                    {meta.label}
                                  </span>
                                );
                              })()}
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

                        {mode === 'edit' && step.index < jobSteps.length - 1 && (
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
                  {mode === 'edit' && !isReadOnly && (
                    <button
                      type="button"
                      className={`${styles.jobPortOut} ${
                        connectingFromJob === job.jobKey ? styles.jobPortConnecting : ''
                      }`}
                      aria-label={t('canvas.connectOutAria', { job: job.jobKey })}
                      title={t('canvas.connectPortTooltip')}
                      data-testid={`job-out-port-${job.jobKey}`}
                      onPointerDown={(e) => {
                        if (e.button === 0) {
                          dragConnectRef.current = true;
                          setConnectingFromJob(job.jobKey);
                          setConnectPointer(toWorldPoint(e.clientX, e.clientY));
                        }
                      }}
                      onClick={(e) => {
                        if (dragConnectRef.current) {
                          dragConnectRef.current = false;
                          return;
                        }
                        handleStartConnect(job.jobKey, e);
                      }}
                    />
                  )}
                </section>
              );
            })}
            </div>
          </div>

          <div
            className={styles.canvasControlsBar}
            data-canvas-ui="true"
            data-testid="canvas-controls-bar"
          >
            <button
              type="button"
              className={styles.canvasCtrlBtn}
              aria-label={t('canvas.zoomOut')}
              title={t('canvas.zoomOut')}
              onClick={() => adjustZoom(0.85)}
              data-testid="canvas-zoom-out"
            >
              <Minus size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.canvasZoomReadout}
              aria-label={t('canvas.resetZoom')}
              title={t('canvas.resetZoom')}
              onClick={() => setViewport((prev) => ({ ...prev, zoom: 1 }))}
              data-testid="canvas-zoom-reset"
            >
              {Math.round(viewport.zoom * 100)}%
            </button>
            <button
              type="button"
              className={styles.canvasCtrlBtn}
              aria-label={t('canvas.zoomIn')}
              title={t('canvas.zoomIn')}
              onClick={() => adjustZoom(1.18)}
              data-testid="canvas-zoom-in"
            >
              <Plus size={13} aria-hidden="true" />
            </button>
            <span className={styles.canvasCtrlSep} aria-hidden="true" />
            <button
              type="button"
              className={styles.canvasCtrlBtn}
              aria-label={t('canvas.fitToView')}
              title={t('canvas.fitToView')}
              onClick={fitToView}
              data-testid="canvas-fit-btn"
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
            {mode === 'edit' && !isReadOnly && onAddJob && (
              <>
                <span className={styles.canvasCtrlSep} aria-hidden="true" />
                <button
                  type="button"
                  className={styles.canvasCtrlTextBtn}
                  onClick={() => onAddJob()}
                  data-testid="canvas-add-job-btn"
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>{t('canvas.addJob')}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
