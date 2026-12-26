import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UIInspectorPanel,
  UISelect,
  UITag,
  useMediaQuery,
  type UIActionBarGroup,
} from '@kb-labs/sdk/studio';
import {
  Position,
  UIGraphCanvas,
  UIGraphHandle,
  type Connection,
  type NodeProps,
  type UIGraphDirection,
  type UIGraphEdgeInput,
  type UIGraphNodeInput,
} from '@kb-labs/sdk/studio-canvas';
import {
  getWorkflowStatusPresentation,
  type GraphValidationIssue,
  type SourceSyntaxError,
  type UnsupportedYamlConstruct,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  Code2,
  FileDiff,
  GitCompare,
  GitFork,
  Layers,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Terminal,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import { formatShortRunId, translateWorkflowStatus } from './shared/workflow-presentation';
import type { DryRunResponse, WorkflowRunSummary } from '../api/authoring-client';
import {
  ROW_GAP,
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
  mobileOutlineOpen?: boolean;
  splitYamlOpen?: boolean;
  inspectorOpen?: boolean;
  externalTriggerCount: number;
  dryRunResult: DryRunResponse | null;
  dryRunError?: string | null;
  sourceLoadError?: string | null;
  liveRunOverlay: LiveRunOverlay | null;
  runsList?: readonly WorkflowRunSummary[];
  runsLoading?: boolean;
  runsError?: string | null;
  runDetailError?: string | null;
  selectedRunId?: string | null;
  startingRun?: boolean;
  isNewWorkflow?: boolean;
  canvasNotice?: string | null;
  compareWithRunOpen?: boolean;
  aiDiffByNodeId?: Readonly<Record<string, AiDiffBadgeKind>>;
  locale?: StudioLocale;
  t: TranslateFn;
  onSelectNode: (nodeId: string | null) => void;
  onCloseOutline?: () => void;
  onOpenMobileInspector?: () => void;
  onRequestInsertStep: (jobKey: string, insertIndex?: number) => void;
  onAddJob?: (afterJobKey?: string) => void;
  onToggleJobEdge?: (sourceJobKey: string, targetJobKey: string) => void;
  onOpenYamlEditor?: () => void;
  onToggleCompareWithRun?: () => void;
  onOpenRerun?: () => void;
  onSelectRun?: (runId: string) => void;
  onStartLiveRun?: () => void;
  onRefreshRuns?: () => void;
  onRetryRunDetail?: () => void;
  onRetryLoadSource?: () => void;
  onDismissNotice?: () => void;
}

interface OutlineEntry {
  id: string;
  label: string;
  kind: 'trigger' | 'job' | 'step';
  jobKey?: string;
  uses?: string;
  indent: number;
  hasError?: boolean;
}

interface TriggerNodeData extends Record<string, unknown> {
  hasActiveTrigger: boolean;
  externalTriggerCount: number;
}

interface JobGroupNodeData extends Record<string, unknown> {
  job: ClientJobNode;
  steps: readonly ClientStepNode[];
}

interface WorkflowCanvasContextValue {
  mode: StudioMode;
  layers: StudioLayers;
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  isReadOnly: boolean;
  connectingFromJob: string | null;
  issuesByNode: ReadonlyMap<string, GraphValidationIssue[]>;
  dryRunByNode: ReadonlyMap<string, DryRunResponse['steps'][number]>;
  liveRunOverlay: LiveRunOverlay | null;
  aiDiffByNodeId: Readonly<Record<string, AiDiffBadgeKind>>;
  direction: UIGraphDirection;
  locale: StudioLocale;
  naLabel: string;
  t: TranslateFn;
  onSelectNode: (nodeId: string | null) => void;
  onCloseOutline?: () => void;
  onOpenMobileInspector?: () => void;
  onRequestInsertStep: (jobKey: string, insertIndex?: number) => void;
  onStartConnect: (jobKey: string, e: React.MouseEvent) => void;
  onFinishConnect: (targetJobKey: string, e: React.MouseEvent) => void;
}

const WorkflowCanvasCtx = createContext<WorkflowCanvasContextValue | null>(null);

function parseStepNodeId(nodeId: string): { jobKey: string; stepKey: string } | null {
  if (!nodeId.startsWith('step:')) {
    return null;
  }
  const rest = nodeId.slice('step:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) {
    return null;
  }
  return {
    jobKey: rest.slice(0, sep),
    stepKey: rest.slice(sep + 1),
  };
}

export interface BuildWorkflowGraphEdgesParams {
  projection: ClientGraphProjection;
  mode: StudioMode;
  layers: StudioLayers;
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  isReadOnly: boolean;
  animatePulse: boolean;
  disconnectLabel: string;
  onToggleJobEdge?: (sourceJobKey: string, targetJobKey: string) => void;
}

export function buildWorkflowGraphEdges({
  projection,
  mode,
  layers,
  selectedNodeId,
  hoveredNodeId,
  isReadOnly,
  animatePulse,
  disconnectLabel,
  onToggleJobEdge,
}: BuildWorkflowGraphEdgesParams): UIGraphEdgeInput[] {
  const out: UIGraphEdgeInput[] = [];

  // Connect first-class Trigger node cleanly to every root job.
  for (const job of projection.jobs) {
    if (job.needs.length === 0) {
      out.push({
        id: `edge:trigger->${job.jobKey}`,
        source: 'trigger',
        target: job.id,
        targetHandle: 'job-in',
        variant: 'trigger',
        animated: animatePulse,
      });
    }
  }

  for (const edge of projection.edges) {
    if (edge.kind === 'needs') {
      const srcKey = edge.sourceJobKey;
      const tgtKey = edge.targetJobKey;
      out.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: 'job-out',
        targetHandle: 'job-in',
        variant: 'primary',
        animated: animatePulse,
        removeLabel: disconnectLabel,
        onRemove:
          mode === 'edit' && !isReadOnly && srcKey && tgtKey && onToggleJobEdge
            ? () => onToggleJobEdge(srcKey, tgtKey)
            : undefined,
      });
    } else if (edge.kind === 'artifact' && layers.artifacts) {
      const srcIsJob = edge.source.startsWith('job:');
      const tgtIsJob = edge.target.startsWith('job:');
      out.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        ...(srcIsJob ? { sourceHandle: 'job-out' } : {}),
        ...(tgtIsJob ? { targetHandle: 'job-in' } : {}),
        variant: 'artifact',
        label: edge.label,
        layoutIgnore: true,
      });
    } else if (edge.kind === 'data' && layers.dataFlow) {
      const focusId = selectedNodeId ?? hoveredNodeId;
      if (
        focusId &&
        (edge.source === focusId ||
          edge.target === focusId ||
          (edge.targetJobKey ? `job:${edge.targetJobKey}` === focusId : false))
      ) {
        const srcStep = parseStepNodeId(edge.source);
        const tgtStep = parseStepNodeId(edge.target);
        const srcJobId = srcStep
          ? `job:${srcStep.jobKey}`
          : edge.source.startsWith('job:')
            ? edge.source
            : `job:${edge.sourceJobKey ?? ''}`;
        const tgtJobId = tgtStep
          ? `job:${tgtStep.jobKey}`
          : edge.target.startsWith('job:')
            ? edge.target
            : `job:${edge.targetJobKey ?? ''}`;
        out.push({
          id: edge.id,
          source: srcJobId,
          target: tgtJobId,
          sourceHandle: srcStep ? `step-out:${srcStep.stepKey}` : 'job-out',
          targetHandle: tgtStep ? `step-in:${tgtStep.stepKey}` : 'job-in',
          variant: 'data',
          label: edge.label,
          layoutIgnore: true,
        });
      }
    } else if (edge.kind === 'gate_restart' || edge.kind === 'gate_skip') {
      const srcStep = parseStepNodeId(edge.source);
      const tgtStep = parseStepNodeId(edge.target);
      const srcJobId = srcStep
        ? `job:${srcStep.jobKey}`
        : edge.source.startsWith('job:')
          ? edge.source
          : edge.sourceJobKey
            ? `job:${edge.sourceJobKey}`
            : null;
      const tgtJobId = tgtStep
        ? `job:${tgtStep.jobKey}`
        : edge.target.startsWith('job:')
          ? edge.target
          : edge.targetJobKey
            ? `job:${edge.targetJobKey}`
            : null;
      if (srcJobId && tgtJobId) {
        out.push({
          id: edge.id,
          source: srcJobId,
          target: tgtJobId,
          sourceHandle: srcStep ? `step-out:${srcStep.stepKey}` : 'job-out',
          targetHandle: tgtStep ? `step-in:${tgtStep.stepKey}` : 'job-in',
          variant: edge.kind === 'gate_restart' ? 'loop' : 'skip',
          label: edge.label,
          isBackEdge: edge.kind === 'gate_restart',
          layoutIgnore: srcJobId === tgtJobId,
        });
      }
    }
  }

  return out;
}

