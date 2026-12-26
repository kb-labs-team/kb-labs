/**
 * Custom UIGraphCanvas node for a single step in the Run Detail Graph view.
 * Derives status colors, icons, labels, and lifecycle flags from the shared
 * workflow status adapter so Graph and other views never diverge.
 */

import { GitBranch, Pause, Radio } from 'lucide-react';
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
      style={{
        cursor: hasBranches ? 'help' : 'pointer',
        width: RUN_STEP_NODE_WIDTH,
        padding: '8px 10px',
        borderRadius: 8,
        background: 'var(--bg-secondary)',
        border: `1px ${isSkipped ? 'dashed' : 'solid'} ${
          selected ? 'var(--link, #3b82f6)' : 'var(--border-primary)'
        }`,
        opacity: isSkipped ? 0.6 : 1,
        boxShadow: selected
          ? '0 0 0 1px var(--link, #3b82f6)'
          : isActive
            ? '0 0 0 1px var(--border-secondary)'
            : 'none',
        boxSizing: 'border-box',
      }}
    >
      <UIGraphHandle type="target" direction={direction} disabled />
      <UIGraphHandle type="source" direction={direction} disabled />

      {jobName && (
        <div
          style={{
            fontSize: 10,
            fontWeight: 600,
            letterSpacing: '0.02em',
            color: 'var(--text-tertiary)',
            marginBottom: 4,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {jobName}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 4 }}>
        <span
          style={{
            display: 'inline-block',
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: isFilled ? color : 'transparent',
            border: `2px solid ${color}`,
            flexShrink: 0,
          }}
        />
        {isGate && <span style={{ fontSize: 11, flexShrink: 0 }}>◆</span>}
        {isApproval && (
          <Pause size={12} aria-hidden="true" style={{ color: 'var(--warning)', flexShrink: 0 }} />
        )}
        {!isApproval && isWaitingEvent && (
          <Radio size={12} aria-hidden="true" style={{ color, flexShrink: 0 }} />
        )}
        {!isApproval && isWaitingChild && (
          <GitBranch size={12} aria-hidden="true" style={{ color, flexShrink: 0 }} />
        )}
        <span
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {stepRun.name}
        </span>
        {hasBranches && (
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: 'var(--text-tertiary)',
              background: 'var(--bg-tertiary)',
              borderRadius: 8,
              padding: '1px 6px',
              flexShrink: 0,
            }}
          >
            ⑂ {branchCount}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: 12, color }}>{statusLabel}</span>
        {formatDuration(stepRun.durationMs, locale) && (
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            {formatDuration(stepRun.durationMs, locale)}
          </span>
        )}
      </div>

      {isGate && maxIterations !== undefined && (
        <div
          style={{
            marginTop: 4,
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--warning)',
          }}
        >
          ↩ {iterations ?? 0}/{maxIterations}
        </div>
      )}

      {isSkipped && stepRun.skipReason && (
        <div
          style={{
            marginTop: 4,
            fontSize: 11,
            color: 'var(--text-tertiary)',
            fontStyle: 'italic',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {stepRun.skipReason}
        </div>
      )}
    </div>
  );
}
