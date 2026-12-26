import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflow-run-page
 * Workflow run detail page with live SSE logs, jobs/steps accordion, and approval modal
 */

import React from 'react'
import { StudioApiError, useMutateData, useShellBack, useSSE, useData, useFormatters } from '@kb-labs/sdk/studio';
import { UIPage, UIPageSection, UIDrawer } from '@kb-labs/sdk/studio';
import { useMemo, useState, useEffect, useRef, useCallback } from 'react'
import { useParams, useLocation, Link } from 'react-router-dom'
import {
  UIButton, UIEmptyState, UIProgress, UITypographyText, UISkeletonText, UITitle, UIAlert, UIList, UIListItem, UIAccordion, UITabs, UIJsonViewer, UIKeyValueList } from '@kb-labs/sdk/studio';
import type { UIAccordionItem, UITabItem, UIKeyValueItem } from '@kb-labs/sdk/studio';
import { RUN_STATES, JOB_STATES, STEP_STATES } from '@kb-labs/workflow-constants'
import type { WorkflowRun, JobRun, StepRun } from '@kb-labs/workflow-contracts'
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api'
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes'
import { useProjectScope } from '@kb-labs/sdk/studio';
import { WorkflowStatusBadge } from '../components/shared/WorkflowStatusBadge'
import { formatWorkflowDate } from '../components/shared/format-date'
import { formatWorkflowDuration } from '../components/shared/format-duration'
import { resolveRunTrigger } from '../components/shared/run-trigger'
import {
  TERMINAL_RUN_STATUSES,
  computeRunDurationMs,
  deriveEffectiveJobStatus,
  deriveEffectiveRunStatus,
  deriveEffectiveStepDisplayStatus,
  formatShortRunId,
  presentWorkflowIdentity,
} from '../components/shared/workflow-presentation'
import { ApprovalModal } from '../components/ApprovalModal'
import { PipelineView } from '../components/pipeline/PipelineView'
import { DashboardView } from '../components/dashboard/DashboardView'
import { GraphView } from '../components/graph/GraphView'
import { ViewModeSelector } from '../components/shared/ViewModeSelector'
import { RunArtifacts } from '../components/artifacts/RunArtifacts'
import styles from './workflow-run-detail.module.css'

const Text = UITypographyText
const Title = UITitle

export function RunInputs({
  inputs,
  title = 'Submitted Inputs',
  ariaLabel = 'Submitted inputs' }: {
  inputs?: Record<string, unknown>
  title?: string
  ariaLabel?: string
}) {
  if (!inputs || Object.keys(inputs).length === 0) {return null}
  return (
    <section aria-label={ariaLabel} style={{ margin: '12px 0 20px' }}>
      <Title level={4}>{title}</Title>
      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', margin: 0 }}>
        {Object.entries(inputs).map(([name, value]) => (
          <React.Fragment key={name}>
            <dt style={{ fontWeight: 600 }}>{`${name}:`}</dt>
            <dd style={{ margin: 0 }}>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
          </React.Fragment>
        ))}
      </dl>
    </section>
  )
}

// --- GitHub Actions style execution log ---

const STATUS_ICON: Record<string, string> = {
  'queued': '\u25CB',
  'running': '\u25C9',
  'success': '\u2713',
  'failed': '\u2717',
  'cancelled': '\u2298',
  'skipped': '\u2014',
  'waiting_approval': '\u23F8',
  // Jobs (not just steps) can now carry these too \u2014 parked while a step
  // waits on a human decision or a nested workflow.
  'waiting_child': '\u23F8',
  'waiting_event': '\u23F8',
  'interrupted': '\u2016' }

const STATUS_COLOR: Record<string, string> = {
  'queued': 'var(--text-tertiary)',
  'running': 'var(--warning)',
  'success': 'var(--success)',
  'failed': 'var(--error)',
  'cancelled': 'var(--text-tertiary)',
  'skipped': 'var(--text-tertiary)',
  'waiting_approval': 'var(--warning)',
  'waiting_child': 'var(--warning)',
  'waiting_event': 'var(--info)',
  'interrupted': 'var(--warning)' }

function eventTypeToStatus(type: string): string {
  if (type.endsWith('.started')) {return 'running'}
  if (type.endsWith('.succeeded') || type.endsWith('.finished')) {return 'success'}
  if (type.endsWith('.failed')) {return 'failed'}
  if (type.endsWith('.cancelled')) {return 'cancelled'}
  if (type.endsWith('.skipped')) {return 'skipped'}
  if (type.endsWith('.waitingApproval')) {return 'waiting_approval'}
  if (type.endsWith('.queued')) {return 'queued'}
  return 'running'
}

function formatDurationMs(ms: number, locale?: string): string {
  return formatWorkflowDuration(ms, locale, { decimals: true }) ?? ''
}

function formatTime(ts?: string): string {
  if (!ts) {return ''}
  try {
    return new Date(ts).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch { return '' }
}

interface LogLine {
  time: string
  text: string
  stream?: 'stdout' | 'stderr'
}

// Strip ANSI escape codes from text
 
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\].*?\x07/g
function stripAnsi(s: string): string { return s.replace(ANSI_RE, '') }

