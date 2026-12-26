import {
  extractExpressions,
  GRAPH_LAYOUT_ALGORITHM,
  makeAnonymousStepKey,
  makeJobNodeId,
  makeStepNodeId,
  makeWorkflowNodeId,
  type JobSpec,
  type StepSpec,
  type WorkflowSpec,
} from '@kb-labs/workflow-contracts'

export const GRAPH_LAYOUT_VERSION = GRAPH_LAYOUT_ALGORITHM

export const STEP_WIDTH = 260
export const STEP_HEIGHT = 72
export const JOB_PADDING = 24
export const JOB_HEADER_HEIGHT = 44
export const COL_GAP = 64
export const ROW_GAP = 28
export const LEVEL_GAP = 64

export const GRAPH_LAYOUT_CONSTANTS = {
  STEP_WIDTH,
  STEP_HEIGHT,
  JOB_PADDING,
  JOB_HEADER_HEIGHT,
  COL_GAP,
  ROW_GAP,
  LEVEL_GAP,
} as const

export interface ProjectWorkflowGraphOptions {
  workflowKey?: string
  locale?: string
}

export interface WorkflowGraphNode {
  id: string
  workflowKey: string
  label: string
}

export interface JobGraphNode {
  id: string
  jobKey: string
  level: number
  column: number
  declarationIndex: number
  x: number
  y: number
  width: number
  height: number
  runsOn: JobSpec['runsOn']
  needs: readonly string[]
  outputs: readonly string[]
}

export interface StepGraphNode {
  id: string
  parentId: string
  jobKey: string
  stepKey: string
  isAnonymous: boolean
  index: number
  label: string
  uses?: string
  x: number
  y: number
  relativeX: number
  relativeY: number
  width: number
  height: number
}

export interface JobControlEdge {
  id: string
  kind: 'needs'
  source: string
  target: string
  sourceJobKey: string
  targetJobKey: string
}

export interface StepControlEdge {
  id: string
  kind: 'step'
  source: string
  target: string
  jobKey: string
}

export type GraphControlEdge = JobControlEdge | StepControlEdge

export interface GraphDataEdge {
  id: string
  kind: 'data'
  source: string
  target: string
  sourceJobKey: string
  outputName: string
  targetJobKey: string
  targetStepKey: string | null
  isDeclaredDep: boolean
}

export interface GraphProjectionDiagnostic {
  code:
    | 'JOB_DEPENDENCY_MISSING'
    | 'JOB_DEPENDENCY_CYCLE'
    | 'UNDECLARED_JOB_OUTPUT_REF'
  jobKey: string
  stepKey?: string
  message: string
}

export interface WorkflowGraphProjection {
  layoutVersion: typeof GRAPH_LAYOUT_VERSION
  dimensions: typeof GRAPH_LAYOUT_CONSTANTS
  workflow: WorkflowGraphNode
  jobs: readonly JobGraphNode[]
  steps: readonly StepGraphNode[]
  controlEdges: readonly GraphControlEdge[]
  dataEdges: readonly GraphDataEdge[]
  diagnostics: readonly GraphProjectionDiagnostic[]
}

const JOB_OUTPUT_REF_RE = /\bjobs\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)/g

function compareKeysAscii(a: string, b: string): number {
  if (a < b) {
    return -1
  }
  if (a > b) {
    return 1
  }
  return 0
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out)
    }
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectStrings(nested, out)
    }
  }
}

function extractJobOutputRefs(
  value: unknown,
): Array<{ sourceJobKey: string; outputName: string }> {
  const strings: string[] = []
  collectStrings(value, strings)

  const refs: Array<{ sourceJobKey: string; outputName: string }> = []
  for (const str of strings) {
    const expressions = extractExpressions(str)
    for (const expr of expressions) {
      JOB_OUTPUT_REF_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = JOB_OUTPUT_REF_RE.exec(expr)) !== null) {
        refs.push({
          sourceJobKey: match[1]!,
          outputName: match[2]!,
        })
      }
    }
  }
  return refs
}

