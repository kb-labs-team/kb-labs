/**
 * Custom UIGraphCanvas node for a single step in the Run Detail Graph view.
 * Derives status colors, icons, labels, and lifecycle flags from the shared
 * workflow status adapter so Graph and other views never diverge.
 */

import { UIIcon } from '@kb-labs/sdk/studio';
import {
  UIGraphHandle,
  type NodeProps,
  type UIGraphDirection,
} from '@kb-labs/sdk/studio-canvas';
import { getWorkflowStatusPresentation } from '@kb-labs/workflow-contracts/authoring';
import { useWorkflowStudioI18n } from '../../i18n/messages';
import {
  RUN_STEP_NODE_WIDTH,
  type WorkflowGraphNodeData,
} from '../../hooks/use-workflow-graph';
import { formatWorkflowDuration } from '../shared/format-duration';
import { translateWorkflowStatus } from '../shared/workflow-presentation';
import styles from './StepNode.module.css';

function formatDuration(ms?: number, locale?: string): string | null {
  return ms ? formatWorkflowDuration(ms, locale, { decimals: true }) : null;
}

export function StepNode({ data, selected }: NodeProps) {
  const { locale, t } = useWorkflowStudioI18n();
  const nodeData = data as WorkflowGraphNodeData;
  const direction = (nodeData.__direction as UIGraphDirection | undefined) ?? 'TB';
  const { stepRun, nodeType, jobName, iterations, maxIterations, branchCount } = nodeData;
  const metadata = stepRun.metadata as Record<string, unknown> | undefined;
  const presentation = getWorkflowStatusPresentation(stepRun.status, metadata);
  const { status, color, cssVar, icon } = presentation;
  const isActive = presentation.isActive || status === 'waiting_approval';
  const isSkipped = status === 'skipped' || status === 'cancelled';
  const isFilled =
    status === 'success' ||
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'dlq' ||
    (presentation.isParked && status !== 'interrupted');
  const isGate = nodeType === 'gate';
  const isApproval = nodeType === 'approval';
  const isWaitingEvent = status === 'waiting_event';
  const isWaitingChild = status === 'waiting_child';
  const hasBranches = isGate && (branchCount ?? 0) > 0;
  const statusLabel = status === 'success'
    ? translateWorkflowStatus(status, t)
    : t(presentation.labelKey, undefined, presentation.fallbackLabel);
  const nodeClass = [
    styles.node,
    hasBranches && styles.nodeHelp,
    isSkipped && styles.nodeSkipped,
    selected ? styles.nodeSelected : isActive ? styles.nodeActive : undefined,
  ].filter(Boolean).join(' ');

  return (
    <div
      data-status={status}
      data-status-css-var={cssVar}
      data-status-icon={icon}
      data-selected={selected ? 'true' : undefined}
      title={
        hasBranches
          ? t(
              'workflow.graph.alternateRoutes',
              { count: branchCount ?? 0 },
              `${branchCount} alternate route${branchCount === 1 ? '' : 's'} — hover to see them`,
            )
          : isSkipped && stepRun.skipReason
            ? stepRun.skipReason
            : undefined
      }
      className={nodeClass}
      style={{ width: RUN_STEP_NODE_WIDTH }}
    >
      <UIGraphHandle type="target" direction={direction} disabled />
      <UIGraphHandle type="source" direction={direction} disabled />

      {jobName && <div className={styles.jobName}>{jobName}</div>}

      <div className={styles.titleRow}>
        <span
          className={styles.statusDot}
          style={{ background: isFilled ? color : 'transparent', borderColor: color }}
        />
        {isGate && <span className={styles.gateGlyph}>◆</span>}
        {isApproval && (
          <UIIcon name="pause" size="xs" color="warning" className={styles.iconWarning} />
        )}
        {!isApproval && isWaitingEvent && (
          <span style={{ color }} className={styles.iconDynamic}>
            <UIIcon name="radio" size="xs" />
          </span>
        )}
        {!isApproval && isWaitingChild && (
          <span style={{ color }} className={styles.iconDynamic}>
            <UIIcon name="git-branch" size="xs" />
          </span>
        )}
        <span className={styles.stepName}>{stepRun.name}</span>
        {hasBranches && <span className={styles.branchBadge}>⑂ {branchCount}</span>}
      </div>

      <div className={styles.metaRow}>
        <span className={styles.statusLabel} style={{ color }}>{statusLabel}</span>
        {formatDuration(stepRun.durationMs, locale) && (
          <span className={styles.duration}>
            {formatDuration(stepRun.durationMs, locale)}
          </span>
        )}
      </div>

      {isGate && maxIterations !== undefined && (
        <div className={styles.iterations}>
          ↩ {iterations ?? 0}/{maxIterations}
        </div>
      )}

      {isSkipped && stepRun.skipReason && (
        <div className={styles.skipReason}>{stepRun.skipReason}</div>
      )}
    </div>
  );
}