function extractLogLines(ev: WorkflowLogEvent): LogLine[] {
  const time = formatTime(ev.timestamp)
  const payload = ev.payload as Record<string, unknown> | undefined
  if (!payload) {return []}

  // Live log.appended events (real-time streaming)
  if (ev.type === 'log.appended') {
    const msg = typeof payload.message === 'string' ? stripAnsi(payload.message) : ''
    if (!msg) {return []}
    const stream = (payload.stream as 'stdout' | 'stderr') ?? 'stdout'
    return [{ time, text: msg, stream }]
  }

  if (payload.outputs && typeof payload.outputs === 'object') {
    const outputs = payload.outputs as Record<string, unknown>
    if (typeof outputs.stdout === 'string' && outputs.stdout.trim()) {
      return stripAnsi(outputs.stdout).trim().split('\n').map(line => ({ time, text: line, stream: 'stdout' as const }))
    }
  }
  if (typeof payload.stdout === 'string' && payload.stdout.trim()) {
    return stripAnsi(payload.stdout).trim().split('\n').map(line => ({ time, text: line, stream: 'stdout' as const }))
  }
  if (typeof payload.error === 'string') {
    return [{ time, text: payload.error, stream: 'stderr' }]
  }
  if (typeof payload.message === 'string') {
    return [{ time, text: payload.message }]
  }
  if (typeof payload.line === 'string') {
    return [{ time, text: payload.line }]
  }
  if (typeof payload.text === 'string') {
    return [{ time, text: payload.text }]
  }
  const keys = Object.keys(payload).filter(k => !['status', 'jobName', 'durationMs', 'attempt'].includes(k))
  if (keys.length === 0) {return []}
  return [{ time, text: JSON.stringify(payload, null, 2) }]
}

interface StepLogGroup {
  stepId: string
  stepName: string
  status: string
  command?: string
  events: WorkflowLogEvent[]
  outputs?: Record<string, unknown>
  error?: Record<string, unknown> | null
  spec?: { name: string; uses?: string; with?: Record<string, unknown> }
  startedAt?: string
  finishedAt?: string
  durationMs?: number
}

interface JobLogGroup {
  jobId: string
  jobName: string
  status: string
  steps: StepLogGroup[]
  events: WorkflowLogEvent[]
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  error?: Record<string, unknown> | null
}

function buildLogGroups(events: WorkflowLogEvent[], run: WorkflowRun): JobLogGroup[] {
  const jobMap = new Map<string, JobLogGroup>()

  for (const job of run.jobs) {
    const stepGroups: StepLogGroup[] = job.steps.map(s => ({
      stepId: s.id,
      stepName: s.name,
      status: deriveEffectiveStepDisplayStatus(s, run.status),
      command: (s as StepRun & { command?: string }).command,
      events: [],
      outputs: s.outputs ?? undefined,
      error: s.error,
      spec: s.spec,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      durationMs: s.durationMs }))
    jobMap.set(job.id, {
      jobId: job.id,
      jobName: job.jobName,
      status: deriveEffectiveJobStatus(job, run.status),
      steps: stepGroups,
      events: [],
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs,
      error: job.error })
  }

  for (const ev of events) {
    if (!ev.jobId) {continue}
    let group = jobMap.get(ev.jobId)
    if (!group) {
      group = {
        jobId: ev.jobId,
        jobName: ev.jobId,
        status: eventTypeToStatus(ev.type),
        steps: [],
        events: [] }
      jobMap.set(ev.jobId, group)
    }

    if (ev.type.startsWith('job.')) {
      group.status = eventTypeToStatus(ev.type)
      if (ev.payload?.jobName) {group.jobName = String(ev.payload.jobName)}
      if (ev.payload?.durationMs) {group.durationMs = Number(ev.payload.durationMs)}
    }

    if (ev.stepId) {
      let step = group.steps.find(s => s.stepId === ev.stepId)
      if (!step) {
        step = { stepId: ev.stepId, stepName: ev.stepId, status: 'queued', events: [] }
        group.steps.push(step)
      }
      step.events.push(ev)
      if (ev.type.startsWith('step.')) {
        step.status = eventTypeToStatus(ev.type)
      }
    } else {
      group.events.push(ev)
    }
  }

  return Array.from(jobMap.values())
}

const LOG_OUTPUT_KEYS = new Set(['stdout', 'stderr', 'exitCode', 'ok'])

