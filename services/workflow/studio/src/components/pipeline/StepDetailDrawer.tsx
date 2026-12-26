import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Drawer that shows step details when a node is clicked in PipelineView.
 * Reuses the existing StepPanel logic inline to avoid circular imports.
 */

import { useMemo, useRef, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { useFormatters } from '@kb-labs/sdk/studio';
import { UIDrawer, UIButton, UITabs, UIJsonViewer, UITypographyText } from '@kb-labs/sdk/studio';
import type { UITabItem } from '@kb-labs/sdk/studio';
import type { StepRun } from '@kb-labs/workflow-contracts'
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api'
import { formatWorkflowDate } from '../shared/format-date'
import { formatWorkflowDuration } from '../shared/format-duration'

const Text = UITypographyText

const STATUS_LABEL_KEY: Record<string, string> = {
  queued:           'workflow.status.queued',
  running:          'workflow.status.runningEllipsis',
  success:          'workflow.status.completed',
  failed:           'workflow.status.failed',
  cancelled:        'workflow.status.cancelled',
  skipped:          'workflow.status.skipped',
  waiting_approval: 'workflow.status.waitingApprovalDecision' }

const STATUS_LABEL: Record<string, string> = {
  queued:           'Queued',
  running:          'Running...',
  success:          'Completed',
  failed:           'Failed',
  cancelled:        'Cancelled',
  skipped:          'Skipped',
  waiting_approval: 'Waiting for your decision' }

const STATUS_COLOR: Record<string, string> = {
  queued:           'var(--text-tertiary)',
  running:          'var(--warning)',
  success:          'var(--success)',
  failed:           'var(--error)',
  cancelled:        'var(--text-tertiary)',
  skipped:          'var(--text-tertiary)',
  waiting_approval: 'var(--info)' }

function formatDuration(ms?: number, locale?: string): string | null {
  return ms ? formatWorkflowDuration(ms, locale, { decimals: true }) : null
}

interface LogLine { time: string; text: string; stream?: 'stdout' | 'stderr' }

// Strip ANSI escape codes from text
 
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\].*?\x07/g
function stripAnsi(s: string): string { return s.replace(ANSI_RE, '') }

function extractLogLines(ev: WorkflowLogEvent): LogLine[] {
  const time = ev.timestamp ? new Date(ev.timestamp).toLocaleTimeString('en-US', { hour12: false }) : ''
  const p = ev.payload as Record<string, unknown> | undefined
  if (!p) {return []}

  // Live log.appended events (real-time streaming)
  if (ev.type === 'log.appended') {
    const msg = typeof p.message === 'string' ? stripAnsi(p.message) : ''
    if (!msg) {return []}
    const stream = (p.stream as 'stdout' | 'stderr') ?? 'stdout'
    return [{ time, text: msg, stream }]
  }

  const stdout = (p.outputs as Record<string, unknown> | undefined)?.stdout ?? p.stdout
  if (typeof stdout === 'string' && stdout.trim()) {
    return stripAnsi(stdout).trim().split('\n').map(text => ({ time, text, stream: 'stdout' as const }))
  }
  const stderr = (p.outputs as Record<string, unknown> | undefined)?.stderr ?? p.stderr
  if (typeof stderr === 'string' && stderr.trim()) {
    return stripAnsi(stderr).trim().split('\n').map(text => ({ time, text, stream: 'stderr' as const }))
  }
  if (typeof p.error === 'string') {return [{ time, text: p.error, stream: 'stderr' }]}
  if (typeof p.message === 'string') {return [{ time, text: p.message }]}
  if (typeof p.line === 'string') {return [{ time, text: p.line }]}
  if (typeof p.text === 'string') {return [{ time, text: p.text }]}
  return []
}

const LOG_SKIP_KEYS = new Set(['stdout', 'stderr', 'exitCode', 'ok'])

interface StepDetailDrawerProps {
  step: StepRun | null
  events: WorkflowLogEvent[]
  open: boolean
  onClose: () => void
  onApprove?: () => void
}

