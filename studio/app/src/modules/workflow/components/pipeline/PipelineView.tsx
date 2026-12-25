import { useSearchParams } from 'react-router-dom'
/**
 * Pipeline visualization.
 * Steps are rows, not cards — clean and scannable.
 * Gate rework: shows decision reason + feedback inline below gate row.
 * Phases collapse when done, animate open/close.
 */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import type { WorkflowRun, StepRun } from '@kb-labs/workflow-contracts'
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api'
import { usePipelineModel } from '../../hooks/use-pipeline-graph'
import type { PipelineStep, PipelinePhase } from '../../hooks/use-pipeline-graph'
import { StepDetailDrawer } from './StepDetailDrawer'
import { UIButton } from '@kb-labs/studio-ui-kit';
import { useFormatters, useLocale, useElapsedTimer } from '@kb-labs/studio-hooks';
import { JobSelector } from '../shared/JobSelector'
import { formatWorkflowDate } from '../shared/format-date'
import { formatWorkflowDuration } from '../shared/format-duration'
import styles from './pipeline.module.css'
// ─── CSS ──────────────────────────────────────────────────────────────────────

const ANIM_CSS = `
@keyframes kb-spin        { 0% { transform: rotate(0deg) } 100% { transform: rotate(360deg) } }
@keyframes kb-shimmer     { 0% { left: -60% } 100% { left: 120% } }
@keyframes kb-step-done   { 0% { transform: scale(0.6); opacity: 0 } 60% { transform: scale(1.2) } 100% { transform: scale(1); opacity: 1 } }
@keyframes kb-step-fail   { 0%,100% { transform: translateX(0) } 20%,60% { transform: translateX(-3px) } 40%,80% { transform: translateX(3px) } }
@keyframes kb-step-in     { 0% { opacity: 0; transform: translateY(-4px) } 100% { opacity: 1; transform: translateY(0) } }
`
let injected = false
function injectCss() {
  if (injected || typeof document === 'undefined') {return}
  injected = true
  const s = document.createElement('style')
  s.textContent = ANIM_CSS
  document.head.appendChild(s)
}

// ─── Reduced motion ───────────────────────────────────────────────────────────

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])
  return reduced
}

// ─── Status ───────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES = new Set(['success', 'failed', 'cancelled', 'skipped'])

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

function StatusDot({ status }: { status: string }) {
  injectCss()
  const color = S_COLOR[status] ?? 'var(--text-tertiary)'
  if (status === 'running') {
    return <span style={{
      display: 'inline-block', width: 8, height: 8, flexShrink: 0,
      border: `2px solid ${color}`, borderTopColor: 'transparent',
      borderRadius: '50%', animation: 'kb-spin 0.8s linear infinite',
    }} />
  }
  const filled = status === 'success' || status === 'failed' || status === 'waiting_approval'
  return <span style={{
    display: 'inline-block', width: 8, height: 8, flexShrink: 0,
    borderRadius: '50%',
    background: filled ? color : 'transparent',
    border: `2px solid ${color}`,
  }} />
}

function formatDuration(ms?: number, locale?: string) {
  return ms ? formatWorkflowDuration(ms, locale, { decimals: true }) : null
}

// ─── Phase colors ─────────────────────────────────────────────────────────────

const PHASE_COLOR: Record<string, string> = {
  Planning:       'var(--info)',
  Implementation: 'var(--success)',
  Quality:        'var(--warning)',
  Delivery:       'var(--link)',
}

const PHASE_LABEL_KEY: Record<string, string> = {
  Planning:       'workflow.phases.planning',
  Implementation: 'workflow.phases.implementation',
  Quality:        'workflow.phases.quality',
  Delivery:       'workflow.phases.delivery',
}

// ─── Gate decision banner ─────────────────────────────────────────────────────

interface GateOutputs {
  decisionValue?: unknown
  action?: 'continue' | 'fail' | 'restart'
  restartFrom?: string
  iteration?: number
  maxIterations?: number
  maxIterationsReached?: boolean
}