function StepPanel({ step, onApprove }: { step: StepLogGroup; onApprove?: () => void }) {
  const { t } = useWorkflowStudioI18n();
  const sseLines: LogLine[] = step.events.flatMap(extractLogLines)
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

  const pollingLines: LogLine[] = useMemo(() => {
    if (sseLines.length > 0) {return []}
    const lines: LogLine[] = []
    if (step.outputs) {
      const stdout = step.outputs.stdout
      const stderr = step.outputs.stderr
      if (typeof stdout === 'string' && stdout.trim()) {
        for (const line of stdout.trim().split('\n')) {
          lines.push({ time: '', text: line })
        }
      }
      if (typeof stderr === 'string' && stderr.trim()) {
        for (const line of stderr.trim().split('\n')) {
          lines.push({ time: '', text: line })
        }
      }
      // If no stdout/stderr but has structured data — show compact summary
      if (lines.length === 0) {
        const dataKeys = Object.keys(step.outputs).filter(k => !LOG_OUTPUT_KEYS.has(k))
        if (dataKeys.length > 0) {
          const keys = `{ ${dataKeys.join(', ')} }`
          lines.push({ time: '', text: t('workflow.runDetail.stepPanel.outputSummary', { keys }, `Completed with output: ${keys}`) })
        }
      }
    }
    if (step.error) {
      const msg = (step.error as Record<string, unknown>).message
      if (typeof msg === 'string') {
        lines.push({ time: '', text: msg })
      }
    }
    return lines
  }, [step.outputs, step.error, sseLines.length, t])

  const lines = sseLines.length > 0 ? sseLines : pollingLines
  const isWaiting = step.status === 'waiting_approval'

  const dataOutputs = useMemo(() => {
    if (!step.outputs) {return null}
    const filtered: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(step.outputs)) {
      if (!LOG_OUTPUT_KEYS.has(k)) {filtered[k] = v}
    }
    return Object.keys(filtered).length > 0 ? filtered : null
  }, [step.outputs])

  const hasData = dataOutputs !== null
  const hasInputs = step.spec?.with != null && Object.keys(step.spec.with).length > 0
  const hasError = step.error != null
  const hasTabs = hasData || hasInputs || hasError

  const logContent = (
    <div style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 13 }}>
      {step.command && (
        <div style={{ padding: '4px 12px', color: 'var(--text-secondary)', fontSize: 12 }}>
          $ {step.command}
        </div>
      )}
      {lines.length > 0 ? (
        <pre ref={logRef} style={{
          margin: 0,
          padding: '10px 14px',
          background: 'var(--bg-tertiary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline, var(--border-primary))',
          borderRadius: 'var(--radius-md, 8px)',
          overflow: 'auto',
          maxHeight: 400,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          lineHeight: 1.6 }}>
          {lines.map((l, i) => (
            <span key={i}>
              {l.time && <span style={{ color: 'var(--text-tertiary)', userSelect: 'none', marginRight: 12 }}>{l.time}</span>}
              <span style={l.stream === 'stderr' ? { color: 'var(--error)' } : undefined}>{l.text}</span>
              {'\n'}
            </span>
          ))}
        </pre>
      ) : (
        <Text type="secondary" style={{ fontSize: 12, padding: '4px 12px', display: 'block' }}>
          {step.status === 'running' ? t('workflow.runDetail.stepPanel.waitingForOutput', undefined, 'Waiting for output...') :
           step.status === 'queued' ? t('workflow.status.queued', undefined, 'Queued') :
           isWaiting ? t('workflow.status.waitingForApproval', undefined, 'Waiting for approval') :
           t('workflow.runDetail.stepPanel.noOutput', undefined, 'No output')}
        </Text>
      )}
      {isWaiting && onApprove && (
        <div style={{ padding: '8px 12px' }}>
          <UIButton size="small" variant="primary" onClick={onApprove}>
            {t('workflow.actions.reviewAndDecide', undefined, 'Review & Decide')}
          </UIButton>
        </div>
      )}
    </div>
  )

  if (!hasTabs) {return logContent}

  const tabItems: UITabItem[] = [
    { key: 'log', label: t('workflow.runDetail.stepPanel.logTab', undefined, 'Log'), children: logContent },
  ]
  if (hasData) {
    tabItems.push({ key: 'data', label: t('workflow.runDetail.stepPanel.dataTab', undefined, 'Data'), children: <UIJsonViewer data={dataOutputs} /> })
  }
  if (hasInputs) {
    tabItems.push({ key: 'inputs', label: t('workflow.runDetail.stepPanel.inputsTab', undefined, 'Inputs'), children: <UIJsonViewer data={step.spec!.with} /> })
  }
  if (hasError) {
    tabItems.push({ key: 'error', label: t('workflow.runDetail.stepPanel.errorTab', undefined, 'Error'), children: <UIJsonViewer data={step.error} /> })
  }

  return <UITabs items={tabItems} size="small" defaultActiveKey="log" />
}

interface JobStepLogProps {
  events: WorkflowLogEvent[]
  run: WorkflowRun
  onApprove?: (step: StepRun) => void
}

function JobStepLog({ events, run, onApprove }: JobStepLogProps) {
  const { locale, t } = useWorkflowStudioI18n()
  const groups = useMemo(() => buildLogGroups(events, run), [events, run])

  const stepRunMap = useMemo(() => {
    const map = new Map<string, StepRun>()
    for (const job of run.jobs) {
      for (const step of job.steps) {
        map.set(step.id, step)
      }
    }
    return map
  }, [run])

  if (groups.length === 0) {
    return <Text type="secondary">{t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}</Text>
  }

  const activeJobKeys = groups
    .filter(g => g.status === 'running' || g.status === 'failed' || g.status === 'waiting_approval' || g.status === 'waiting_child')
    .map(g => g.jobId)
  const defaultJobKeys = activeJobKeys.length > 0 ? activeJobKeys : groups.map(g => g.jobId)

  const jobItems: UIAccordionItem[] = groups.map(group => {
    const icon = STATUS_ICON[group.status] ?? '?'
    const color = STATUS_COLOR[group.status] ?? 'var(--text-tertiary)'
    const duration = group.durationMs ? formatDurationMs(group.durationMs, locale) : null

    const activeStepKeys = group.steps
      .filter(s => s.status === 'running' || s.status === 'failed' || s.status === 'waiting_approval' || s.status === 'waiting_child')
      .map(s => s.stepId)
    const defaultStepKeys = activeStepKeys.length > 0
      ? activeStepKeys
      : group.steps.filter(s => s.status !== 'queued').map(s => s.stepId)

    const stepItems: UIAccordionItem[] = group.steps.map(step => {
      const sIcon = STATUS_ICON[step.status] ?? '?'
      const sColor = STATUS_COLOR[step.status] ?? 'var(--text-tertiary)'
      const sDuration = step.durationMs ? formatDurationMs(step.durationMs, locale) : null
      return {
        key: step.stepId,
        label: step.stepName,
        extra: (
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            {sDuration && <span style={{ color: 'var(--text-tertiary)' }}>{sDuration}</span>}
            <span style={{ color: sColor, fontWeight: 600, fontSize: 14 }}>{sIcon}</span>
          </span>
        ),
        children: (
          <StepPanel
            step={step}
            onApprove={
              step.status === 'waiting_approval' && onApprove
                ? () => {
                    const sr = stepRunMap.get(step.stepId)
                    if (sr) {onApprove(sr)}
                  }
                : undefined
            }
          />
        ) }
    })

    return {
      key: group.jobId,
      label: group.jobName,
      extra: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
          {duration && <span style={{ color: 'var(--text-tertiary)' }}>{duration}</span>}
          <span style={{ color, fontWeight: 600, fontSize: 14 }}>{icon}</span>
        </span>
      ),
      children: (
        <>
          {group.error && group.status === 'failed' && (
            <UIAlert
              variant="error"
              message={t('workflow.runDetail.jobFailed', undefined, 'Job failed')}
              description={
                typeof group.error.message === 'string'
                  ? group.error.message
                  : JSON.stringify(group.error, null, 2)
              }
              showIcon
              style={{ marginBottom: 8 }}
            />
          )}
          {stepItems.length > 0 ? (
            <UIAccordion
              items={stepItems}
              defaultActiveKey={defaultStepKeys}
              size="small"
              ghost
              style={{ background: 'transparent' }}
            />
          ) : (
            <Text type="secondary" style={{ fontSize: 12 }}>{t('workflow.runDetail.noSteps', undefined, 'No steps.')}</Text>
          )}
        </>
      ) }
  })

  return (
    <UIAccordion
      items={jobItems}
      defaultActiveKey={defaultJobKeys}
      size="small"
      style={{ background: 'var(--bg-secondary)' }}
    />
  )
}

