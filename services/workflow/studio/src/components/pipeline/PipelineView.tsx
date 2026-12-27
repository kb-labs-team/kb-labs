import { useWorkflowStudioI18n } from '../../i18n/messages';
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
import { UIAccordion, UIAlert, UIButton, UICard, UICodeBlock, UITag } from '@kb-labs/sdk/studio';
import { useFormatters, useElapsedTimer } from '@kb-labs/sdk/studio';
import { JobSelector } from '../shared/JobSelector'
import { formatWorkflowDate } from '../shared/format-date'
import { formatWorkflowDuration } from '../shared/format-duration'
import { deriveEffectiveStepStatus, translateWorkflowStatus } from '../shared/workflow-presentation'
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
  waiting_approval: 'var(--info)' }

function StatusDot({ status }: { status: string }) {
  injectCss()
  const color = S_COLOR[status] ?? 'var(--text-tertiary)'
  if (status === 'running') {
    return <span className={styles.statusDotSpin} style={{ borderColor: color, borderTopColor: 'transparent' }} />
  }
  const filled = status === 'success' || status === 'failed' || status === 'waiting_approval'
  return <span className={styles.statusDot} style={{ background: filled ? color : 'transparent', borderColor: color }} />
}

function formatDuration(ms?: number, locale?: string) {
  return ms ? formatWorkflowDuration(ms, locale, { decimals: true }) : null
}

// ─── Phase colors ─────────────────────────────────────────────────────────────

const PHASE_COLOR: Record<string, string> = {
  Planning:       'var(--info)',
  Implementation: 'var(--success)',
  Quality:        'var(--warning)',
  Delivery:       'var(--link)' }

