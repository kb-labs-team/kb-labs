/**
 * @module @kb-labs/workflow-contracts/authoring/validator
 * Static DAG and expression validator for Visual Workflow Studio (ADR-0072).
 */

import { extractExpressions } from '../expressions'
import type { JobSpec, StepSpec, WorkflowSpec } from '../types'
import {
  makeAnonymousStepKey,
  makeJobNodeId,
  makeStepNodeId,
  type GraphValidationIssue,
} from './types'

export interface ValidateWorkflowGraphOptions {
  /** Optional workflow key used for diagnostics context. */
  workflowKey?: string
}

const STEP_OUTPUT_REF_RE = /\bsteps\.([a-zA-Z0-9_-]+)\.outputs(?:\.[a-zA-Z0-9_.-]+)?/g
const JOB_OUTPUT_REF_RE = /\bjobs\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)/g
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g

function stripQuotedLiterals(expr: string): string {
  return expr.replace(QUOTED_LITERAL_RE, '""')
}

interface ExtractedExprEntry {
  fieldPath: string
  expression: string
}

function collectExpressionsFromValue(
  value: unknown,
  fieldPath: string,
  out: ExtractedExprEntry[],
): void {
  if (typeof value === 'string') {
    for (const expression of extractExpressions(value)) {
      out.push({ fieldPath, expression })
    }
    return
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectExpressionsFromValue(value[i], `${fieldPath}[${i}]`, out)
    }
    return
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      collectExpressionsFromValue(entry, `${fieldPath}.${key}`, out)
    }
  }
}

function collectStepExpressions(step: StepSpec): ExtractedExprEntry[] {
  const out: ExtractedExprEntry[] = []

  if (step.if !== undefined) {
    collectExpressionsFromValue(step.if, 'if', out)
  }
  if (step.with !== undefined) {
    collectExpressionsFromValue(step.with, 'with', out)
  }
  if (step.env !== undefined) {
    collectExpressionsFromValue(step.env, 'env', out)
  }

  // `builtin:gate` stores `with.decision` as either a raw dot-path
  // (e.g. "steps.review.outputs.passed") or a `${{ ... }}` expression.
  if (step.uses === 'builtin:gate' && typeof step.with?.decision === 'string') {
    const decision = step.with.decision.trim()
    if (decision.length > 0 && !decision.includes('${{')) {
      out.push({ fieldPath: 'with.decision', expression: decision })
    }
  }

  return out
}