function computeTopologicalLevels(
  jobKeys: readonly string[],
  jobs: Record<string, JobSpec>,
  diagnostics: GraphProjectionDiagnostic[],
): Map<string, number> {
  const jobSet = new Set(jobKeys)
  const declarationOrder = new Map<string, number>()
  jobKeys.forEach((key, idx) => declarationOrder.set(key, idx))

  const state = new Map<string, 0 | 1 | 2>() // 0 = unvisited, 1 = visiting, 2 = done
  const levels = new Map<string, number>()
  const reportedCycles = new Set<string>()

  const visit = (jobKey: string): number => {
    const existing = levels.get(jobKey)
    if (existing !== undefined) {
      return existing
    }
    if (state.get(jobKey) === 1) {
      if (!reportedCycles.has(jobKey)) {
        reportedCycles.add(jobKey)
        diagnostics.push({
          code: 'JOB_DEPENDENCY_CYCLE',
          jobKey,
          message: `Job dependency cycle detected involving "${jobKey}"`,
        })
      }
      return 0
    }

    state.set(jobKey, 1)
    const job = jobs[jobKey]
    const needs = job?.needs ?? []
    let maxDepLevel = -1

    for (const dep of needs) {
      if (!jobSet.has(dep)) {
        continue
      }
      const depLevel = visit(dep)
      if (depLevel > maxDepLevel) {
        maxDepLevel = depLevel
      }
    }

    state.set(jobKey, 2)
    const level = maxDepLevel + 1
    levels.set(jobKey, level)
    return level
  }

  for (const jobKey of jobKeys) {
    visit(jobKey)
  }

  return levels
}

function resolveStepIdentity(
  step: StepSpec,
  index: number,
): { stepKey: string; isAnonymous: boolean } {
  if (typeof step.id === 'string' && step.id.trim().length > 0) {
    return { stepKey: step.id, isAnonymous: false }
  }
  return { stepKey: makeAnonymousStepKey(String(index)), isAnonymous: true }
}