function GateDecisionBanner({ stepRun, targetStepName }: { stepRun: StepRun; targetStepName?: string }) {
  const { t } = useLocale()
  const outputs = stepRun.outputs as GateOutputs | undefined
  const error   = stepRun.error as Record<string, unknown> | undefined | null

  // Show banner if: outputs have non-continue action, OR step failed (even without outputs)
  const action    = outputs?.action ?? (stepRun.status === 'failed' ? 'fail' : undefined)
  const decision  = outputs?.decisionValue
  const iteration = outputs?.iteration

  if (!action || action === 'continue') {return null}

  const isRestart = action === 'restart'

  const color   = isRestart ? 'var(--warning)' : 'var(--error)'
  const bgColor = isRestart
    ? 'color-mix(in srgb, var(--warning) 6%, var(--bg-secondary))'
    : 'color-mix(in srgb, var(--error) 6%, var(--bg-secondary))'

  const errorMsg = typeof error?.message === 'string' ? error.message : null
  const maxIterReached = outputs?.maxIterationsReached
    ?? (errorMsg?.toLowerCase().includes('max iteration') ?? false)

  return (
    <div style={{
      margin: '2px 0 4px 18px',
      padding: '8px 12px',
      background: bgColor,
      border: `1px solid color-mix(in srgb, ${color} 25%, transparent)`,
      borderRadius: 5,
      fontSize: 12,
      lineHeight: 1.6,
    }}>
      {/* Header line */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
        <span style={{ color, fontWeight: 600 }}>
          {isRestart
            ? t('workflow.pipeline.returnedForRework', undefined, '↩ Returned for rework')
            : t('workflow.pipeline.gateFailed', undefined, '✗ Gate failed')}
        </span>
        {iteration !== undefined && (
          <span style={{
            color: 'var(--text-tertiary)',
            background: 'var(--bg-tertiary)',
            padding: '0 5px', borderRadius: 4, fontSize: 11,
          }}>
            {t('workflow.pipeline.iteration', { number: iteration + 1 }, `iteration ${iteration + 1}`)}
          </span>
        )}
      </div>

      {/* Decision value */}
      {decision !== undefined && decision !== null && (
        <div style={{ color: 'var(--text-secondary)' }}>
          <span style={{ color: 'var(--text-tertiary)' }}>{t('workflow.pipeline.decisionLabel', undefined, 'Decision: ')}</span>
          <code style={{
            fontSize: 11,
            background: 'var(--bg-tertiary)',
            padding: '0 4px', borderRadius: 3,
            color: color,
            fontFamily: 'monospace',
          }}>
            {String(decision)}
          </code>
        </div>
      )}

      {/* Restart target */}
      {isRestart && targetStepName && (
        <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
          <span style={{ color: 'var(--text-tertiary)' }}>{t('workflow.pipeline.restartingFromLabel', undefined, 'Restarting from: ')}</span>
          <span style={{ fontWeight: 500 }}>{targetStepName}</span>
        </div>
      )}

      {/* Max iterations reached */}
      {maxIterReached && (
        <div style={{ color: 'var(--error)', marginTop: 2 }}>
          {t('workflow.pipeline.maxIterationsReached', undefined, 'Max iterations reached — pipeline stopped')}
        </div>
      )}

      {/* Error message (if not max iter) */}
      {errorMsg && !maxIterReached && (
        <div style={{ color: 'var(--text-secondary)', marginTop: 2, fontStyle: 'italic' }}>
          {errorMsg}
        </div>
      )}
    </div>
  )
}

// ─── StepRow ─────────────────────────────────────────────────────────────────

interface StepRowProps {
  step: PipelineStep
  isReworkGate: boolean
  isReworkTarget: boolean
  reworkActive: boolean
  targetStepName?: string
  onClick: () => void
  rowRef?: (el: HTMLDivElement | null) => void
  reducedMotion?: boolean
  selected?: boolean
  onDetails?: () => void
  events?: WorkflowLogEvent[]
}

function StepRow({ step, isReworkGate, isReworkTarget, reworkActive, targetStepName, onClick, rowRef, reducedMotion, selected, onDetails, events = [] }: StepRowProps) {
  const { locale, t } = useLocale()
  const { formatDate } = useFormatters()
  const { stepRun, stepType, iteration } = step
  const status    = stepRun.status
  const statusLabel = S_LABEL_KEY[status] ? t(S_LABEL_KEY[status], undefined, S_LABEL[status] ?? status) : status
  const formattedDuration = formatDuration(stepRun.durationMs, locale)
  const isWaiting = status === 'waiting_approval'
  const isFailed  = status === 'failed'
  const isRunning = status === 'running'
  const isQueued  = status === 'queued'
  const isSuccess = status === 'success'
  const isSkipped = status === 'skipped' || status === 'cancelled'
  const isApproval = stepType === 'approval'
  const isGate     = stepType === 'gate'
  const elapsed   = useElapsedTimer(isRunning ? stepRun.startedAt : undefined)

  // Gate outputs for restart detection
  const gateOutputs = isGate ? stepRun.outputs as GateOutputs | undefined : undefined
  const gateAction  = gateOutputs?.action
  const showBanner  = isGate && (gateAction === 'restart' || gateAction === 'fail' || isFailed)

  const highlight = isWaiting
    ? { bg: 'color-mix(in srgb, var(--info) 5%, var(--bg-secondary))',    border: 'var(--info)' }
    : isFailed
    ? { bg: 'color-mix(in srgb, var(--error) 5%, var(--bg-secondary))',   border: 'var(--error)' }
    : isReworkTarget && reworkActive
    ? { bg: 'color-mix(in srgb, var(--warning) 5%, var(--bg-secondary))', border: 'var(--warning)' }
    : null

  return (
    <>
      <div
        ref={rowRef}
        className={styles.stepRow}
        role="button"
        tabIndex={0}
        aria-label={t(
          'workflow.pipeline.stepRowAria',
          { name: stepRun.name, status: statusLabel, duration: formattedDuration ? `, ${formattedDuration}` : '' },
          `${stepRun.name}, ${S_LABEL[status] ?? status}${formattedDuration ? `, ${formattedDuration}` : ''}`,
        )}
        aria-pressed={selected}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onClick() }
        }}
        onClick={onClick}
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 10,
          padding: highlight ? '10px 14px' : '7px 14px',
          marginLeft: isApproval ? 28 : 0,
          borderRadius: 6,
          background: highlight?.bg ?? 'transparent',
          border: highlight ? `1px solid ${highlight.border}` : '1px solid transparent',
          cursor: 'pointer',
          position: 'relative',
          overflow: 'hidden',
          transition: reducedMotion ? undefined : 'background var(--motion-instant) var(--ease-out)',
          animation: reducedMotion ? undefined : 'kb-step-in 180ms ease',
          opacity: isSkipped ? 0.65 : 1,
        }}
        onMouseEnter={e => {
          if (!highlight) {(e.currentTarget as HTMLDivElement).style.background = 'var(--bg-hover)'}
        }}
        onMouseLeave={e => {
          if (!highlight) {(e.currentTarget as HTMLDivElement).style.background = 'transparent'}
        }}
      >
        {isRunning && (
          <div style={{
            position: 'absolute', top: 0, left: 0, height: 2, width: '45%',
            background: 'linear-gradient(90deg, transparent, var(--warning), transparent)',
            animation: 'kb-shimmer 1.4s ease-in-out infinite',
          }} />
        )}

        {/* Align dot with first line of text */}
        <div style={{ paddingTop: 3, flexShrink: 0 }}>
          <StatusDot status={status} />
        </div>

        {/* Name + optional second line (error preview / skip reason) */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <span style={{
            fontSize: 14,
            color: isQueued || isSkipped ? 'var(--text-tertiary)' : 'var(--text-primary)',
            fontWeight: isWaiting || isFailed ? 500 : 400,
            fontStyle: isGate ? 'italic' : 'normal',
          }}>
            {isApproval && <span style={{ color: 'var(--info)', marginRight: 5, fontStyle: 'normal', fontSize: 12 }}>⏸</span>}
            {stepRun.name}
          </span>

          {isFailed && stepRun.error?.message && (
            <span style={{
              display: 'block', fontSize: 11,
              color: 'var(--error)', opacity: 0.85,
              marginTop: 2, lineHeight: 1.4,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              {(stepRun.error?.message?.split('\n')?.[0] ?? '').slice(0, 90)}
            </span>
          )}

          {isSkipped && stepRun.skipReason && (
            <span style={{
              display: 'block', fontSize: 11,
              color: 'var(--text-tertiary)', fontStyle: 'italic',
              marginTop: 2,
            }}>
              {stepRun.skipReason}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, paddingTop: 2 }}>
          {isReworkGate && iteration && (
            <span style={{
              fontSize: 11, fontWeight: 600, color: 'var(--warning)',
              background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
              padding: '1px 7px', borderRadius: 8,
            }}>
              ↩ {iteration.current}/{iteration.max}
            </span>
          )}
          {/* Show elapsed timer while running, final duration when done */}
          {(isRunning && elapsed) ? (
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums', minWidth: 36, textAlign: 'right' }}>
              {elapsed}
            </span>
          ) : formatDuration(stepRun.durationMs, locale) ? (
            <span style={{
              fontSize: 12, color: 'var(--text-tertiary)',
              animation: isSuccess ? 'kb-step-done 0.3s ease-out' : isFailed ? 'kb-step-fail 0.35s ease-out' : undefined,
            }}>
              {formatDuration(stepRun.durationMs, locale)}
            </span>
          ) : null}
          {isWaiting ? (
            <span style={{
              fontSize: 12, fontWeight: 600, color: 'var(--info)',
              background: 'color-mix(in srgb, var(--info) 12%, transparent)',
              padding: '2px 9px', borderRadius: 8,
            }}>
              {t('workflow.status.review', undefined, 'Review')}
            </span>
          ) : (
            <span style={{
              fontSize: 12,
              color: S_COLOR[status] ?? 'var(--text-tertiary)',
              minWidth: 44, textAlign: 'right',
            }}>
              {statusLabel}
            </span>
          )}
        </div>
      </div>

      {selected && (
        <div className={styles.inlineDetail} aria-label={t('workflow.pipeline.inlineDetailAria', { name: stepRun.name }, `${stepRun.name} execution details`)}>
          <div className={styles.inlineMeta}>
            <span>{statusLabel}</span>
            {stepRun.startedAt && <span>{t('workflow.runDetail.stepPanel.startedWithDate', { date: formatWorkflowDate(formatDate, stepRun.startedAt) }, `Started ${formatWorkflowDate(formatDate, stepRun.startedAt)}`)}</span>}
            {stepRun.finishedAt && <span>{t('workflow.runDetail.stepPanel.finishedWithDate', { date: formatWorkflowDate(formatDate, stepRun.finishedAt) }, `Finished ${formatWorkflowDate(formatDate, stepRun.finishedAt)}`)}</span>}
            {formattedDuration && <span>{formattedDuration}</span>}
          </div>
          {stepRun.error?.message && <div className={styles.inlineError}>{stepRun.error.message}</div>}
          {(() => {
            const outputs = stepRun.outputs ?? {}
            const stdout = typeof outputs.stdout === 'string' ? outputs.stdout : ''
            const stderr = typeof outputs.stderr === 'string' ? outputs.stderr : ''
            const streamed = events.flatMap(event => {
              const payload = event.payload as Record<string, unknown> | undefined
              const message = payload?.message ?? payload?.line ?? payload?.text
              return typeof message === 'string' ? [message] : []
            }).join('\n')
            const log = [stdout, stderr].filter(Boolean).join('\n') || streamed
            const structured = Object.fromEntries(Object.entries(outputs).filter(([key]) => key !== 'stdout' && key !== 'stderr'))
            if (log) return <pre className={styles.inlineLog}>{log}</pre>
            if (Object.keys(structured).length) return <pre className={styles.inlineLog}>{JSON.stringify(outputs, null, 2)}</pre>
            return <span className={styles.noOutput}>{status === 'queued' ? t('workflow.runDetail.stepPanel.notStartedYet', undefined, 'Not started yet') : t('workflow.runDetail.stepPanel.noOutputCaptured', undefined, 'No output captured')}</span>
          })()}
          {onDetails && <UIButton size="small" variant="link" onClick={onDetails}>{t('workflow.actions.openStepDetails', undefined, 'Open step details')}</UIButton>}
        </div>
      )}

      {/* Gate decision inline — shows why it restarted and where */}
      {showBanner && (
        <GateDecisionBanner stepRun={stepRun} targetStepName={targetStepName} />
      )}
    </>
  )
}

// ─── ReworkBracket ────────────────────────────────────────────────────────────

function ReworkBracket({
  gateEl, targetEl, containerEl, isActive,
}: {
  gateEl: HTMLDivElement | null
  targetEl: HTMLDivElement | null
  containerEl: HTMLDivElement | null
  isActive: boolean
}) {
  const [pos, setPos] = useState<{ top: number; height: number } | null>(null)
  useEffect(() => {
    if (!gateEl || !targetEl || !containerEl) {return}
    const measure = () => {
      const cr = containerEl.getBoundingClientRect()
      const gr = gateEl.getBoundingClientRect()
      const tr = targetEl.getBoundingClientRect()
      setPos({
        top: tr.top - cr.top + tr.height / 2,
        height: Math.max(0, gr.top - cr.top + gr.height / 2 - (tr.top - cr.top + tr.height / 2)),
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(containerEl)
    ro.observe(gateEl)
    ro.observe(targetEl)
    return () => ro.disconnect()
  }, [gateEl, targetEl, containerEl])
  if (!pos || pos.height < 8) {return null}
  const color = isActive ? 'var(--warning)' : 'var(--border-primary)'
  return (
    <div style={{ position: 'absolute', left: 0, top: pos.top, width: 8, height: pos.height, pointerEvents: 'none' }}>
      <svg width={8} height={pos.height} overflow="visible">
        <line x1={5} y1={0} x2={5} y2={pos.height}
          stroke={color} strokeWidth={isActive ? 2 : 1.5}
          strokeDasharray={isActive ? undefined : '3 3'} />
        <polygon points="2,6 5,0 8,6" fill={color} />
      </svg>
    </div>
  )
}

// ─── PhaseSection ─────────────────────────────────────────────────────────────

interface PhaseSectionProps {
  phase: PipelinePhase
  flatSteps: PipelineStep[]
  reworkLoop: { gateIndex: number; targetIndex: number; isActive: boolean } | null
  gateStep: PipelineStep | null
  targetStep: PipelineStep | null
  onStepClick: (step: StepRun) => void
  rowRefs: Map<string, HTMLDivElement>
  reducedMotion: boolean
  selectedStepId?: string
  onDetails: () => void
  events: WorkflowLogEvent[]
}

function PhaseSection({
  phase,
  flatSteps,
  reworkLoop,
  gateStep,
  targetStep,
  onStepClick,
  rowRefs,
  reducedMotion,
  selectedStepId,
  onDetails,
  events,
}: PhaseSectionProps) {
  const { locale, t } = useLocale()
  const color = PHASE_COLOR[phase.label] ?? 'var(--text-tertiary)'
  const phaseLabel = PHASE_LABEL_KEY[phase.label] ? t(PHASE_LABEL_KEY[phase.label]!, undefined, phase.label) : phase.label

  const isAllDone = phase.steps.every(s => TERMINAL_STATUSES.has(s.stepRun.status))
  const isActive  = phase.steps.some(s => s.stepRun.status === 'running' || s.stepRun.status === 'waiting_approval')
  const isPending = phase.steps.every(s => s.stepRun.status === 'queued')
  const failCount = phase.steps.filter(s => s.stepRun.status === 'failed').length
  const doneCount = phase.steps.filter(s => s.stepRun.status === 'success').length
  const totalDuration = phase.steps.reduce((acc, s) => acc + (s.stepRun.durationMs ?? 0), 0)

  // Keep the execution sequence visible by default, including completed runs.
  const [open, setOpen] = useState(true)
  const [measuredHeight, setMeasuredHeight] = useState(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  // Keep open while active
  useEffect(() => {
    if (isActive) {setOpen(true)}
  }, [isActive])

  const toggle = useCallback(() => setOpen(v => !v), [])

  // Track natural content height via ResizeObserver on an unconstrained inner div
  useEffect(() => {
    const el = innerRef.current
    if (!el) {return}
    const ro = new ResizeObserver(() => setMeasuredHeight(el.getBoundingClientRect().height))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const bodyHeight = measuredHeight || 2000
  const bodyStyle: React.CSSProperties = reducedMotion
    ? { display: open ? 'block' : 'none' }
    : {
      maxHeight: open ? `${bodyHeight}px` : '0px',
      opacity: open ? 1 : 0,
      overflow: 'hidden',
      transition: 'max-height var(--motion-slow) var(--ease-out), opacity var(--motion-normal) var(--ease-out)',
    }

  const arrowStyle: React.CSSProperties = {
    fontSize: 10,
    color: 'var(--text-tertiary)',
    transition: reducedMotion ? undefined : 'transform var(--motion-normal) var(--ease-out)',
    transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
    display: 'inline-block',
    flexShrink: 0,
  }

  return (
    <div style={{ marginBottom: 16 }}>
      {/* Phase header — always visible, clickable */}
      <div
        className={styles.phaseHeader}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={t(
          'workflow.pipeline.phaseAria',
          { label: phaseLabel, done: doneCount, total: phase.steps.length },
          `${phase.label} phase, ${doneCount} of ${phase.steps.length} complete`,
        )}
        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() } }}
        onClick={toggle}
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '5px 4px',
          cursor: 'pointer',
          borderRadius: 4,
          userSelect: 'none',
          opacity: isPending ? 0.45 : 1,
        }}
        onMouseEnter={e => { (e.currentTarget as HTMLDivElement).style.background = 'var(--bg-hover)' }}
        onMouseLeave={e => { (e.currentTarget as HTMLDivElement).style.background = 'transparent' }}
      >
        {/* Arrow */}
        <span style={arrowStyle}>▶</span>

        {/* Color accent bar */}
        <div style={{ width: 3, height: 12, background: color, borderRadius: 2, flexShrink: 0 }} />

        {/* Phase label */}
        <span style={{
          fontSize: 11, fontWeight: 700,
          textTransform: 'uppercase', letterSpacing: '0.09em',
          color,
        }}>
          {phaseLabel}
        </span>

        {/* Step progress */}
        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
          {doneCount}/{phase.steps.length}
        </span>

        {/* Failed badge */}
        {failCount > 0 && (
          <span style={{
            fontSize: 11, fontWeight: 600, color: 'var(--error)',
            background: 'color-mix(in srgb, var(--error) 12%, transparent)',
            padding: '0 5px', borderRadius: 4,
          }}>
            ✗ {failCount}
          </span>
        )}

        {/* Duration when all done */}
        {isAllDone && totalDuration > 0 && (
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)', marginLeft: 'auto' }}>
            {formatDuration(totalDuration, locale)}
          </span>
        )}

        {/* Running indicator */}
        {isActive && (
          <span style={{
            marginLeft: 'auto',
            display: 'inline-block', width: 6, height: 6, flexShrink: 0,
            border: '2px solid var(--warning)', borderTopColor: 'transparent',
            borderRadius: '50%', animation: 'kb-spin 0.8s linear infinite',
          }} />
        )}
      </div>

      {/* Step rows — animated */}
      <div ref={bodyRef} style={bodyStyle}>
        <div ref={innerRef} style={{
          borderLeft: `2px solid color-mix(in srgb, ${color} 25%, var(--border-primary))`,
          marginLeft: 5,
          paddingLeft: 12,
          paddingTop: 2,
          paddingBottom: 2,
        }}>
          {phase.steps.map(step => {
            const flatIdx = flatSteps.indexOf(step)
            const isGateWithLoop = reworkLoop?.gateIndex === flatIdx

            return (
              <StepRow
                key={step.stepRun.id}
                step={step}
                isReworkGate={isGateWithLoop ?? false}
                isReworkTarget={reworkLoop?.targetIndex === flatIdx}
                reworkActive={reworkLoop?.isActive ?? false}
                targetStepName={isGateWithLoop ? targetStep?.stepRun.name : undefined}
                onClick={() => onStepClick(step.stepRun)}
                selected={selectedStepId === step.stepRun.id}
                onDetails={selectedStepId === step.stepRun.id ? onDetails : undefined}
                events={events.filter(event => event.stepId === step.stepRun.id && (!event.jobId || event.jobId === step.stepRun.jobId))}
                rowRef={el => {
                  if (el) {rowRefs.set(step.stepRun.id, el)}
                  else {rowRefs.delete(step.stepRun.id)}
                }}
                reducedMotion={reducedMotion}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ─── PipelineView ─────────────────────────────────────────────────────────────

interface PipelineViewProps {
  run: WorkflowRun
  events: WorkflowLogEvent[]
  onApprove?: (step: StepRun) => void
}

export function PipelineView({ run, events, onApprove }: PipelineViewProps) {
  const { t } = useLocale()
  const [searchParams] = useSearchParams()
  const requestedStep = searchParams.get('stepId')
  const [selectedJobId, setSelectedJobId] = useState(() =>
    run.jobs?.find(job => job.steps.some(step => step.id === requestedStep))?.id ?? run.jobs?.[0]?.id ?? '')
  const selectedJob = run.jobs?.find(job => job.id === selectedJobId) ?? run.jobs?.[0]
  const selectedRun = useMemo(() => selectedJob ? { ...run, jobs: [selectedJob] } : run, [run, selectedJob])
  const model = usePipelineModel(selectedRun)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(() => {
    const steps = model.steps.map(item => item.stepRun)
    return (steps.find(step => step.id === requestedStep) ?? steps.find(step => step.status === 'failed') ?? steps.find(step => step.status === 'running' || step.status === 'waiting_approval') ?? steps[0])?.id ?? null
  })
  const selected = selectedJob?.steps.find(step => step.id === selectedStepId) ?? null
  const [detailsOpen, setDetailsOpen] = useState(() => Boolean(requestedStep && selected))
  const appliedStep = useRef<string | null>(null)
  useEffect(() => {
    if (!requestedStep) {
      appliedStep.current = null
      return
    }
    if (appliedStep.current === requestedStep) { return }
    const job = run.jobs?.find(item => item.steps.some(step => step.id === requestedStep))
    if (!job) { return }
    appliedStep.current = requestedStep
    setSelectedJobId(job.id)
    setSelectedStepId(requestedStep)
    setDetailsOpen(true)
  }, [requestedStep, run.jobs])
  const containerRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const reducedMotion = useReducedMotion()

  if (!model.steps.length) {
    return <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 14 }}>{t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}</div>
  }

  const { reworkLoop } = model
  const gateStep   = reworkLoop ? (model.steps[reworkLoop.gateIndex] ?? null)   : null
  const targetStep = reworkLoop ? (model.steps[reworkLoop.targetIndex] ?? null) : null
  const stepEvents = events.filter(e => e.stepId === selected?.id && (!e.jobId || e.jobId === selected?.jobId))

  return (
    <div style={{ marginTop: 14 }}>
      {run.jobs?.length > 1 && <JobSelector jobs={run.jobs} selectedJobId={selectedJob?.id ?? ''} onSelect={id => {
        setSelectedJobId(id)
        const job = run.jobs?.find(item => item.id === id)
        setSelectedStepId((job?.steps.find(step => step.status === 'failed') ?? job?.steps.find(step => step.status === 'running' || step.status === 'waiting_approval') ?? job?.steps[0])?.id ?? null)
        setDetailsOpen(false)
      }} />}
      <div ref={containerRef} style={{ position: 'relative', paddingLeft: 10 }}>
      {reworkLoop && gateStep && targetStep && (
        <ReworkBracket
          gateEl={rowRefs.current.get(gateStep.stepRun.id) ?? null}
          targetEl={rowRefs.current.get(targetStep.stepRun.id) ?? null}
          containerEl={containerRef.current}
          isActive={reworkLoop.isActive}
        />
      )}

      {model.phases.map(phase => (
        <PhaseSection
          key={phase.label}
          phase={phase}
          flatSteps={model.steps}
          reworkLoop={reworkLoop}
          gateStep={gateStep}
          targetStep={targetStep}
          onStepClick={step => { setSelectedStepId(step.id); setDetailsOpen(false) }}
          selectedStepId={selected?.id}
          onDetails={() => setDetailsOpen(true)}
          events={events}
          rowRefs={rowRefs.current}
          reducedMotion={reducedMotion}
        />
      ))}
      </div>

      <StepDetailDrawer
        step={selected}
        events={stepEvents}
        open={detailsOpen && selected !== null}
        onClose={() => setDetailsOpen(false)}
        onApprove={
          selected?.status === 'waiting_approval' && onApprove
            ? () => { onApprove(selected); setDetailsOpen(false) }
            : undefined
        }
      />
    </div>
  )
}