const TRIGGER_NODE_WIDTH = 248;
const TRIGGER_NODE_HEIGHT = 64;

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

// ── Custom ReactFlow Node Renderers (module-scope for zero remounts) ────────

const TriggerNodeRenderer: React.FC<NodeProps> = ({ data }) => {
  const ctx = useContext(WorkflowCanvasCtx);
  if (!ctx) {
    return null;
  }
  const nodeData = data as TriggerNodeData;
  const dir = (data.__direction as UIGraphDirection | undefined) ?? ctx.direction;
  const isSelected = ctx.selectedNodeId === 'trigger';

  return (
    <div
      className={`${styles.triggerCardRf} ${isSelected ? styles.triggerCardRfSelected : ''}`}
      style={{ width: TRIGGER_NODE_WIDTH, minHeight: TRIGGER_NODE_HEIGHT }}
    >
      <button
        type="button"
        className={`${styles.triggerCardBtn} nodrag`}
        onClick={(e) => {
          e.stopPropagation();
          ctx.onSelectNode('trigger');
        }}
        title={ctx.t('canvas.triggerConnectHint')}
        data-testid="trigger-node"
      >
        <span className={styles.triggerIconWrap}>
          <Zap size={14} aria-hidden="true" />
        </span>
        <div className={styles.triggerCardText}>
          <span className={styles.triggerTitle}>{ctx.t('canvas.triggerTitle')}</span>
          <span className={styles.triggerStatusLabel}>
            {nodeData.hasActiveTrigger
              ? ctx.t('canvas.triggerManualEnabled')
              : ctx.t('canvas.triggerNoActive')}
          </span>
        </div>
        {nodeData.externalTriggerCount > 0 && (
          <UITag variant="info" className={styles.compactTag}>
            +{nodeData.externalTriggerCount}
          </UITag>
        )}
      </button>
      <UIGraphHandle
        type="source"
        direction={dir}
        disabled={ctx.isReadOnly || ctx.mode !== 'edit'}
        ariaLabel={ctx.t('canvas.triggerTitle')}
      />
    </div>
  );
};