export function projectWorkflowGraph(
  spec: WorkflowSpec,
  options?: ProjectWorkflowGraphOptions,
): WorkflowGraphProjection {
  const workflowKey = options?.workflowKey?.trim() || 'workflow'
  const jobKeys = Object.keys(spec.jobs)
  const jobSet = new Set(jobKeys)
  const declarationOrder = new Map<string, number>()
  jobKeys.forEach((key, idx) => declarationOrder.set(key, idx))

  const diagnostics: GraphProjectionDiagnostic[] = []

  // Report missing needs targets before layout
  for (const jobKey of jobKeys) {
    const needs = spec.jobs[jobKey]?.needs ?? []
    for (const dep of needs) {
      if (!jobSet.has(dep)) {
        diagnostics.push({
          code: 'JOB_DEPENDENCY_MISSING',
          jobKey,
          message: `Job "${jobKey}" depends on missing job "${dep}"`,
        })
      }
    }
  }

  const levels = computeTopologicalLevels(jobKeys, spec.jobs, diagnostics)

  // Group jobs by topological level with declaration-order + ASCII tie-breaking
  const levelBuckets = new Map<number, string[]>()
  for (const jobKey of jobKeys) {
    const level = levels.get(jobKey) ?? 0
    const bucket = levelBuckets.get(level)
    if (bucket) {
      bucket.push(jobKey)
    } else {
      levelBuckets.set(level, [jobKey])
    }
  }

  const sortedLevels = [...levelBuckets.keys()].sort((a, b) => a - b)
  const jobWidth = STEP_WIDTH + JOB_PADDING * 2

  const jobNodes: JobGraphNode[] = []
  const stepNodes: StepGraphNode[] = []
  const controlEdges: GraphControlEdge[] = []
  const dataEdges: GraphDataEdge[] = []
  const seenDataEdgeIds = new Set<string>()

  let currentTop = 0

  for (const level of sortedLevels) {
    const bucket = levelBuckets.get(level) ?? []
    bucket.sort((a, b) => {
      const orderDiff =
        (declarationOrder.get(a) ?? 0) - (declarationOrder.get(b) ?? 0)
      return orderDiff !== 0 ? orderDiff : compareKeysAscii(a, b)
    })

    let maxHeightInLevel = 0

    for (let col = 0; col < bucket.length; col += 1) {
      const jobKey = bucket[col]!
      const job = spec.jobs[jobKey]!
      const steps = job.steps ?? []
      const stepsBlockHeight =
        steps.length > 0
          ? steps.length * STEP_HEIGHT + (steps.length - 1) * ROW_GAP
          : STEP_HEIGHT
      const jobHeight =
        JOB_PADDING + JOB_HEADER_HEIGHT + stepsBlockHeight + JOB_PADDING

      if (jobHeight > maxHeightInLevel) {
        maxHeightInLevel = jobHeight
      }

      const jobX = col * (jobWidth + COL_GAP)
      const jobY = currentTop
      const jobId = makeJobNodeId(jobKey)
      const validNeeds = (job.needs ?? []).filter((dep) => jobSet.has(dep))
      const validNeedsSet = new Set(validNeeds)

      jobNodes.push({
        id: jobId,
        jobKey,
        level,
        column: col,
        declarationIndex: declarationOrder.get(jobKey) ?? 0,
        x: jobX,
        y: jobY,
        width: jobWidth,
        height: jobHeight,
        runsOn: job.runsOn,
        needs: validNeeds,
        outputs: job.outputs ? Object.keys(job.outputs) : [],
      })

      for (const dep of validNeeds) {
        controlEdges.push({
          id: `edge:needs:${dep}->${jobKey}`,
          kind: 'needs',
          source: makeJobNodeId(dep),
          target: jobId,
          sourceJobKey: dep,
          targetJobKey: jobKey,
        })
      }

      // Job-level data references (if, env, hooks)
      const jobLevelRefs = extractJobOutputRefs({
        if: job.if,
        env: job.env,
        hooks: job.hooks,
      })
      for (const ref of jobLevelRefs) {
        const edgeId = `edge:data:${ref.sourceJobKey}.${ref.outputName}->${jobKey}`
        if (!seenDataEdgeIds.has(edgeId)) {
          seenDataEdgeIds.add(edgeId)
          const isDeclaredDep = validNeedsSet.has(ref.sourceJobKey)
          dataEdges.push({
            id: edgeId,
            kind: 'data',
            source: makeJobNodeId(ref.sourceJobKey),
            target: jobId,
            sourceJobKey: ref.sourceJobKey,
            outputName: ref.outputName,
            targetJobKey: jobKey,
            targetStepKey: null,
            isDeclaredDep,
          })
          if (!isDeclaredDep) {
            diagnostics.push({
              code: 'UNDECLARED_JOB_OUTPUT_REF',
              jobKey,
              message: `Job "${jobKey}" references jobs.${ref.sourceJobKey}.outputs.${ref.outputName} without declaring "${ref.sourceJobKey}" in needs`,
            })
          }
        }
      }

      let previousStepNodeId: string | null = null
      let previousStepKey: string | null = null

      for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
        const step = steps[stepIdx]!
        const { stepKey, isAnonymous } = resolveStepIdentity(step, stepIdx)
        const stepNodeId = makeStepNodeId(jobKey, stepKey)
        const relativeX = JOB_PADDING
        const relativeY =
          JOB_PADDING + JOB_HEADER_HEIGHT + stepIdx * (STEP_HEIGHT + ROW_GAP)

        stepNodes.push({
          id: stepNodeId,
          parentId: jobId,
          jobKey,
          stepKey,
          isAnonymous,
          index: stepIdx,
          label: step.name,
          uses: step.uses,
          x: jobX + relativeX,
          y: jobY + relativeY,
          relativeX,
          relativeY,
          width: STEP_WIDTH,
          height: STEP_HEIGHT,
        })

        if (previousStepNodeId && previousStepKey) {
          controlEdges.push({
            id: `edge:step:${jobKey}:${previousStepKey}->${stepKey}`,
            kind: 'step',
            source: previousStepNodeId,
            target: stepNodeId,
            jobKey,
          })
        }

        const stepRefs = extractJobOutputRefs(step)
        for (const ref of stepRefs) {
          const edgeId = `edge:data:${ref.sourceJobKey}.${ref.outputName}->${jobKey}:${stepKey}`
          if (!seenDataEdgeIds.has(edgeId)) {
            seenDataEdgeIds.add(edgeId)
            const isDeclaredDep = validNeedsSet.has(ref.sourceJobKey)
            dataEdges.push({
              id: edgeId,
              kind: 'data',
              source: makeJobNodeId(ref.sourceJobKey),
              target: stepNodeId,
              sourceJobKey: ref.sourceJobKey,
              outputName: ref.outputName,
              targetJobKey: jobKey,
              targetStepKey: stepKey,
              isDeclaredDep,
            })
            if (!isDeclaredDep) {
              diagnostics.push({
                code: 'UNDECLARED_JOB_OUTPUT_REF',
                jobKey,
                stepKey,
                message: `Step "${stepKey}" in job "${jobKey}" references jobs.${ref.sourceJobKey}.outputs.${ref.outputName} without declaring "${ref.sourceJobKey}" in needs`,
              })
            }
          }
        }

        previousStepNodeId = stepNodeId
        previousStepKey = stepKey
      }
    }

    currentTop += maxHeightInLevel + LEVEL_GAP
  }

  return {
    layoutVersion: GRAPH_LAYOUT_VERSION,
    dimensions: GRAPH_LAYOUT_CONSTANTS,
    workflow: {
      id: makeWorkflowNodeId(workflowKey),
      workflowKey,
      label: spec.name,
    },
    jobs: jobNodes,
    steps: stepNodes,
    controlEdges,
    dataEdges,
    diagnostics,
  }
}
