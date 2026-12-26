/**
 * Custom reactflow node for a single step in the Graph view.
 * Reuses the status-color language from PipelineView.tsx so the two views
 * never disagree about what a given status looks like.
 */

import { useLocale } from '@kb-labs/studio-hooks';
import { UITooltip } from '@kb-labs/studio-ui-kit';
import { Handle, Position, type NodeProps } from 'reactflow'
import type { WorkflowGraphNodeData } from '../../hooks/use-workflow-graph'
import { formatWorkflowDuration } from '../shared/format-duration'

// Kept identical to PipelineView.tsx's S_COLOR — do not diverge.
const S_COLOR: Record<string, string> = {
  queued:           'var(--text-tertiary)',
  running:          'var(--warning)',
  success:          'var(--success)',
  failed:           'var(--error)',
  cancelled:        'var(--text-tertiary)',
  skipped:          'var(--text-tertiary)',
  waiting_approval: 'var(--info)',
}

const S_LABEL_KEY: Record<string, string> = {
  queued:           'workflow.status.queued',
  running:          'workflow.status.running',
  success:          'workflow.status.done',
  failed:           'workflow.status.failed',
  cancelled:        'workflow.status.cancelled',
  skipped:          'workflow.status.skipped',
  waiting_approval: 'workflow.status.review',
}

const S_LABEL: Record<string, string> = {
  queued:           'Queued',
  running:          'Running',
  success:          'Done',
  failed:           'Failed',
  cancelled:        'Cancelled',
  skipped:          'Skipped',
  waiting_approval: 'Review',
}

function formatDuration(ms?: number, locale?: string): string | null {
  return ms ? formatWorkflowDuration(ms, locale, { decimals: true }) : null
}

const NODE_WIDTH = 224

export function StepNode({ data }: NodeProps<WorkflowGraphNodeData>) {
  const { locale, t } = useLocale()
  const { stepRun, nodeType, iterations, maxIterations, branchCount } = data
  const status = stepRun.status
  const color = S_COLOR[status] ?? 'var(--text-tertiary)'
  const isActive = status === 'running' || status === 'waiting_approval'
  const isSkipped = status === 'skipped' || status === 'cancelled'
  const isGate = nodeType === 'gate'
  const isApproval = nodeType === 'approval'
  const hasBranches = isGate && (branchCount ?? 0) > 0
  const statusLabel = S_LABEL_KEY[status] ? t(S_LABEL_KEY[status], undefined, S_LABEL[status] ?? status) : status

  const tooltipTitle = hasBranches
    ? t(
        'workflow.graph.alternateRoutes',
        { count: branchCount ?? 0 },
        `${branchCount} alternate route${branchCount === 1 ? '' : 's'} — hover to see them`,
      )
    : (isSkipped && stepRun.skipReason ? stepRun.skipReason : undefined)

  return (
    <UITooltip title={tooltipTitle}>
      <div
        style={{
          cursor: hasBranches ? 'default' : undefined,
        width: NODE_WIDTH,
        padding: '8px 10px',
        borderRadius: 6,
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-primary)',
        borderStyle: isSkipped ? 'dashed' : 'solid',
        opacity: isSkipped ? 0.6 : 1,
        boxShadow: isActive ? '0 0 0 1px var(--border-secondary)' : 'none',
      }}
    >
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />

      {/* Dedicated side handles for restartFrom/skipTo arcs, kept separate
          from the top/bottom spine handles above. An arc that enters through
          the top handle has to hook around the card's corner to get there,
          clipping through it on the way — anchoring both ends of every arc
          to the right edge instead means the whole curve lives to the right
          of the card column and can never cross over a card, by construction. */}
      <Handle type="source" id="arc-source" position={Position.Right} style={{ opacity: 0, top: '50%' }} />
      <Handle type="target" id="arc-target" position={Position.Right} style={{ opacity: 0, top: '50%' }} />

      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 4 }}>
        <span style={{
          display: 'inline-block', width: 7, height: 7, borderRadius: '50%',
          background: status === 'success' || status === 'failed' || status === 'waiting_approval' ? color : 'transparent',
          border: `2px solid ${color}`,
          flexShrink: 0,
        }} />
        {isGate && <span style={{ fontSize: 11, flexShrink: 0 }}>◆</span>}
        {isApproval && <span style={{ color: 'var(--info)', flexShrink: 0, fontSize: 12 }}>⏸</span>}
        <span style={{
          fontSize: 13,
          fontWeight: 500,
          color: 'var(--text-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {stepRun.name}
        </span>
        {hasBranches && (
          <span style={{
            fontSize: 10, fontWeight: 600, color: 'var(--text-tertiary)',
            background: 'var(--bg-tertiary)', borderRadius: 8,
            padding: '1px 6px', flexShrink: 0,
          }}>
            ⑂ {branchCount}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: 12, color, textTransform: 'capitalize' }}>
          {statusLabel}
        </span>
        {formatDuration(stepRun.durationMs, locale) && (
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            {formatDuration(stepRun.durationMs, locale)}
          </span>
        )}
      </div>

      {isGate && maxIterations !== undefined && (
        <div style={{
          marginTop: 4, fontSize: 11, fontWeight: 600, color: 'var(--warning)',
        }}>
          ↩ {iterations ?? 0}/{maxIterations}
        </div>
      )}

      {isSkipped && stepRun.skipReason && (
        <div style={{
          marginTop: 4, fontSize: 11, color: 'var(--text-tertiary)', fontStyle: 'italic',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {stepRun.skipReason}
        </div>
      )}
      </div>
    </UITooltip>
  )
}