function validateExpressionReferences(
  entries: ExtractedExprEntry[],
  context: {
    jobKey: string
    job: JobSpec
    nodeId: string
    stepKey?: string
    directNeeds: Set<string>
    earlierStepIds: Set<string>
    sameJobStepIds: Set<string>
    otherJobStepIds: Set<string>
    allJobs: Record<string, JobSpec>
  },
  issues: GraphValidationIssue[],
): void {
  const {
    jobKey,
    nodeId,
    stepKey,
    directNeeds,
    earlierStepIds,
    sameJobStepIds,
    otherJobStepIds,
    allJobs,
  } = context

  for (const { fieldPath, expression } of entries) {
    const sanitized = stripQuotedLiterals(expression)

    // 1. Validate `steps.<id>.outputs.*`
    STEP_OUTPUT_REF_RE.lastIndex = 0
    let stepMatch: RegExpExecArray | null
    while ((stepMatch = STEP_OUTPUT_REF_RE.exec(sanitized)) !== null) {
      const refStepId = stepMatch[1]!
      if (earlierStepIds.has(refStepId)) {
        continue
      }

      if (sameJobStepIds.has(refStepId)) {
        issues.push({
          code: 'INVALID_STEP_ORDER_REF',
          severity: 'error',
          message: `Expression "${expression}" in job "${jobKey}" references step "${refStepId}", which is not an earlier step in the same job.`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath,
          relatedIds: [refStepId],
        })
      } else if (otherJobStepIds.has(refStepId)) {
        issues.push({
          code: 'UNDECLARED_CROSS_JOB_STEP_REF',
          severity: 'error',
          message: `Expression "${expression}" in job "${jobKey}" references step "${refStepId}" from another job. Export it via jobs.<id>.outputs and declare a direct needs dependency instead.`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath,
          relatedIds: [refStepId],
        })
      } else {
        issues.push({
          code: 'INVALID_STEP_ORDER_REF',
          severity: 'error',
          message: `Expression "${expression}" in job "${jobKey}" references unknown step "${refStepId}".`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath,
          relatedIds: [refStepId],
        })
      }
    }

    // 2. Validate `jobs.<id>.outputs.<key>`
    JOB_OUTPUT_REF_RE.lastIndex = 0
    let jobMatch: RegExpExecArray | null
    while ((jobMatch = JOB_OUTPUT_REF_RE.exec(sanitized)) !== null) {
      const refJobId = jobMatch[1]!
      const refOutputKey = jobMatch[2]!

      if (!directNeeds.has(refJobId)) {
        const exists = Object.hasOwn(allJobs, refJobId)
        issues.push({
          code: 'UNDECLARED_JOB_DEPENDENCY',
          severity: 'error',
          message: exists
            ? `Expression "${expression}" in job "${jobKey}" references job "${refJobId}", which is not listed in "${jobKey}.needs".`
            : `Expression "${expression}" in job "${jobKey}" references unknown job "${refJobId}".`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath,
          relatedIds: [refJobId],
        })
        continue
      }

      const targetJob = allJobs[refJobId]
      const declaredOutputs = targetJob?.outputs
      if (!declaredOutputs || !Object.hasOwn(declaredOutputs, refOutputKey)) {
        issues.push({
          code: 'UNDECLARED_JOB_OUTPUT',
          severity: 'error',
          message: `Expression "${expression}" in job "${jobKey}" references output "${refOutputKey}", which is not declared in "${refJobId}.outputs".`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath,
          relatedIds: [refJobId, refOutputKey],
        })
      }
    }
  }
}

function detectCycles(
  jobs: Record<string, JobSpec>,
  issues: GraphValidationIssue[],
): void {
  const color = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const reportedCycles = new Set<string>()

  function dfs(jobKey: string): void {
    color.set(jobKey, 1)
    stack.push(jobKey)

    const needs = jobs[jobKey]?.needs ?? []
    for (const dep of needs) {
      if (!Object.hasOwn(jobs, dep)) {
        continue
      }
      const depColor = color.get(dep) ?? 0
      if (depColor === 1) {
        const cycleStart = stack.indexOf(dep)
        const cycleNodes = [...stack.slice(cycleStart), dep]
        const cycleKey = cycleNodes.join('->')
        if (!reportedCycles.has(cycleKey)) {
          reportedCycles.add(cycleKey)
          issues.push({
            code: 'DAG_CYCLE',
            severity: 'error',
            message: `Job dependency cycle detected: ${cycleNodes.join(' -> ')}.`,
            nodeId: makeJobNodeId(jobKey),
            edgeId: `needs:${dep}->${jobKey}`,
            jobKey,
            fieldPath: 'needs',
            relatedIds: cycleNodes,
          })
        }
      } else if (depColor === 0) {
        dfs(dep)
      }
    }

    stack.pop()
    color.set(jobKey, 2)
  }

  for (const jobKey of Object.keys(jobs)) {
    if ((color.get(jobKey) ?? 0) === 0) {
      dfs(jobKey)
    }
  }
}

function validateWaitEventStep(
  jobKey: string,
  stepKey: string,
  step: StepSpec,
  issues: GraphValidationIssue[],
): void {
  const rawCorrelationKey = step.with?.correlationKey
  if (typeof rawCorrelationKey !== 'string' || rawCorrelationKey.trim().length === 0) {
    issues.push({
      code: 'WAIT_EVENT_MISSING_CORRELATION_KEY',
      severity: 'error',
      message: `builtin:wait-event step "${step.name}" in job "${jobKey}" requires a non-empty "with.correlationKey".`,
      nodeId: makeStepNodeId(jobKey, stepKey),
      jobKey,
      stepKey,
      fieldPath: 'with.correlationKey',
    })
  }
}