const JobGroupNodeRenderer: React.FC<NodeProps> = ({ data }) => {
  const ctx = useContext(WorkflowCanvasCtx);
  if (!ctx) {
    return null;
  }
  const nodeData = data as JobGroupNodeData;
  const { job, steps: jobSteps } = nodeData;
  const dir = (data.__direction as UIGraphDirection | undefined) ?? ctx.direction;
  const jobSelected = ctx.selectedNodeId === job.id;
  const jobDiff = ctx.aiDiffByNodeId[job.id];
  const isConnectingOther =
    ctx.connectingFromJob !== null && ctx.connectingFromJob !== job.jobKey;

  return (
    <section
      aria-label={ctx.t('canvas.jobAriaLabel', { job: job.jobKey })}
      data-testid={`job-node-${job.id}`}
      data-node-id={job.id}
      data-job-key={job.jobKey}
      data-level={job.level}
      className={`${styles.jobGroupRf} ${jobSelected ? styles.jobGroupSelected : ''} ${
        isConnectingOther ? styles.jobGroupDropReady : ''
      }`}
      style={{
        width: job.width,
        height: job.height,
      }}
    >
      <UIGraphHandle
        type="target"
        id="job-in"
        direction={dir}
        active={isConnectingOther}
        disabled={ctx.isReadOnly || ctx.mode !== 'edit'}
        testId={`job-in-port-${job.jobKey}`}
        ariaLabel={ctx.t('canvas.connectInAria', { job: job.jobKey })}
        title={ctx.t('canvas.connectInAria', { job: job.jobKey })}
        onClick={(e) => {
          e.stopPropagation();
          ctx.onFinishConnect(job.jobKey, e);
        }}
      />

      <UIGraphHandle
        type="source"
        id="job-out"
        direction={dir}
        showPlus
        active={ctx.connectingFromJob === job.jobKey}
        disabled={ctx.isReadOnly || ctx.mode !== 'edit'}
        testId={`job-out-port-${job.jobKey}`}
        ariaLabel={ctx.t('canvas.connectOutAria', { job: job.jobKey })}
        title={ctx.t('canvas.connectPortTooltip')}
        onClick={(e) => {
          e.stopPropagation();
          ctx.onStartConnect(job.jobKey, e);
        }}
      />

      <div
        role="button"
        tabIndex={0}
        className={styles.jobHeader}
        onClick={(e) => {
          e.stopPropagation();
          if (isConnectingOther) {
            ctx.onFinishConnect(job.jobKey, e);
            return;
          }
          ctx.onSelectNode(job.id);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            ctx.onSelectNode(job.id);
          }
        }}
      >
        <span className={styles.jobTitle}>{job.jobKey}</span>
        <div className={styles.jobHeaderBadges}>
          {jobDiff && (
            <UITag
              variant={
                jobDiff === 'added' ? 'success' : jobDiff === 'removed' ? 'error' : 'warning'
              }
              className={styles.compactTag}
            >
              {jobDiff === 'added' ? '+' : jobDiff === 'removed' ? '−' : '~'}
            </UITag>
          )}
          {job.outputs.length > 0 && (
            <UITag variant="neutral" className={styles.compactTag}>
              {formatPlural(ctx.t, ctx.locale, 'canvas.jobOutputs', job.outputs.length)}
            </UITag>
          )}
          {ctx.layers.trustBoundaries && (
            <UITag
              variant="neutral"
              icon={<Shield size={10} aria-hidden="true" />}
              className={styles.compactTag}
              title={
                job.runsOn === 'sandbox' ? ctx.t('env.sandboxHint') : ctx.t('env.localHint')
              }
            >
              {job.runsOn === 'sandbox' ? ctx.t('env.sandboxShort') : ctx.t('env.localShort')}
            </UITag>
          )}
          {ctx.mode === 'edit' && !ctx.isReadOnly && (
            <button
              type="button"
              className={`${styles.jobHeaderAddBtn} nodrag`}
              aria-label={ctx.t('canvas.addStepToJob', { job: job.jobKey })}
              title={ctx.t('canvas.addStepToJob', { job: job.jobKey })}
              data-testid={`job-add-step-${job.jobKey}`}
              onClick={(e) => {
                e.stopPropagation();
                ctx.onRequestInsertStep(job.jobKey, jobSteps.length);
              }}
            >
              <Plus size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {jobSteps.map((step) => {
        const stepSelected = ctx.selectedNodeId === step.id;
        const stepIssues = ctx.issuesByNode.get(step.id) ?? [];
        const hasStepError = stepIssues.some((i) => i.severity === 'error');
        const liveStatus = ctx.liveRunOverlay?.nodeStatuses[step.id];
        const presentation = liveStatus
          ? getWorkflowStatusPresentation(liveStatus.status, liveStatus.metadata)
          : null;
        const dryRunStep = ctx.mode === 'dry-run' ? ctx.dryRunByNode.get(step.id) : undefined;
        const stepDiff = ctx.aiDiffByNodeId[step.id];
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
              className={`${styles.stepCard} nodrag ${stepSelected ? styles.stepCardSelected : ''} ${
                hasStepError ? styles.stepCardInvalid : ''
              } ${isSkipped ? styles.stepCardSkipped : ''} ${
                isBeaming ? styles.borderBeamActive : ''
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
              onClick={(e) => {
                e.stopPropagation();
                ctx.onSelectNode(step.id);
              }}
            >
              <span
                className={styles.nodeAccentBar}
                style={{
                  background: hasStepError
                    ? 'var(--error, #ef4444)'
                    : ctx.layers.heatmap && liveStatus?.criticalPath
                      ? 'var(--warning, #f59e0b)'
                      : presentation
                        ? presentation.color
                        : undefined,
                }}
              />
              <div className={styles.stepTopRow}>
                <span className={styles.stepKindBadge}>
                  {resolveStepKindMeta(step.uses, ctx.t).icon}
                  <span>{resolveStepKindMeta(step.uses, ctx.t).label}</span>
                </span>
                <div className={styles.stepBadgesRow}>
                  {stepDiff && (
                    <UITag
                      variant={
                        stepDiff === 'added'
                          ? 'success'
                          : stepDiff === 'removed'
                            ? 'error'
                            : 'warning'
                      }
                      className={styles.compactTag}
                      data-testid={`ai-canvas-badge-${step.id}`}
                    >
                      {stepDiff === 'added'
                        ? `+ ${ctx.t('ai.badge.added')}`
                        : stepDiff === 'removed'
                          ? `− ${ctx.t('ai.badge.removed')}`
                          : `~ ${ctx.t('ai.badge.modified')}`}
                    </UITag>
                  )}
                  {ctx.layers.heatmap && liveStatus?.criticalPath && (
                    <span
                      className={styles.criticalPathBadge}
                      data-testid={`critical-path-${step.id}`}
                    >
                      {ctx.t('heatmap.criticalPath')}
                    </span>
                  )}
                  {presentation && (
                    <span
                      className={styles.statusPill}
                      style={{ color: presentation.color }}
                      data-testid={`step-status-${step.id}`}
                    >
                      {ctx.t(presentation.labelKey, undefined, presentation.fallbackLabel)}
                      {liveStatus?.durationMs !== undefined ? ` · ${liveStatus.durationMs}ms` : ''}
                    </span>
                  )}
                  {!presentation && dryRunStep && (() => {
                    const meta = resolveDryRunStatusMeta(dryRunStep.status, ctx.t);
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
                {ctx.layers.heatmap && liveStatus
                  ? `${formatMs(liveStatus.durationMs)} · ${formatCost(liveStatus.costUsd, ctx.naLabel)}`
                  : step.uses ?? step.stepKey}
              </div>
            </button>

            <div
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 0,
                top: step.relativeY + step.height / 2,
                width: 0,
                height: 0,
                opacity: 0,
                pointerEvents: 'none',
              }}
            >
              <UIGraphHandle
                type="target"
                id={`step-in:${step.stepKey}`}
                position={Position.Left}
                disabled
              />
            </div>
            <div
              aria-hidden="true"
              style={{
                position: 'absolute',
                right: 0,
                top: step.relativeY + step.height / 2,
                width: 0,
                height: 0,
                opacity: 0,
                pointerEvents: 'none',
              }}
            >
              <UIGraphHandle
                type="source"
                id={`step-out:${step.stepKey}`}
                position={Position.Right}
                disabled
              />
            </div>

            {ctx.mode === 'edit' && step.index < jobSteps.length - 1 && (
              <button
                type="button"
                className={`${styles.insertEdgeHitArea} nodrag`}
                style={{
                  left: step.relativeX + step.width / 2,
                  top: step.relativeY + step.height + ROW_GAP / 2,
                }}
                disabled={ctx.isReadOnly}
                aria-label={ctx.t('canvas.insertStepAria', {
                  job: job.jobKey,
                  index: step.index + 1,
                })}
                data-testid={`insert-after-${step.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onRequestInsertStep(job.jobKey, step.index + 1);
                }}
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
};

const WORKFLOW_NODE_TYPES = {
  triggerNode: TriggerNodeRenderer,
  jobGroup: JobGroupNodeRenderer,
};

// ── Main WorkflowCanvas Component ──────────────────────────────────────────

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
  mobileOutlineOpen = false,
  splitYamlOpen = false,
  inspectorOpen = false,
  externalTriggerCount,
  dryRunResult,
  dryRunError = null,
  sourceLoadError = null,
  liveRunOverlay,
  runsList = [],
  runsLoading = false,
  runsError = null,
  runDetailError = null,
  selectedRunId = null,
  canvasNotice = null,
  compareWithRunOpen = false,
  aiDiffByNodeId = {},
  locale = 'en',
  t,
  onSelectNode,
  onCloseOutline,
  onOpenMobileInspector,
  onRequestInsertStep,
  onAddJob,
  onToggleJobEdge,
  onOpenYamlEditor,
  onToggleCompareWithRun,
  onOpenRerun,
  onSelectRun,
  onRefreshRuns,
  onRetryRunDetail,
  onRetryLoadSource,
  onDismissNotice,
}) => {
  const [direction, setDirection] = useState<UIGraphDirection>('TB');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [connectingFromJob, setConnectingFromJob] = useState<string | null>(null);
  const [collapsedOutlineJobs, setCollapsedOutlineJobs] = useState<Set<string>>(() => new Set());
  const outlineRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const isStale = parseStatus === 'invalid';
  const hasUnsupported = unsupportedConstructs.length > 0;
  const isReadOnly = isStale || hasUnsupported;

  useEffect(() => {
    if (!connectingFromJob) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConnectingFromJob(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [connectingFromJob]);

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
      },
    ];
    for (const job of projection.jobs) {
      entries.push({
        id: job.id,
        label: job.jobKey,
        kind: 'job',
        jobKey: job.jobKey,
        indent: 0,
        hasError: (issuesByNode.get(job.id) ?? []).some((i) => i.severity === 'error'),
      });
      if (!collapsedOutlineJobs.has(job.jobKey)) {
        for (const step of projection.steps.filter((s) => s.jobKey === job.jobKey)) {
          entries.push({
            id: step.id,
            label: step.label,
            kind: 'step',
            jobKey: job.jobKey,
            uses: step.uses,
            indent: 1,
            hasError: (issuesByNode.get(step.id) ?? []).some((i) => i.severity === 'error'),
          });
        }
      }
    }
    return entries;
  }, [projection, collapsedOutlineJobs, issuesByNode, t]);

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

  const hasActiveTrigger = Boolean(projection?.manualEnabled) || externalTriggerCount > 0;
  const naLabel = t('heatmap.costUnavailable');

  const graphNodes = useMemo<UIGraphNodeInput[]>(() => {
    if (!projection) {
      return [];
    }
    const items: UIGraphNodeInput[] = [
      {
        id: 'trigger',
        type: 'triggerNode',
        width: TRIGGER_NODE_WIDTH,
        height: TRIGGER_NODE_HEIGHT,
        layerConstraint: 'FIRST',
        data: {
          hasActiveTrigger,
          externalTriggerCount,
        },
      },
    ];
    for (const job of projection.jobs) {
      const jobSteps = projection.steps.filter((s) => s.jobKey === job.jobKey);
      items.push({
        id: job.id,
        type: 'jobGroup',
        width: job.width,
        height: job.height,
        data: { job, steps: jobSteps },
      });
    }
    return items;
  }, [externalTriggerCount, hasActiveTrigger, projection]);

  const graphEdges = useMemo<UIGraphEdgeInput[]>(() => {
    if (!projection) {
      return [];
    }
    const animatePulse =
      (mode === 'dry-run' && Boolean(dryRunResult)) ||
      (mode === 'live-run' && Boolean(liveRunOverlay));

    return buildWorkflowGraphEdges({
      projection,
      mode,
      layers,
      selectedNodeId,
      hoveredNodeId,
      isReadOnly,
      animatePulse,
      disconnectLabel: t('canvas.disconnectEdge'),
      onToggleJobEdge,
    });
  }, [
    dryRunResult,
    hoveredNodeId,
    isReadOnly,
    layers,
    liveRunOverlay,
    mode,
    onToggleJobEdge,
    projection,
    selectedNodeId,
    t,
  ]);

  const isMobileViewport = useMediaQuery('(max-width: 767.98px)');

  const toolbarExtra = useMemo<UIActionBarGroup[]>(() => {
    const groups: UIActionBarGroup[] = [];
    if (mode === 'edit' && !isReadOnly && onAddJob) {
      groups.push({
        id: 'author',
        items: [
          {
            id: 'add-job',
            label: t('canvas.addJob'),
            icon: <Plus size={12} aria-hidden="true" />,
            variant: 'default',
            pin: true,
            testId: 'canvas-add-job-btn',
            onClick: () => onAddJob(),
          },
        ],
      });
    }
    if (onOpenMobileInspector && isMobileViewport) {
      groups.push({
        id: 'mobile-inspector',
        items: [
          {
            id: 'open-inspector',
            label: t('inspector.title'),
            icon: <SlidersHorizontal size={12} aria-hidden="true" />,
            variant: 'default',
            pin: true,
            testId: 'mobile-inspector-toggle',
            onClick: onOpenMobileInspector,
          },
        ],
      });
    }
    return groups;
  }, [isMobileViewport, isReadOnly, mode, onAddJob, onOpenMobileInspector, t]);

  const contextValue = useMemo<WorkflowCanvasContextValue>(
    () => ({
      mode,
      layers,
      selectedNodeId,
      hoveredNodeId,
      isReadOnly,
      connectingFromJob,
      issuesByNode,
      dryRunByNode,
      liveRunOverlay,
      aiDiffByNodeId,
      direction,
      locale,
      naLabel,
      t,
      onSelectNode,
      onRequestInsertStep,
      onStartConnect: (jobKey) => {
        if (isReadOnly || mode !== 'edit') {
          return;
        }
        setConnectingFromJob((prev) => (prev === jobKey ? null : jobKey));
      },
      onFinishConnect: (targetJobKey) => {
        if (!connectingFromJob) {
          return;
        }
        if (connectingFromJob !== targetJobKey) {
          onToggleJobEdge?.(connectingFromJob, targetJobKey);
        }
        setConnectingFromJob(null);
      },
    }),
    [
      aiDiffByNodeId,
      connectingFromJob,
      direction,
      dryRunByNode,
      hoveredNodeId,
      isReadOnly,
      issuesByNode,
      layers,
      liveRunOverlay,
      locale,
      mode,
      naLabel,
      onRequestInsertStep,
      onSelectNode,
      onToggleJobEdge,
      selectedNodeId,
      t,
    ],
  );

  const handleConnect = (connection: Connection) => {
    if (isReadOnly || mode !== 'edit') {
      return;
    }
    const src = connection.source;
    const tgt = connection.target;
    if (!src || !tgt || src === tgt) {
      return;
    }
    if (src.startsWith('job:') && tgt.startsWith('job:')) {
      onToggleJobEdge?.(src.slice(4), tgt.slice(4));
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
                <UIButton
                  variant="primary"
                  icon={<Code2 size={13} aria-hidden="true" />}
                  onClick={onOpenYamlEditor}
                  data-testid="open-yaml-from-empty-btn"
                >
                  {t('canvas.openYamlEditor')}
                </UIButton>
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className={styles.canvasStage} data-testid="workflow-canvas-empty">
        {sourceLoadError ? (
          <UIAlert
            variant="error"
            showIcon
            title={t('source.loadErrorTitle', undefined, 'Failed to load workflow source')}
            message={
              <div className={styles.stackSm}>
                <span>{sourceLoadError}</span>
                {onRetryLoadSource && (
                  <UIButton
                    size="sm"
                    icon={<RefreshCw size={12} aria-hidden="true" />}
                    onClick={onRetryLoadSource}
                    data-testid="retry-load-source-btn"
                  >
                    {t('source.retry', undefined, 'Retry')}
                  </UIButton>
                )}
              </div>
            }
            testId="source-load-error-banner"
          />
        ) : (
          <p>{t('canvas.emptyState')}</p>
        )}
      </div>
    );
  }

  return (
    <div className={styles.canvasSplitRow}>
      <UIInspectorPanel
        open={outlineOpen}
        mobileOpen={mobileOutlineOpen}
        side="left"
        defaultWidth={248}
        minWidth={200}
        maxWidth={340}
        storageKey="kb-wf-outline-width"
        title={t('canvas.outlineTitle')}
        onClose={onCloseOutline}
        closeLabel={t('save.close')}
        resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
        ariaLabel={t('canvas.outlineTitle')}
        testId="structured-outline"
      >
        <nav aria-label={t('canvas.outlineTitle')}>
        <ul className={styles.outlineListDocked}>
          {outlineEntries.map((entry, idx) => {
            const selected = selectedNodeId === entry.id;
            const isJob = entry.kind === 'job' && entry.jobKey;
            const isJobCollapsed = isJob ? collapsedOutlineJobs.has(entry.jobKey!) : false;
            return (
              <li key={entry.id} className={styles.outlineRow}>
                {isJob && (
                  <button
                    type="button"
                    className={styles.outlineChevronBtn}
                    aria-label={entry.label}
                    aria-expanded={!isJobCollapsed}
                    onClick={(e) => {
                      e.stopPropagation();
                      setCollapsedOutlineJobs((prev) => {
                        const next = new Set(prev);
                        if (next.has(entry.jobKey!)) {
                          next.delete(entry.jobKey!);
                        } else {
                          next.add(entry.jobKey!);
                        }
                        return next;
                      });
                    }}
                  >
                    <ChevronRight
                      size={11}
                      aria-hidden="true"
                      style={{
                        transform: isJobCollapsed ? 'rotate(0deg)' : 'rotate(90deg)',
                        transition: 'transform 140ms ease-out',
                      }}
                    />
                  </button>
                )}
                <button
                  ref={(el) => {
                    outlineRefs.current[idx] = el;
                  }}
                  type="button"
                  aria-current={selected ? 'true' : undefined}
                  className={`${styles.outlineItemBtn} ${
                    selected ? styles.outlineItemBtnSelected : ''
                  } ${entry.kind === 'job' ? styles.outlineItemJob : ''}`}
                  style={{
                    paddingLeft: isJob ? 2 : entry.kind === 'trigger' ? 10 : 28,
                  }}
                  onClick={() => onSelectNode(entry.id)}
                  onKeyDown={(e) => handleOutlineKeyDown(e, idx)}
                  data-testid={`outline-item-${entry.id}`}
                >
                  <span className={styles.outlineItemIcon}>
                    {entry.kind === 'trigger' ? (
                      <Zap size={12} aria-hidden="true" />
                    ) : entry.kind === 'job' ? (
                      <Layers size={12} aria-hidden="true" />
                    ) : (
                      resolveStepKindMeta(entry.uses, t).icon
                    )}
                  </span>
                  <span className={styles.outlineItemLabel}>{entry.label}</span>
                  {entry.hasError && <span className={styles.outlineErrorDot} aria-hidden="true" />}
                </button>
                {isJob && mode === 'edit' && !isReadOnly && (
                  <button
                    type="button"
                    className={styles.outlineAddStepBtn}
                    aria-label={t('canvas.addStepToJob', { job: entry.jobKey! })}
                    title={t('canvas.addStepToJob', { job: entry.jobKey! })}
                    onClick={(e) => {
                      e.stopPropagation();
                      const count = projection.steps.filter((s) => s.jobKey === entry.jobKey).length;
                      onRequestInsertStep(entry.jobKey!, count);
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        </nav>
      </UIInspectorPanel>

      <div className={styles.canvasMainCol}>

        {sourceLoadError && (
          <UIAlert
            variant="error"
            showIcon
            title={t('source.loadErrorTitle', undefined, 'Failed to load workflow source')}
            message={
              <div className={styles.stackSm}>
                <span>{sourceLoadError}</span>
                {onRetryLoadSource && (
                  <UIButton
                    size="sm"
                    icon={<RefreshCw size={12} aria-hidden="true" />}
                    onClick={onRetryLoadSource}
                    data-testid="retry-load-source-btn"
                  >
                    {t('source.retry', undefined, 'Retry')}
                  </UIButton>
                )}
              </div>
            }
            testId="source-load-error-banner"
          />
        )}

        {mode === 'dry-run' && dryRunError && (
          <UIAlert
            variant="error"
            showIcon
            title={t('dryRun.errorTitle', undefined, 'Dry-run failed')}
            message={dryRunError}
            testId="dry-run-error-banner"
          />
        )}

        {mode === 'dry-run' && dryRunResult && (() => {
          const counts = new Map<string, number>();
          for (const step of dryRunResult.steps) {
            const label = resolveDryRunStatusMeta(step.status, t).label;
            counts.set(label, (counts.get(label) ?? 0) + 1);
          }
          const summaryParts = Array.from(counts.entries()).map(
            ([label, count]) => `${label}: ${count}`,
          );
          return (
            <div className={styles.dryRunSummaryBanner} data-testid="dry-run-summary-banner">
              <strong>{t('dryRun.summaryTitle', undefined, 'Dry-run complete')}</strong>
              <span>{summaryParts.join(' · ')}</span>
            </div>
          );
        })()}

        {mode === 'live-run' && (
          <div className={styles.liveRunBanner} data-testid="live-run-banner">
            <div className={styles.liveRunBannerInfo}>
              <Clock size={14} aria-hidden="true" />
              {liveRunOverlay ? (
                <span>
                  {t('liveRun.viewingBanner', {
                    runId: formatShortRunId(liveRunOverlay.runId),
                    rev: (liveRunOverlay.revision ?? liveRunOverlay.sourceHash ?? '—').slice(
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
                <UISelect
                  size="small"
                  value={selectedRunId ?? liveRunOverlay?.runId ?? undefined}
                  onChange={(val) => {
                    if (typeof val === 'string') {
                      onSelectRun(val);
                    }
                  }}
                  options={runsList.map((run) => ({
                    value: run.id,
                    label: `${formatShortRunId(run.id)} · ${translateWorkflowStatus(run.status, t)}${
                      run.createdAt ? ` · ${new Date(run.createdAt).toLocaleTimeString()}` : ''
                    }`,
                  }))}
                  aria-label={t('liveRun.selectRun')}
                  data-testid="live-run-select"
                />
              )}
            </div>
            <div className={styles.liveRunBannerActions}>
              {runsError && (
                <span className={styles.textWarning} role="alert" style={{ fontSize: 11 }}>
                  {runsError}
                </span>
              )}
              {onRefreshRuns && (
                <UIButton
                  size="sm"
                  icon={<RefreshCw size={12} aria-hidden="true" />}
                  onClick={onRefreshRuns}
                  disabled={runsLoading}
                  aria-label={t('liveRun.refresh')}
                  data-testid="live-run-refresh-btn"
                />
              )}
              {liveRunOverlay && onToggleCompareWithRun && (
                <UIButton
                  size="sm"
                  icon={<GitCompare size={12} aria-hidden="true" />}
                  aria-pressed={compareWithRunOpen}
                  onClick={onToggleCompareWithRun}
                  data-testid="live-run-compare-toggle"
                >
                  {t('header.compareWithRun')}
                </UIButton>
              )}
              {liveRunOverlay && onOpenRerun && (
                <UIButton
                  size="sm"
                  icon={<RotateCcw size={12} aria-hidden="true" />}
                  onClick={onOpenRerun}
                  data-testid="open-rerun-btn"
                >
                  {t('rerun.triggerButton')}
                </UIButton>
              )}
            </div>
          </div>
        )}

        {mode === 'live-run' && runDetailError && (
          <UIAlert
            variant="error"
            showIcon
            title={t('liveRun.detailErrorTitle', undefined, 'Failed to load run details')}
            message={
              <div className={styles.stackSm}>
                <span>{runDetailError}</span>
                {onRetryRunDetail && (
                  <UIButton
                    size="sm"
                    icon={<RefreshCw size={12} aria-hidden="true" />}
                    onClick={onRetryRunDetail}
                    data-testid="retry-run-detail-btn"
                  >
                    {t('liveRun.retryDetail', undefined, 'Retry')}
                  </UIButton>
                )}
              </div>
            }
            testId="run-detail-error-banner"
          />
        )}

        {layers.heatmap && (
          <div className={styles.heatmapPanel} data-testid="heatmap-overlay">
            <div className={styles.heatmapTitleRow}>
              <strong className={styles.heatmapTitle}>{t('heatmap.title')}</strong>
              <UITag variant="neutral" className={styles.compactTag} data-testid="heatmap-total-cost">
                {t('heatmap.costLabel')}:{' '}
                {heatmapSummary ? formatCost(heatmapSummary.totalCostUsd, naLabel) : naLabel}
              </UITag>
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
          <UIAlert
            variant="warning"
            showIcon
            title={t('canvas.staleBannerTitle')}
            message={t('canvas.staleBannerBody')}
            testId="stale-graph-banner"
          />
        )}

        {!isStale && hasUnsupported && (
          <UIAlert
            variant="warning"
            showIcon
            title={t('canvas.unsupportedBannerTitle')}
            message={t('canvas.unsupportedBannerBody')}
            testId="unsupported-construct-banner"
          />
        )}

        {canvasNotice && (
          <UIAlert
            variant="warning"
            showIcon
            message={canvasNotice}
            testId="canvas-notice-banner"
            closable={Boolean(onDismissNotice)}
            onClose={onDismissNotice}
          />
        )}

        {connectingFromJob && (
          <div role="status" className={styles.connectBanner} data-testid="connect-mode-banner">
            <span>{t('canvas.connectingHint', { from: connectingFromJob })}</span>
            <UIButton
              size="sm"
              icon={<X size={12} aria-hidden="true" />}
              onClick={() => setConnectingFromJob(null)}
            >
              {t('canvas.cancelConnection')}
            </UIButton>
          </div>
        )}

        <div
          className={`${styles.canvasStageRf} ${isStale ? styles.canvasStale : ''}`}
          role="region"
          aria-label={t('canvas.ariaLabel')}
          data-testid="workflow-canvas"
          data-stale={isStale ? 'true' : 'false'}
          data-readonly={isReadOnly ? 'true' : 'false'}
        >
          <WorkflowCanvasCtx.Provider value={contextValue}>
            <UIGraphCanvas
              nodes={graphNodes}
              edges={graphEdges}
              nodeTypes={WORKFLOW_NODE_TYPES}
              direction={direction}
              onDirectionChange={setDirection}
              selectedNodeId={selectedNodeId}
              hoveredNodeId={hoveredNodeId}
              onNodeHover={setHoveredNodeId}
              onPaneClick={() => {
                setConnectingFromJob(null);
              }}
              onConnect={handleConnect}
              connectable={mode === 'edit' && !isReadOnly}
              draggable={mode === 'edit' && !isReadOnly}
              fitKey={`${projection.workflowId}:${projection.jobs.length}:${outlineOpen ? 1 : 0}:${inspectorOpen ? 1 : 0}:${splitYamlOpen ? 1 : 0}`}
              minFitZoom={0.3}
              toolbarExtra={toolbarExtra}
              labels={{
                zoomOut: t('canvas.zoomOut'),
                zoomIn: t('canvas.zoomIn'),
                resetZoom: t('canvas.resetZoom'),
                fitToView: t('canvas.fitToView'),
                autoLayout: t('canvas.autoLayout'),
                directionTB: t('canvas.directionTB'),
                directionLR: t('canvas.directionLR'),
                minimapToggle: t('canvas.minimapToggle'),
                ariaLabel: t('canvas.ariaLabel'),
              }}
            />
          </WorkflowCanvasCtx.Provider>
        </div>
      </div>
    </div>
  );
};