const PHASE_LABEL_KEY: Record<string, string> = {
  Planning:       'workflow.phases.planning',
  Implementation: 'workflow.phases.implementation',
  Quality:        'workflow.phases.quality',
  Delivery:       'workflow.phases.delivery' }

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
  const { t } = useWorkflowStudioI18n();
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
    <div
      className={styles.gateBanner}
      style={{
        background: bgColor,
        border: `1px solid color-mix(in srgb, ${color} 25%, transparent)`,
      }}
    >
      {/* Header line */}
      <div className={styles.gateBannerHeader}>
        <span className={styles.gateBannerTitle} style={{ color }}>
          {isRestart
            ? t('workflow.pipeline.returnedForRework', undefined, '↩ Returned for rework')
            : t('workflow.pipeline.gateFailed', undefined, '✗ Gate failed')}
        </span>
        {iteration !== undefined && (
          <span className={styles.gateBannerIter}>
            {t('workflow.pipeline.iteration', { number: iteration + 1 }, `iteration ${iteration + 1}`)}
          </span>
        )}
      </div>

      {/* Decision value */}
      {decision !== undefined && decision !== null && (
        <div className={styles.gateBannerMeta}>
          <span className={styles.gateBannerMuted}>{t('workflow.pipeline.decisionLabel', undefined, 'Decision: ')}</span>
          <code className={styles.gateBannerCode} style={{ color }}>
            {String(decision)}
          </code>
        </div>
      )}

      {/* Restart target */}
      {isRestart && targetStepName && (
        <div className={styles.gateBannerRow}>
          <span className={styles.gateBannerMuted}>{t('workflow.pipeline.restartingFromLabel', undefined, 'Restarting from: ')}</span>
          <span className={styles.gateBannerStrong}>{targetStepName}</span>
        </div>
      )}

      {/* Max iterations reached */}
      {maxIterReached && (
        <div className={styles.gateBannerError}>
          {t('workflow.pipeline.maxIterationsReached', undefined, 'Max iterations reached — pipeline stopped')}
        </div>
      )}

      {/* Error message (if not max iter) */}
      {errorMsg && !maxIterReached && (
        <div className={styles.gateBannerErrorDetail}>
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
  const { locale, t } = useWorkflowStudioI18n()
  const { formatDate } = useFormatters()
  const { stepRun, stepType, iteration } = step
  const status    = stepRun.status
  const statusLabel = translateWorkflowStatus(status, t)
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

  const rowClassName = [
    styles.stepRow,
    styles.stepRowBase,
    highlight && styles.stepRowHighlight,
    isApproval && styles.stepRowApproval,
    isSkipped && styles.stepRowSkipped,
    reducedMotion && styles.stepRowNoMotion,
  ].filter(Boolean).join(' ')
  const nameClassName = [
    styles.stepName,
    (isQueued || isSkipped) && styles.stepNameMuted,
    (isWaiting || isFailed) && styles.stepNameStrong,
    isGate && styles.stepNameGate,
  ].filter(Boolean).join(' ')

  return (
    <>
      <div
        ref={rowRef}
        className={rowClassName}
        role="button"
        tabIndex={0}
        aria-label={t(
          'workflow.pipeline.stepRowAria',
          { name: stepRun.name, status: statusLabel, duration: formattedDuration ? `, ${formattedDuration}` : '' },
          `${stepRun.name}, ${statusLabel}${formattedDuration ? `, ${formattedDuration}` : ''}`,
        )}
        aria-pressed={selected}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onClick() }
        }}
        onClick={onClick}
        style={highlight ? { background: highlight.bg, borderColor: highlight.border } : undefined}
      >
        {isRunning && <div className={styles.shimmerBar} />}

        {/* Align dot with first line of text */}
        <div className={styles.stepDotWrap}>
          <StatusDot status={status} />
        </div>

        {/* Name + optional second line (error preview / skip reason) */}
        <div className={styles.stepBody}>
          <span className={nameClassName}>
            {isApproval && <span className={styles.approvalGlyph}>⏸</span>}
            {stepRun.name}
          </span>

          {isFailed && stepRun.error?.message && (
            <span className={styles.stepErrorPreview}>
              {(stepRun.error?.message?.split('\n')?.[0] ?? '').slice(0, 90)}
            </span>
          )}

          {isSkipped && stepRun.skipReason && (
            <span className={styles.stepSkipReason}>
              {stepRun.skipReason}
            </span>
          )}
        </div>

        <div className={styles.stepMetaRight}>
          {isReworkGate && iteration && (
            <span className={styles.reworkBadge}>
              ↩ {iteration.current}/{iteration.max}
            </span>
          )}
          {/* Show elapsed timer while running, final duration when done */}
          {(isRunning && elapsed) ? (
            <span className={styles.elapsedTime}>
              {elapsed}
            </span>
          ) : formatDuration(stepRun.durationMs, locale) ? (
            <span
              className={[
                styles.stepDuration,
                isSuccess && styles.stepDurationDone,
                isFailed && styles.stepDurationFail,
              ].filter(Boolean).join(' ')}
            >
              {formatDuration(stepRun.durationMs, locale)}
            </span>
          ) : null}
          {isWaiting ? (
            <span className={styles.reviewBadge}>
              {t('workflow.status.review', undefined, 'Review')}
            </span>
          ) : (
            <span
              className={styles.statusText}
              style={{ color: S_COLOR[status] ?? 'var(--text-tertiary)' }}
            >
              {statusLabel}
            </span>
          )}
        </div>
      </div>

      {selected && (
        <UICard
          size="sm"
          className={styles.inlineDetail}
          aria-label={t('workflow.pipeline.inlineDetailAria', { name: stepRun.name }, `${stepRun.name} execution details`)}
        >
          <div className={styles.inlineHeader}>
            <div className={styles.inlineMeta}>
              {stepRun.startedAt && <span>{t('workflow.runDetail.stepPanel.startedWithDate', { date: formatWorkflowDate(formatDate, stepRun.startedAt) }, `Started ${formatWorkflowDate(formatDate, stepRun.startedAt)}`)}</span>}
              {stepRun.finishedAt && <span>{t('workflow.runDetail.stepPanel.finishedWithDate', { date: formatWorkflowDate(formatDate, stepRun.finishedAt) }, `Finished ${formatWorkflowDate(formatDate, stepRun.finishedAt)}`)}</span>}
              {formattedDuration && <span>{formattedDuration}</span>}
            </div>
            {onDetails && (
              <UIButton size="small" variant="default" onClick={onDetails}>
                {t('workflow.actions.details', undefined, 'Details')}
              </UIButton>
            )}
          </div>
          {stepRun.error?.message && (
            <UIAlert variant="error" showIcon message={stepRun.error.message} className={styles.inlineAlert} />
          )}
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
            if (log) {return <UICodeBlock code={log} copyable wrappable defaultWrap maxHeight={320} />}
            if (Object.keys(structured).length) {return <UICodeBlock code={JSON.stringify(outputs, null, 2)} copyable wrappable defaultWrap maxHeight={320} />}
            return <span className={styles.noOutput}>{status === 'queued' ? t('workflow.runDetail.stepPanel.notStartedYet', undefined, 'Not started yet') : t('workflow.runDetail.stepPanel.noOutputCaptured', undefined, 'No output captured')}</span>
          })()}
        </UICard>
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
  gateEl, targetEl, containerEl, isActive }: {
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
        height: Math.max(0, gr.top - cr.top + gr.height / 2 - (tr.top - cr.top + tr.height / 2)) })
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
    <div className={styles.reworkBracket} style={{ top: pos.top, height: pos.height }}>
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
  events }: PhaseSectionProps) {
  const { locale, t } = useWorkflowStudioI18n()
  const color = PHASE_COLOR[phase.label] ?? 'var(--text-tertiary)'
  const phaseLabel = PHASE_LABEL_KEY[phase.label] ? t(PHASE_LABEL_KEY[phase.label]!, undefined, phase.label) : phase.label

  const isAllDone = phase.steps.every(s => TERMINAL_STATUSES.has(s.stepRun.status))
  const isActive  = phase.steps.some(s => s.stepRun.status === 'running' || s.stepRun.status === 'waiting_approval')
  const failCount = phase.steps.filter(s => s.stepRun.status === 'failed').length
  const doneCount = phase.steps.filter(s => s.stepRun.status === 'success').length
  const totalDuration = phase.steps.reduce((acc, s) => acc + (s.stepRun.durationMs ?? 0), 0)

  // Keep the execution sequence visible by default, including completed runs.
  const [open, setOpen] = useState(true)

  // Keep open while active
  useEffect(() => {
    if (isActive) {setOpen(true)}
  }, [isActive])

  const phaseExtra = (
    <span className={styles.phaseExtra}>
      {failCount > 0 && (
        <UITag variant="error">✗ {failCount}</UITag>
      )}
      {isAllDone && totalDuration > 0 && (
        <span className={styles.phaseDuration}>{formatDuration(totalDuration, locale)}</span>
      )}
      {isActive && <span className={styles.phaseSpinner} />}
    </span>
  )

  return (
    <div className={styles.phaseSection}>
      <UIAccordion
        ghost
        size="small"
        activeKey={open ? [phase.label] : []}
        onChange={(keys) => {
          const activeKeys = Array.isArray(keys) ? keys : [keys]
          setOpen(activeKeys.includes(phase.label))
        }}
        items={[
          {
            key: phase.label,
            label: `${phaseLabel} (${doneCount}/${phase.steps.length})`,
            extra: phaseExtra,
            children: (
              <div
                className={styles.phaseBody}
                style={{
                  borderLeft: `2px solid color-mix(in srgb, ${color} 28%, var(--border-primary))`,
                }}
              >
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
            ),
          },
        ]}
      />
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
  const { t } = useWorkflowStudioI18n();
  const [searchParams] = useSearchParams()
  const requestedStep = searchParams.get('stepId')
  const [selectedJobId, setSelectedJobId] = useState(() =>
    run.jobs?.find(job => job.steps.some(step => step.id === requestedStep))?.id ?? run.jobs?.[0]?.id ?? '')
  const selectedJob = run.jobs?.find(job => job.id === selectedJobId) ?? run.jobs?.[0]
  const selectedRun = useMemo(() => {
    if (!selectedJob) { return run }
    const normalizedJob = {
      ...selectedJob,
      steps: selectedJob.steps.map(step => ({
        ...step,
        status: deriveEffectiveStepStatus(step, run.status),
      })),
    }
    return { ...run, jobs: [normalizedJob] }
  }, [run, selectedJob])
  const model = usePipelineModel(selectedRun)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(() => {
    const steps = model.steps.map(item => item.stepRun)
    return (steps.find(step => step.id === requestedStep) ?? steps.find(step => step.status === 'failed') ?? steps.find(step => step.status === 'running' || step.status === 'waiting_approval') ?? steps[0])?.id ?? null
  })
  const normalizedSteps = selectedRun.jobs?.[0]?.steps ?? selectedJob?.steps ?? []
  const selected = normalizedSteps.find(step => step.id === selectedStepId) ?? null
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
    return <div className={styles.emptyState}>{t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}</div>
  }

  const { reworkLoop } = model
  const gateStep   = reworkLoop ? (model.steps[reworkLoop.gateIndex] ?? null)   : null
  const targetStep = reworkLoop ? (model.steps[reworkLoop.targetIndex] ?? null) : null
  const stepEvents = events.filter(e => e.stepId === selected?.id && (!e.jobId || e.jobId === selected?.jobId))

  return (
    <div className={styles.pipelineRoot}>
      {run.jobs?.length > 1 && <JobSelector jobs={run.jobs} runStatus={run.status} selectedJobId={selectedJob?.id ?? ''} onSelect={id => {
        setSelectedJobId(id)
        const job = run.jobs?.find(item => item.id === id)
        setSelectedStepId((job?.steps.find(step => step.status === 'failed') ?? job?.steps.find(step => step.status === 'running' || step.status === 'waiting_approval') ?? job?.steps[0])?.id ?? null)
        setDetailsOpen(false)
      }} />}
      <div ref={containerRef} className={styles.pipelineList}>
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