const FINISHED_STEP_STATUSES = new Set(['success', 'failed', 'cancelled', 'skipped'])

function RunElapsed({ run }: { run: WorkflowRun }) {
  const { locale, t } = useWorkflowStudioI18n();
  const [now, setNow] = useState(Date.now)
  const effectiveStatus = deriveEffectiveRunStatus(run)
  const active = !TERMINAL_RUN_STATUSES.has(effectiveStatus)
  useEffect(() => {
    if (!active || !run.startedAt) { return }
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, run.startedAt])
  const ms = computeRunDurationMs(run, now)
  const formatted = ms == null ? '—' : (formatWorkflowDuration(ms, locale, { decimals: true }) ?? '—')
  return <span className={styles.elapsed}>{active ? t('workflow.runDetail.elapsed', undefined, 'Elapsed') : t('workflow.runDetail.duration', undefined, 'Duration')} <strong>{formatted}</strong></span>
}

function RunProgress({ run }: { run: WorkflowRun }) {
  const { t } = useWorkflowStudioI18n();
  if (TERMINAL_RUN_STATUSES.has(run.status)) { return null }
  const steps = run.jobs.flatMap(job => job.steps)
  const completed = steps.filter(step => FINISHED_STEP_STATUSES.has(step.status)).length
  const active = steps.find(step => ['running', 'waiting_approval', 'waiting_child'].includes(step.status))
  const preparing = !TERMINAL_RUN_STATUSES.has(run.status) && !active && completed === 0
  return <section className={styles.progress} aria-label={t('workflow.runDetail.progress.ariaLabel', undefined, 'Run progress')}>
    <div className={styles.progressInfo}>
      <span>
        {preparing
          ? t('workflow.runDetail.preparing', undefined, 'Preparing')
          : active
            ? t('workflow.runDetail.progress.activeStep', { name: active.spec?.summary ?? active.name }, `Active step: ${active.spec?.summary ?? active.name}`)
            : t('workflow.runDetail.progress.betweenSteps', undefined, 'Between steps')}
      </span>
      <span>{t('workflow.runDetail.progress.stepsComplete', { completed, total: steps.length }, `${completed} / ${steps.length} steps complete`)}</span>
    </div>
    {steps.length > 0 && <UIProgress aria-label={t('workflow.runDetail.progress.completedAria', undefined, 'Completed steps')} aria-valuetext={t('workflow.runDetail.progress.completedValueText', { completed, total: steps.length }, `${completed} of ${steps.length} steps complete`)} percent={completed / steps.length * 100} showInfo={false} size="small" />}
  </section>
}

// ─── Skeleton ──────────────────────────────────────────────────────

function SkeletonBlock({ width, height, style }: { width: number | string; height: number; style?: React.CSSProperties }) {
  return <UISkeletonText width={width} height={height} style={style} />
}
function RunDetailSkeleton() {
  return (
    <>
      <div style={{ display: 'flex', gap: 12, padding: '12px 16px', background: 'var(--bg-secondary)', border: '1px solid var(--border-primary)', borderRadius: 8, marginBottom: 24 }}>
        <SkeletonBlock width={60} height={20} /><SkeletonBlock width={120} height={20} /><SkeletonBlock width={80} height={20} /><SkeletonBlock width={140} height={20} style={{ marginLeft: 'auto' }} />
      </div>
      <SkeletonBlock width="100%" height={32} style={{ marginBottom: 16, borderRadius: 8 }} />
      <div style={{ padding: '20px 24px', background: 'var(--bg-secondary)', border: '1px solid var(--border-primary)', borderRadius: 10, marginBottom: 16 }}>
        <SkeletonBlock width={200} height={16} style={{ marginBottom: 12 }} /><SkeletonBlock width="60%" height={12} />
      </div>
      {[1, 2, 3].map(i => (
        <div key={i} style={{ display: 'flex', gap: 8, padding: '8px 12px', border: '1px solid var(--border-primary)', borderRadius: 6, marginBottom: 6 }}>
          <SkeletonBlock width={14} height={14} style={{ borderRadius: '50%', flexShrink: 0 }} /><SkeletonBlock width={`${50 + i * 15}%`} height={14} />
        </div>
      ))}
    </>
  )
}

// ─── SSE state patching ────────────────────────────────────────────