export function StepDetailDrawer({ step, events, open, onClose, onApprove }: StepDetailDrawerProps) {
  const { locale, t } = useWorkflowStudioI18n();
  const { formatDate } = useFormatters()
  const sseLines = useMemo(() => events.flatMap(extractLogLines), [events])
  const logRef = useRef<HTMLPreElement>(null)

  // Auto-scroll to bottom when new lines arrive
  useEffect(() => {
    const el = logRef.current
    if (!el) {return}
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    if (isNearBottom) {
      el.scrollTop = el.scrollHeight
    }
  }, [sseLines.length])

  const pollingLines = useMemo<LogLine[]>(() => {
    if (!step?.outputs || sseLines.length > 0) {return []}
    const lines: LogLine[] = []
    const { stdout, stderr } = step.outputs as { stdout?: unknown; stderr?: unknown }
    if (typeof stdout === 'string' && stdout.trim()) {
      stdout.trim().split('\n').forEach(text => lines.push({ time: '', text }))
    }
    if (typeof stderr === 'string' && stderr.trim()) {
      stderr.trim().split('\n').forEach(text => lines.push({ time: '', text }))
    }
    if (lines.length === 0) {
      const keys = Object.keys(step.outputs).filter(k => !LOG_SKIP_KEYS.has(k))
      if (keys.length > 0) {
        const keyList = `{ ${keys.join(', ')} }`
        lines.push({ time: '', text: t('workflow.runDetail.stepPanel.outputShort', { keys: keyList }, `Output: ${keyList}`) })
      }
    }
    return lines
  }, [step?.outputs, sseLines.length, t])

  const lines = sseLines.length > 0 ? sseLines : pollingLines

  const dataOutputs = step?.outputs && Object.keys(step.outputs).length > 0 ? step.outputs : null

  const hasInputs = step?.spec?.with != null && Object.keys(step.spec.with).length > 0
  const hasError = step?.error != null
  const hasData = dataOutputs !== null

  const logContent = (
    <details open style={{ fontFamily: 'monospace', fontSize: 12 }}>
      <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontFamily: 'var(--font-body)', fontSize: 13, marginBottom: 8 }}>
        {lines.length > 0
          ? t(
              'workflow.runDetail.stepPanel.capturedOutputLines',
              { count: lines.length },
              `Captured output (${lines.length} lines)`,
            )
          : t('workflow.runDetail.stepPanel.capturedOutput', undefined, 'Captured output')}
      </summary>
      {lines.length > 0 ? (
        <pre ref={logRef} style={{
          margin: 0,
          padding: '8px 12px',
          background: 'var(--bg-secondary)',
          color: 'var(--text-primary)',
          borderRadius: 4,
          overflow: 'auto',
          maxHeight: 500,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          lineHeight: 1.6 }}>
          {lines.map((l, i) => (
            <span key={i}>
              {l.time && <span style={{ color: 'var(--text-tertiary)', userSelect: 'none', marginRight: 12 }}>{l.time}</span>}
              <span style={l.stream === 'stderr' ? { color: 'var(--error-text)' } : undefined}>{l.text}</span>{'\n'}
            </span>
          ))}
        </pre>
      ) : (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {step?.status === 'running' ? t('workflow.runDetail.stepPanel.waitingForOutput', undefined, 'Waiting for output...') :
           step?.status === 'queued' ? t('workflow.runDetail.stepPanel.notStartedYet', undefined, 'Not started yet') :
           step?.status === 'waiting_approval' ? t('workflow.status.waitingForApproval', undefined, 'Waiting for approval') :
           t('workflow.runDetail.stepPanel.noOutput', undefined, 'No output')}
        </Text>
      )}
    </details>
  )

  const tabItems: UITabItem[] = [
    { key: 'log', label: t('workflow.runDetail.stepPanel.logTab', undefined, 'Log'), children: logContent },
  ]
  if (hasData) {tabItems.push({ key: 'data', label: t('workflow.runDetail.stepPanel.dataTab', undefined, 'Data'), children: <UIJsonViewer data={dataOutputs} /> })}
  if (hasInputs) {tabItems.push({ key: 'inputs', label: t('workflow.runDetail.stepPanel.inputsTab', undefined, 'Inputs'), children: <UIJsonViewer data={step!.spec!.with} /> })}
  if (hasError) {tabItems.push({ key: 'error', label: t('workflow.runDetail.stepPanel.errorTab', undefined, 'Error'), children: <UIJsonViewer data={step!.error} /> })}

  const statusKey = step?.status ?? 'queued'
  const statusColor = STATUS_COLOR[statusKey]
  const statusLabel = STATUS_LABEL_KEY[statusKey]
    ? t(STATUS_LABEL_KEY[statusKey], undefined, STATUS_LABEL[statusKey] ?? statusKey)
    : statusKey
  const duration = formatDuration(step?.durationMs, locale)
  const command = step?.resolvedInputs?.command ?? step?.spec?.with?.command

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      title={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 14, fontWeight: 600 }}>{step?.name ?? ''}</span>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: statusColor, fontWeight: 600 }}>
              {statusLabel}
            </span>
            {duration && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                {duration}
              </span>
            )}
          </div>
          {step && <span style={{ color: 'var(--text-tertiary)', fontSize: 11, fontFamily: 'monospace' }}>{step.id}</span>}
        </div>
      }
      placement="right"
      width={520}
      height="85dvh"
      mobileBottomSheet
      footer={
        step?.status === 'waiting_approval' && onApprove ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <UIButton variant="primary" onClick={onApprove}>
              {t('workflow.actions.reviewAndDecide', undefined, 'Review & Decide')}
            </UIButton>
          </div>
        ) : null
      }
    >
      {step && (
        <>
          {step.activityId && <p><Link to={'/p/activity?record=' + encodeURIComponent(step.activityId)} onClick={onClose}>{t('workflow.actions.openActivity', undefined, 'Open activity')}</Link></p>}
          {(step.startedAt || step.finishedAt || typeof command === 'string') && (
            <dl style={{ display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '4px 12px', margin: '0 0 16px', fontSize: 12 }}>
              {step.startedAt && <><dt style={{ color: 'var(--text-tertiary)' }}>{t('workflow.runDetail.stepPanel.started', undefined, 'Started')}</dt><dd style={{ margin: 0 }}>{formatWorkflowDate(formatDate, step.startedAt)}</dd></>}
              {step.finishedAt && <><dt style={{ color: 'var(--text-tertiary)' }}>{t('workflow.runDetail.stepPanel.finished', undefined, 'Finished')}</dt><dd style={{ margin: 0 }}>{formatWorkflowDate(formatDate, step.finishedAt)}</dd></>}
              {typeof command === 'string' && <><dt style={{ color: 'var(--text-tertiary)' }}>{t('workflow.runDetail.stepPanel.command', undefined, 'Command')}</dt><dd style={{ margin: 0, overflowWrap: 'anywhere', fontFamily: 'monospace' }}>{command}</dd></>}
            </dl>
          )}
          {tabItems.length > 1
            ? <UITabs items={tabItems} size="small" defaultActiveKey="log" />
            : logContent}
        </>
      )}
    </UIDrawer>
  )
}