function validateGateStep(
  jobKey: string,
  stepKey: string,
  step: StepSpec,
  earlierStepIds: Set<string>,
  laterStepIds: Set<string>,
  allJobKeys: Set<string>,
  issues: GraphValidationIssue[],
): void {
  const rawRoutes = step.with?.routes
  if (!rawRoutes || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) {
    return
  }

  const nodeId = makeStepNodeId(jobKey, stepKey)
  for (const [routeKey, routeValue] of Object.entries(rawRoutes as Record<string, unknown>)) {
    if (routeValue === 'continue' || routeValue === 'fail') {
      continue
    }

    if (routeValue === null || typeof routeValue !== 'object' || Array.isArray(routeValue)) {
      issues.push({
        code: 'GATE_INVALID_ROUTE',
        severity: 'error',
        message: `Gate route "${routeKey}" in step "${step.name}" (job "${jobKey}") has an invalid action.`,
        nodeId,
        jobKey,
        stepKey,
        fieldPath: `with.routes.${routeKey}`,
      })
      continue
    }

    const routeObj = routeValue as Record<string, unknown>
    if ('restartFrom' in routeObj) {
      const target = routeObj.restartFrom
      if (
        typeof target !== 'string' ||
        target.trim().length === 0 ||
        (!earlierStepIds.has(target) && !allJobKeys.has(target))
      ) {
        issues.push({
          code: 'GATE_INVALID_ROUTE',
          severity: 'error',
          message: `Gate route "${routeKey}" in step "${step.name}" (job "${jobKey}") specifies invalid restartFrom target "${String(target)}". Target must be an earlier step ID in the same job or an existing job ID.`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath: `with.routes.${routeKey}.restartFrom`,
          relatedIds: typeof target === 'string' && target.length > 0 ? [target] : undefined,
        })
      }
      continue
    }

    if ('skipTo' in routeObj) {
      const target = routeObj.skipTo
      if (
        typeof target !== 'string' ||
        target.trim().length === 0 ||
        !laterStepIds.has(target)
      ) {
        issues.push({
          code: 'GATE_INVALID_ROUTE',
          severity: 'error',
          message: `Gate route "${routeKey}" in step "${step.name}" (job "${jobKey}") specifies invalid skipTo target "${String(target)}". Target must be a later step ID in the same job.`,
          nodeId,
          jobKey,
          stepKey,
          fieldPath: `with.routes.${routeKey}.skipTo`,
          relatedIds: typeof target === 'string' && target.length > 0 ? [target] : undefined,
        })
      }
      continue
    }

    issues.push({
      code: 'GATE_INVALID_ROUTE',
      severity: 'error',
      message: `Gate route "${routeKey}" in step "${step.name}" (job "${jobKey}") must be "continue", "fail", { restartFrom }, or { skipTo }.`,
      nodeId,
      jobKey,
      stepKey,
      fieldPath: `with.routes.${routeKey}`,
    })
  }
}

/**
 * Statically validates a WorkflowSpec DAG, job-scoped step references,
 * explicit job outputs, wait-event correlationKey, and gate route targets.
 */