type RunEvent = WorkflowLogEvent & { sequence?: number }
type WorkflowRunDetailPayload = WorkflowRun & { workflowId?: string }

const VALID_RUN_STATES: ReadonlySet<string> = new Set(RUN_STATES)
const VALID_JOB_STATES: ReadonlySet<string> = new Set(JOB_STATES)
const VALID_STEP_STATES: ReadonlySet<string> = new Set(STEP_STATES)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasValidStepShape(value: unknown): value is StepRun {
  if (!isRecord(value)) { return false }
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    typeof value.status === 'string' &&
    VALID_STEP_STATES.has(value.status)
  )
}

function hasValidJobShape(value: unknown): value is JobRun {
  if (!isRecord(value)) { return false }
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.jobName === 'string' &&
    value.jobName.length > 0 &&
    typeof value.status === 'string' &&
    VALID_JOB_STATES.has(value.status) &&
    Array.isArray(value.steps) &&
    value.steps.every(hasValidStepShape)
  )
}

function hasValidRunShape(value: unknown): value is WorkflowRunDetailPayload {
  if (!isRecord(value)) { return false }
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    typeof value.status === 'string' &&
    VALID_RUN_STATES.has(value.status) &&
    Array.isArray(value.jobs) &&
    value.jobs.every(hasValidJobShape)
  )
}

function isRunSnapshot(value: unknown, requestedRunId: string): value is WorkflowRunDetailPayload {
  if (!hasValidRunShape(value)) { return false }
  return (
    value.id === requestedRunId ||
    (requestedRunId.length <= 8 && !requestedRunId.includes('-') && value.id.startsWith(requestedRunId))
  )
}

function extractRunPayload(payload: unknown): unknown {
  if (isRecord(payload) && 'run' in payload && payload.run !== undefined) {
    return payload.run
  }
  return payload
}

function resolveRunWorkflowId(run: WorkflowRunDetailPayload): string {
  if (typeof run.workflowId === 'string' && run.workflowId.trim().length > 0) {
    return run.workflowId
  }
  if (typeof run.metadata?.workflowId === 'string' && run.metadata.workflowId.trim().length > 0) {
    return run.metadata.workflowId
  }
  return run.name
}

function applyStateEvent(run: WorkflowRunDetailPayload, ev: RunEvent): WorkflowRunDetailPayload {
  if (ev.runId !== run.id || (ev.sequence != null && ev.sequence < (run.eventSequence ?? 0))) { return run }
  if (TERMINAL_RUN_STATUSES.has(run.status) && !['run.snapshot', 'run.finished', 'run.failed', 'run.cancelled'].includes(ev.type)) { return run }
  const { type, jobId, stepId, payload } = ev
  if ((type === 'run.snapshot' || type === 'run.finished' || type === 'run.failed' || type === 'run.cancelled') && isRunSnapshot(payload, run.id)) {
    if (TERMINAL_RUN_STATUSES.has(run.status) && !TERMINAL_RUN_STATUSES.has(payload.status)) { return run }
    return {
      ...payload,
      workflowId: payload.workflowId ?? run.workflowId,
      eventSequence: ev.sequence ?? payload.eventSequence,
    }
  }
  const next = { ...run, eventSequence: Math.max(run.eventSequence ?? 0, ev.sequence ?? 0) }
  // Job and step starts can arrive before the run start event.
  const observedStart = (payload?.startedAt as string | undefined) ?? ev.timestamp
  if ((type === 'job.started' || type === 'step.started') && run.status === 'queued') {
    next.status = 'running'
    next.startedAt = run.startedAt ?? observedStart
  }
  if (type === 'run.started') {
    const reported = (payload?.startedAt as string | undefined) ?? ev.timestamp
    const startedAt = run.startedAt && (!reported || Date.parse(run.startedAt) <= Date.parse(reported)) ? run.startedAt : reported ?? run.startedAt
    return { ...next, status: 'running', startedAt }
  }
  if (type === 'run.finished' || type === 'run.failed' || type === 'run.cancelled') {
    const status = type === 'run.failed' ? 'failed' : type === 'run.cancelled' ? 'cancelled' : payload?.status === 'failed' ? 'failed' : payload?.status === 'cancelled' ? 'cancelled' : 'success'
    return { ...next, status, finishedAt: (payload?.finishedAt as string) ?? ev.timestamp ?? run.finishedAt, durationMs: (payload?.durationMs as number) ?? run.durationMs }
  }
  if (!jobId) { return next }
  const jobs = run.jobs.map(job => {
    if (job.id !== jobId) { return job }
    if (type.startsWith('job.')) {
      const status = type === 'job.updated' ? job.status : eventTypeToStatus(type) as JobRun['status']
      return { ...job, status, durationMs: (payload?.durationMs as number) ?? job.durationMs }
    }
    if (!stepId) { return job }
    const steps = job.steps.map(step => {
      if (step.id !== stepId || !type.startsWith('step.')) { return step }
      const status = type === 'step.updated' ? step.status : type === 'step.waitingChild' ? 'waiting_child' : eventTypeToStatus(type) as StepRun['status']
      const outputs = payload?.outputs
      return { ...step, status,
        startedAt: type === 'step.started' ? (payload?.startedAt as string) ?? ev.timestamp ?? step.startedAt : step.startedAt,
        finishedAt: ['step.succeeded', 'step.failed', 'step.cancelled', 'step.skipped'].includes(type) ? (payload?.finishedAt as string) ?? ev.timestamp ?? step.finishedAt : step.finishedAt,
        durationMs: (payload?.durationMs as number) ?? step.durationMs,
        outputs: outputs && typeof outputs === 'object' && !Array.isArray(outputs) ? outputs as Record<string, unknown> : step.outputs,
        error: (payload?.error as StepRun['error'] | undefined) ?? step.error }
    })
    return { ...job, steps }
  })
  return { ...next, jobs }
}