export function validateWorkflowGraph(
  spec: WorkflowSpec,
  _options?: ValidateWorkflowGraphOptions,
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = []
  const jobs = spec.jobs
  const allJobKeys = new Set(Object.keys(jobs))

  // Precompute per-job step ID sets (identical step IDs across different jobs are valid).
  const stepIdsByJob = new Map<string, Set<string>>()
  for (const [jobKey, job] of Object.entries(jobs)) {
    const ids = new Set<string>()
    for (const step of job.steps) {
      if (step.id) {
        ids.add(step.id)
      }
    }
    stepIdsByJob.set(jobKey, ids)
  }

  // 1. Validate missing `needs` dependencies.
  for (const [jobKey, job] of Object.entries(jobs)) {
    for (const dep of job.needs ?? []) {
      if (!allJobKeys.has(dep)) {
        issues.push({
          code: 'DAG_MISSING_DEPENDENCY',
          severity: 'error',
          message: `Job "${jobKey}" depends on missing job "${dep}".`,
          nodeId: makeJobNodeId(jobKey),
          edgeId: `needs:${dep}->${jobKey}`,
          jobKey,
          fieldPath: 'needs',
          relatedIds: [dep],
        })
      }
    }
  }

  // 2. Detect dependency cycles across `jobs.<id>.needs`.
  detectCycles(jobs, issues)

  // 3. Per-job & per-step validation.
  for (const [jobKey, job] of Object.entries(jobs)) {
    const jobNodeId = makeJobNodeId(jobKey)
    const directNeeds = new Set(job.needs ?? [])
    const sameJobStepIds = stepIdsByJob.get(jobKey) ?? new Set<string>()
    const otherJobStepIds = new Set<string>()
    for (const [otherJobKey, otherIds] of stepIdsByJob.entries()) {
      if (otherJobKey !== jobKey) {
        for (const id of otherIds) {
          otherJobStepIds.add(id)
        }
      }
    }

    // Duplicate step IDs within the same job.
    const seenStepIds = new Set<string>()
    for (let i = 0; i < job.steps.length; i++) {
      const step = job.steps[i]!
      const stepKey = step.id ?? makeAnonymousStepKey(`step-${i}`)
      if (step.id) {
        if (seenStepIds.has(step.id)) {
          issues.push({
            code: 'DUPLICATE_STEP_ID',
            severity: 'error',
            message: `Duplicate step id "${step.id}" in job "${jobKey}". Step IDs must be unique within a job.`,
            nodeId: makeStepNodeId(jobKey, stepKey),
            jobKey,
            stepKey,
            fieldPath: `steps[${i}].id`,
            relatedIds: [step.id],
          })
        } else {
          seenStepIds.add(step.id)
        }
      }
    }

    // Job-level `if` and `env` expressions (no steps in this job have run yet).
    const jobPreStepEntries: ExtractedExprEntry[] = []
    if (job.if !== undefined) {
      collectExpressionsFromValue(job.if, 'if', jobPreStepEntries)
    }
    if (job.env !== undefined) {
      collectExpressionsFromValue(job.env, 'env', jobPreStepEntries)
    }
    validateExpressionReferences(
      jobPreStepEntries,
      {
        jobKey,
        job,
        nodeId: jobNodeId,
        directNeeds,
        earlierStepIds: new Set<string>(),
        sameJobStepIds,
        otherJobStepIds,
        allJobs: jobs,
      },
      issues,
    )

    // Step-level expressions & builtin checks.
    const earlierStepIds = new Set<string>()
    for (let i = 0; i < job.steps.length; i++) {
      const step = job.steps[i]!
      const stepKey = step.id ?? makeAnonymousStepKey(`step-${i}`)
      const stepNodeId = makeStepNodeId(jobKey, stepKey)

      const laterStepIds = new Set<string>()
      for (let j = i + 1; j < job.steps.length; j++) {
        const laterId = job.steps[j]!.id
        if (laterId) {
          laterStepIds.add(laterId)
        }
      }

      const stepEntries = collectStepExpressions(step)
      validateExpressionReferences(
        stepEntries,
        {
          jobKey,
          job,
          nodeId: stepNodeId,
          stepKey,
          directNeeds,
          earlierStepIds,
          sameJobStepIds,
          otherJobStepIds,
          allJobs: jobs,
        },
        issues,
      )

      if (step.uses === 'builtin:wait-event') {
        validateWaitEventStep(jobKey, stepKey, step, issues)
      }

      if (step.uses === 'builtin:gate') {
        validateGateStep(jobKey, stepKey, step, earlierStepIds, laterStepIds, allJobKeys, issues)
      }

      if (step.id) {
        earlierStepIds.add(step.id)
      }
    }

    // Job-level `outputs` expressions (all steps in this job have completed).
    if (job.outputs) {
      const outputEntries: ExtractedExprEntry[] = []
      for (const [outputKey, declaration] of Object.entries(job.outputs)) {
        const source = typeof declaration === 'string' ? declaration : declaration.source
        collectExpressionsFromValue(source, `outputs.${outputKey}`, outputEntries)
      }
      validateExpressionReferences(
        outputEntries,
        {
          jobKey,
          job,
          nodeId: jobNodeId,
          directNeeds,
          earlierStepIds: sameJobStepIds,
          sameJobStepIds,
          otherJobStepIds,
          allJobs: jobs,
        },
        issues,
      )
    }
  }

  return issues
}