const STATE_EVENT_PREFIXES = ['run.', 'job.', 'step.']

export default function WorkflowRunDetail() {
  const { t } = useWorkflowStudioI18n();
  useShellBack({ to: '/p/workflows/runs', label: t('workflow.actions.backToRuns', undefined, 'Back to Runs') });
  const params = useParams<{ runId: string }>()
  const location = useLocation()
  const workflowName = (location.state as { workflowName?: string } | null)?.workflowName
  const runId = params.runId ?? null
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? ''
  const hasProjects = Boolean(selectedProjectId)
  return <WorkflowRunDetailContent key={`${projectId}:${runId ?? ''}`} projectId={projectId} runId={runId} hasProjects={hasProjects} workflowName={workflowName} />
}

function WorkflowRunDetailContent({ projectId, runId, hasProjects, workflowName }: { projectId: string; runId: string | null; hasProjects: boolean; workflowName?: string }) {
  const { t } = useWorkflowStudioI18n();
  const { formatDate } = useFormatters()
  const { search } = useLocation()
  const requestedStep = new URLSearchParams(search).get('stepId')
  const [localRun, setLocalRun] = useState<WorkflowRunDetailPayload | null>(null)
  const run = localRun
  const isRunActive = run != null && !TERMINAL_RUN_STATUSES.has(run.status)
  const { data: runData, isLoading, error, refetch } = useData<{ run: WorkflowRunDetailPayload } | WorkflowRunDetailPayload>(
    projectWorkflowEndpoint(projectId, runId ? `runs/${encodeURIComponent(runId)}` : 'runs/__none__'),
    { enabled: !!runId && hasProjects, pollingMs: isRunActive ? 30_000 : 0 },
  )
  const rawFetchedRun = useMemo(() => (runData !== undefined ? extractRunPayload(runData) : undefined), [runData])
  const fetchedRun = useMemo(
    () => (runId && isRunSnapshot(rawFetchedRun, runId) ? rawFetchedRun : null),
    [rawFetchedRun, runId],
  )
  useEffect(() => {
    if (!fetchedRun) { return }
    setLocalRun(previous => {
      if (!previous) { return fetchedRun }
      const previousTerminal = TERMINAL_RUN_STATUSES.has(previous.status)
      const fetchedTerminal = TERMINAL_RUN_STATUSES.has(fetchedRun.status)
      if (previousTerminal && !fetchedTerminal) { return previous }
      if ((fetchedRun.eventSequence ?? 0) < (previous.eventSequence ?? 0) && (!fetchedTerminal || previousTerminal)) { return previous }
      return fetchedRun
    })
  }, [fetchedRun])
  const canonicalRunId = run?.id ?? runId
  const hasInvalidPayload = Boolean(hasProjects && !isLoading && !error && !run && runData !== undefined && !fetchedRun)
  const isRunNotFound = error instanceof StudioApiError && error.status === 404
  const cancelMutation = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(canonicalRunId ?? '__none__')}/cancel`))
  const resolveApproval = useMutateData<
    { runId: string; jobId: string; stepId: string; action: string; comment?: string },
    unknown
  >(projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(canonicalRunId ?? '__none__')}/approvals/resolve`))
  const handleSseEvent = useCallback((ev: RunEvent) => {
    if (!canonicalRunId || ev.runId !== canonicalRunId) { return }
    if (STATE_EVENT_PREFIXES.some(prefix => ev.type.startsWith(prefix))) {
      setLocalRun(previous => previous ? applyStateEvent(previous, ev) : previous)
    }
    if (['run.finished', 'run.failed', 'run.cancelled'].includes(ev.type)) { void refetch() }
  }, [canonicalRunId, refetch])

  const { events, error: logError, connectionStatus } = useSSE<RunEvent>(
    isRunActive && canonicalRunId ? projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(canonicalRunId)}/events`) : null,
    { events: ['workflow.event', 'run.snapshot', 'run.created', 'run.started', 'run.updated', 'run.finished', 'run.failed', 'run.cancelled',
        'job.queued', 'job.started', 'job.updated', 'job.succeeded', 'job.failed', 'job.cancelled', 'job.skipped',
        'step.queued', 'step.started', 'step.updated', 'step.succeeded', 'step.failed', 'step.cancelled', 'step.skipped', 'step.waitingApproval', 'step.waitingChild', 'log.appended'],
      terminalEvents: ['run.finished', 'run.failed', 'run.cancelled', 'workflow.done'], params: { follow: 1 }, reconnect: true, onEvent: handleSseEvent },
  )

  const [approvalStep, setApprovalStep] = useState<StepRun | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [viewMode, setViewMode] = useState<'overview' | 'execution' | 'artifacts' | 'logs'>(() => requestedStep ? 'execution' : 'overview')
  const [executionMode, setExecutionMode] = useState<'pipeline' | 'graph'>('pipeline')

  useEffect(() => {
    if (requestedStep) {
      setViewMode('execution')
      setExecutionMode('pipeline')
    }
  }, [requestedStep])

  const EXECUTION_MODES = {
    pipeline: { label: t('workflow.views.pipeline', undefined, 'Pipeline') },
    graph: { label: t('workflow.views.graph', undefined, 'Graph') } } as const

  useEffect(() => {
    if (logError && isRunActive) {void refetch()}
  }, [logError, isRunActive, refetch])

  const isTerminal = run != null && !isRunActive
  const effectiveRunStatus = run ? deriveEffectiveRunStatus(run) : null

  const firstPendingApprovalStep = useMemo(() => {
    if (!run) { return null }
    for (const job of run.jobs) {
      const match = job.steps.find(s => (s.status as string) === 'waiting_approval')
      if (match) { return match }
    }
    return null
  }, [run])
  const hasPendingApprovals = firstPendingApprovalStep !== null

  const handleApprovalResolve = async (action: 'approve' | 'reject', comment?: string) => {
    if (!approvalStep || !canonicalRunId) {return}
    const job = run?.jobs.find(j => j.steps.some(s => s.id === approvalStep.id))
    if (!job) {return}
    await resolveApproval.mutateAsync({
      runId: canonicalRunId,
      jobId: job.id,
      stepId: approvalStep.id,
      action,
      comment })
    setApprovalStep(null)
    void refetch()
  }

  const workflowDefId = run ? resolveRunWorkflowId(run) : null
  const shortRunId = formatShortRunId(canonicalRunId)
  const runIdentity = run ? presentWorkflowIdentity({ name: run.name, id: workflowDefId ?? run.name }) : workflowName ? presentWorkflowIdentity({ name: workflowName, id: workflowName }) : null
  const failedStepMessageExists = Boolean(run?.jobs.some(j => j.steps.some(s => s.status === 'failed' && s.error?.message)))
  const showOverviewSummary = Boolean(run?.result?.summary && !(run.status === 'failed' && failedStepMessageExists))

  const drawerTitle = t('workflow.runDetail.drawerTitle', undefined, 'Run details')

  return (
    <UIPage>
      <header className={styles.header} aria-label={t('workflow.runDetail.headerAria', undefined, 'Run header')}>
        <div className={styles.headerRow}>
          <div className={styles.headerIdentity}>
            <h1>{runIdentity?.title ?? t('workflow.runDetail.defaultTitle', { id: shortRunId }, `Workflow Run ${shortRunId}`)}</h1>
            {run && effectiveRunStatus && <><WorkflowStatusBadge status={effectiveRunStatus} /><RunElapsed run={run} /></>}
          </div>
          {run && <div className={styles.headerActions}>
            {run.status === 'failed' && viewMode !== 'logs' && canonicalRunId && projectId && <Link className={styles.headerActionLink} to={`/observability/logs?projectId=${encodeURIComponent(projectId)}&runId=${encodeURIComponent(canonicalRunId)}&mode=history`}>{t('workflow.actions.inspectRunLogs', undefined, 'Inspect run logs')}</Link>}
            <UIButton onClick={() => setDetailsOpen(true)} aria-haspopup="dialog">{t('workflow.actions.details', undefined, 'Details')}</UIButton>
            {!isTerminal && <UIButton danger loading={cancelMutation.isLoading} onClick={() => canonicalRunId && cancelMutation.mutate()}>{t('workflow.actions.cancelRun', undefined, 'Cancel Run')}</UIButton>}
          </div>}
        </div>
      </header>

      {!hasProjects && <UIPageSection><UIEmptyState description={t('workflow.runs.descriptionEmpty', undefined, 'Register a project to view workflow executions')} /></UIPageSection>}

      {error && !isRunNotFound && (
        <UIAlert
          variant="error"
          message={t('workflow.runDetail.loadError', undefined, 'Failed to load workflow run')}
          description={String(error)}
          showIcon
          action={
            <UIButton size="small" onClick={() => void refetch()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}

      {hasInvalidPayload && (
        <UIAlert
          variant="error"
          message={t('workflow.runDetail.invalidPayload', undefined, 'Received an invalid workflow run response')}
          showIcon
          action={
            <UIButton size="small" onClick={() => void refetch()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}

      {hasPendingApprovals && firstPendingApprovalStep && (
        <UIAlert
          variant="warning"
          message={t('workflow.runDetail.approvalAlertTitle', undefined, 'Waiting for your approval')}
          description={
            <div className={styles.approvalBannerBody}>
              <span>{t('workflow.runDetail.approvalAlertDescription', undefined, 'One or more steps require your decision. Expand the step below to review.')}</span>
              <UIButton variant="primary" size="small" onClick={() => setApprovalStep(firstPendingApprovalStep)}>
                {t('workflow.actions.reviewAndDecide', undefined, 'Review & Decide')}
              </UIButton>
            </div>
          }
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}

      {!run && hasProjects && isLoading && !error && (
        <UIPageSection>
          <div className={styles.preparing}><strong>{t('workflow.runDetail.preparing', undefined, 'Preparing')}</strong><span>{t('workflow.runDetail.loadingDetails', undefined, 'Loading workflow run details…')}</span></div>
          <RunDetailSkeleton />
        </UIPageSection>
      )}
      {hasProjects && !isLoading && !run && !hasInvalidPayload && ((!error && runData === undefined) || isRunNotFound) && <UIPageSection><Text>{t('workflow.runDetail.notFound', undefined, 'Workflow run not found.')}</Text></UIPageSection>}
      {run && (
        <UIPageSection>
          <RunProgress run={run} />
          <UITabs
            activeKey={viewMode}
            onChange={(key) => setViewMode(key as typeof viewMode)}
            items={[
              { key: 'overview', label: t('workflow.views.overview', undefined, 'Overview'), children: <>{showOverviewSummary && <Text type="secondary" style={{ fontSize: 13, display: 'block', marginBottom: 12 }}>{run.result!.summary}</Text>}<DashboardView run={run} events={events} onApprove={setApprovalStep} /></> },
              { key: 'execution', label: t('workflow.views.execution', undefined, 'Execution'), children: <div><ViewModeSelector views={EXECUTION_MODES} current={executionMode} onChange={setExecutionMode} />{executionMode === 'pipeline' ? <PipelineView run={run} events={events} onApprove={setApprovalStep} /> : <GraphView run={run} events={events} onApprove={setApprovalStep} />}</div> },
              { key: 'artifacts', label: t('workflow.views.artifacts', undefined, 'Artifacts'), children: <RunArtifacts run={run} onOpenLogs={() => setViewMode('logs')} /> },
              { key: 'logs', label: t('workflow.views.logs', undefined, 'Logs'), children: <JobStepLog events={events} run={run} onApprove={setApprovalStep} /> },
            ]}
          />
        </UIPageSection>
      )}

      {run?.result?.metrics && Object.keys(run.result.metrics).length > 0 && (
        <UIPageSection><Title level={4}>{t('workflow.runDetail.resultMetrics', undefined, 'Result Metrics')}</Title><UIList bordered size="small" dataSource={Object.entries(run.result.metrics).map(([key, value]) => ({ key, value }))} renderItem={({ key, value }) => <UIListItem><Text strong>{key}</Text><span style={{ marginLeft: 8 }}>{String(value)}</span></UIListItem>} /></UIPageSection>
      )}

      {run && <UIDrawer title={drawerTitle} aria-label={drawerTitle} open={detailsOpen} onClose={() => setDetailsOpen(false)} placement="right" width={440}>
        <div className={styles.detailsBody}>
          <UIKeyValueList
            columns={1}
            layout="horizontal"
            items={(() => {
              const resolvedTrigger = run.trigger ? resolveRunTrigger(run, t) : null;
              const showLineage = Boolean(
                run.metadata?.workflowAncestors?.length
                && !(run.metadata.workflowAncestors.length === 1 && run.metadata.workflowAncestors[0] === run.name),
              );
              const items: UIKeyValueItem[] = [
                {
                  key: 'runId',
                  label: t('workflow.runDetail.details.runId', undefined, 'Run ID'),
                  value: <code title={canonicalRunId ?? undefined}>{canonicalRunId}</code>,
                  copyText: canonicalRunId ?? undefined,
                },
                {
                  key: 'workflow',
                  label: t('workflow.runDetail.details.workflow', undefined, 'Workflow'),
                  value: <Link to={`/p/workflows/definitions/${encodeURIComponent(workflowDefId ?? run.name)}`}>{run.name} · v{run.version}</Link>,
                },
                {
                  key: 'started',
                  label: t('workflow.runDetail.details.started', undefined, 'Started'),
                  value: run.startedAt ? formatWorkflowDate(formatDate, run.startedAt) : null,
                  hidden: !run.startedAt,
                },
                {
                  key: 'finished',
                  label: t('workflow.runDetail.details.finished', undefined, 'Finished'),
                  value: run.finishedAt ? formatWorkflowDate(formatDate, run.finishedAt) : null,
                  hidden: !run.finishedAt,
                },
                {
                  key: 'origin',
                  label: t('workflow.runDetail.details.origin', undefined, 'Origin'),
                  value: resolvedTrigger ? `${resolvedTrigger.originLabel}${resolvedTrigger.actor ? ` · ${resolvedTrigger.actor}` : ''}` : null,
                  hidden: !resolvedTrigger,
                },
                {
                  key: 'parent',
                  label: t('workflow.runDetail.details.parent', undefined, 'Parent'),
                  value: run.trigger?.parentRunId ? (
                    <Link to={`/p/workflows/runs/${encodeURIComponent(run.trigger.parentRunId)}`} onClick={() => setDetailsOpen(false)}>
                      {t('workflow.runDetail.details.parentRun', undefined, 'Parent run')}
                    </Link>
                  ) : null,
                  hidden: !run.trigger?.parentRunId,
                },
                {
                  key: 'lineage',
                  label: t('workflow.runDetail.details.lineage', undefined, 'Lineage'),
                  value: run.metadata?.workflowAncestors?.join(' → ') ?? null,
                  hidden: !showLineage,
                },
                {
                  key: 'connection',
                  label: t('workflow.runDetail.details.connection', undefined, 'Connection'),
                  value: connectionStatus === 'reconnecting'
                    ? t('workflow.connection.reconnecting', undefined, 'Reconnecting')
                    : logError
                      ? t('workflow.connection.unavailable', undefined, 'Unavailable')
                      : t('workflow.connection.connecting', undefined, 'Connecting'),
                  hidden: !(isRunActive && connectionStatus !== 'live'),
                },
              ];
              return items;
            })()}
          />
          <RunInputs
            inputs={run.inputs}
            title={t('workflow.runDetail.submittedInputs', undefined, 'Submitted Inputs')}
            ariaLabel={t('workflow.runDetail.submittedInputsAria', undefined, 'Submitted inputs')}
          />
          <div className={styles.detailsActions}>
            {canonicalRunId && projectId && <Link to={`/observability/logs?projectId=${encodeURIComponent(projectId)}&runId=${encodeURIComponent(canonicalRunId)}&mode=history`} onClick={() => setDetailsOpen(false)}>{t('workflow.actions.inspectRunLogs', undefined, 'Inspect run logs')}</Link>}
            <UIButton onClick={() => void refetch()}>{t('workflow.actions.refresh', undefined, 'Refresh')}</UIButton>
          </div>
        </div>
      </UIDrawer>}

      <ApprovalModal
        open={approvalStep !== null}
        step={approvalStep}
        onClose={() => setApprovalStep(null)}
        onResolve={handleApprovalResolve}
        isLoading={resolveApproval.isLoading}
        error={resolveApproval.error instanceof Error ? resolveApproval.error : null}
      />
    </UIPage>
  )
}
