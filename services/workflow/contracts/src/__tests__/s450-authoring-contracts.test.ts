import { describe, it, expect } from 'vitest'
import {
  WorkflowSpecSchema,
  WorkflowTriggerSchema,
} from '../schemas'
import type { WorkflowSpec } from '../types'
import {
  CANONICAL_EXPRESSION_NAMESPACES,
  GRAPH_LAYOUT_ALGORITHM,
  AiGraphPatchProposalSchema,
  RedactedSentinelSchema,
  RerunCompatibilityResultSchema,
  SanitizedPinSampleSchema,
  StagedSavePlanSchema,
  isAnonymousStepKey,
  isAnonymousStepNodeId,
  makeAnonymousStepKey,
  makeJobNodeId,
  makeStepNodeId,
  makeWorkflowNodeId,
  validateWorkflowGraph,
} from '../authoring'

function makeSpec(jobs: WorkflowSpec['jobs'], overrides: Partial<WorkflowSpec> = {}): WorkflowSpec {
  return WorkflowSpecSchema.parse({
    name: 'visual-studio-test',
    version: '1.0.0',
    on: { manual: true },
    jobs,
    ...overrides,
  })
}

describe('S-451: WorkflowTriggerSchema explicit manual: false & strictness', () => {
  // case: S-451.4
  it('accepts explicit manual: false', () => {
    expect(WorkflowTriggerSchema.safeParse({ manual: false }).success).toBe(true)

    const parsed = WorkflowSpecSchema.safeParse({
      name: 'event-only-workflow',
      version: '1.0.0',
      on: { manual: false },
      jobs: {
        process: {
          runsOn: 'local',
          steps: [{ id: 'run', name: 'Process', uses: 'builtin:shell', with: { command: 'echo ok' } }],
        },
      },
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.on.manual).toBe(false)
  })

  // case: S-451.3
  it('rejects empty trigger object on: {}', () => {
    const result = WorkflowTriggerSchema.safeParse({})
    expect(result.success).toBe(false)
  })

  // case: S-451.3
  it('rejects unknown keys via .strict()', () => {
    expect(WorkflowTriggerSchema.safeParse({ manual: true, extra: true }).success).toBe(false)
    expect(WorkflowTriggerSchema.safeParse({ manual: false, schedule: '* * * * *' }).success).toBe(false)
    expect(WorkflowTriggerSchema.safeParse({ push: true }).success).toBe(false)
    expect(WorkflowTriggerSchema.safeParse({ pull_request: true }).success).toBe(false)
    expect(WorkflowTriggerSchema.safeParse({ webhook: { path: '/hook' } }).success).toBe(false)
  })
})

describe('S-452: Authoring expression namespaces & Pin Data contract', () => {
  // case: S-452.2
  it('defines canonical expression namespaces without blind trigger.payload alias', () => {
    expect(CANONICAL_EXPRESSION_NAMESPACES).toContain('trigger.data')
    expect(CANONICAL_EXPRESSION_NAMESPACES).toContain('inputs')
    expect(CANONICAL_EXPRESSION_NAMESPACES).toContain('context')
    expect(CANONICAL_EXPRESSION_NAMESPACES).toContain('steps')
    expect(CANONICAL_EXPRESSION_NAMESPACES).toContain('jobs')
    expect(CANONICAL_EXPRESSION_NAMESPACES).not.toContain('trigger.payload')
  })

  // case: S-452.1
  it('validates SanitizedPinSampleSchema defaults and redacted sentinels', () => {
    const sentinel = RedactedSentinelSchema.parse({
      __redacted: true,
      sentinel: '[REDACTED · secret]',
      kind: 'secret',
      originalType: 'string',
    })
    expect(sentinel.sentinel).toBe('[REDACTED · secret]')

    expect(
      RedactedSentinelSchema.safeParse({
        __redacted: true,
        sentinel: '[REDACTED · raw]',
        kind: 'secret',
        originalType: 'string',
      }).success,
    ).toBe(false)

    const sample = SanitizedPinSampleSchema.parse({
      sampleId: 'smp_1',
      tenantId: 'tenant_a',
      projectId: 'proj_a',
      ownerId: 'user_1',
      sourceKind: 'delivery',
      sourceId: 'sub_1',
      payload: {
        repo: 'kb-labs/kb-labs',
        token: sentinel,
      },
      redactedFieldCount: 1,
      byteLength: 128,
      maxDepth: 2,
      createdAt: '2026-12-26T00:00:00.000Z',
    })
    expect(sample.scope).toBe('private')
    expect(sample.ttl).toBe('session')
    expect(sample.truncated).toBe(false)
    expect(sample.isFixture).toBe(false)

    expect(
      SanitizedPinSampleSchema.safeParse({
        ...sample,
        ttl: '30d',
      }).success,
    ).toBe(false)
    expect(
      SanitizedPinSampleSchema.safeParse({
        ...sample,
        scope: 'public',
      }).success,
    ).toBe(false)
  })

  // case: S-452.5
  it('rejects cross-job steps.<id>.outputs.* references', () => {
    const spec = makeSpec({
      build: {
        runsOn: 'sandbox',
        steps: [{ id: 'compile', name: 'Compile', run: 'echo 1.0.0' }],
      },
      deploy: {
        needs: ['build'],
        runsOn: 'sandbox',
        steps: [
          {
            id: 'publish',
            name: 'Publish',
            uses: 'plugin:publisher/release',
            with: { version: '${{ steps.compile.outputs.version }}' },
          },
        ],
      },
    })

    const issues = validateWorkflowGraph(spec)
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UNDECLARED_CROSS_JOB_STEP_REF',
          severity: 'error',
          jobKey: 'deploy',
          stepKey: 'publish',
          fieldPath: 'with.version',
        }),
      ]),
    )
  })

  // case: S-452.5
  it('rejects forward, self, and unknown step output references within the same job', () => {
    const spec = makeSpec({
      build: {
        runsOn: 'local',
        steps: [
          {
            id: 'first',
            name: 'First',
            uses: 'plugin:tool/a',
            if: '${{ steps.second.outputs.ready == true }}',
            env: {
              SELF_REF: '${{ steps.first.outputs.value }}',
              MISSING_REF: '${{ steps.ghost.outputs.value }}',
              QUOTED: "${{ 'steps.later.outputs.ignored' }}",
            },
          },
          {
            id: 'second',
            name: 'Second',
            run: 'echo ok',
            with: { nested: { fromFirst: '${{ steps.first.outputs.out }}' } },
          },
        ],
      },
    })

    const issues = validateWorkflowGraph(spec)
    const orderIssues = issues.filter((i) => i.code === 'INVALID_STEP_ORDER_REF')
    expect(orderIssues).toHaveLength(3)
    expect(orderIssues.map((i) => i.fieldPath).sort()).toEqual([
      'env.MISSING_REF',
      'env.SELF_REF',
      'if',
    ])
  })
})

describe('S-453: builtin:wait-event and builtin:gate static validation', () => {
  // case: S-453.3
  it('rejects builtin:wait-event when correlationKey is missing or blank', () => {
    const spec = makeSpec({
      ci: {
        runsOn: 'local',
        steps: [
          {
            id: 'wait_missing',
            name: 'Wait Missing',
            uses: 'builtin:wait-event',
            with: { event: 'ci.check.completed', timeoutMs: 60_000 },
          },
          {
            id: 'wait_blank',
            name: 'Wait Blank',
            uses: 'builtin:wait-event',
            with: { event: 'ci.check.completed', correlationKey: '   ', timeoutMs: 60_000 },
          },
          {
            id: 'wait_ok',
            name: 'Wait Valid',
            uses: 'builtin:wait-event',
            with: {
              event: 'ci.check.completed',
              correlationKey: '${{ trigger.data.head_sha }}',
              timeoutMs: 60_000,
            },
          },
        ],
      },
    })

    const issues = validateWorkflowGraph(spec)
    const waitIssues = issues.filter((i) => i.code === 'WAIT_EVENT_MISSING_CORRELATION_KEY')
    expect(waitIssues).toHaveLength(2)
    expect(waitIssues.map((i) => i.stepKey)).toEqual(['wait_missing', 'wait_blank'])
  })

  // case: S-453.2
  it('validates builtin:gate routes against earlier steps, later steps, and existing jobs', () => {
    const validSpec = makeSpec({
      prepare: {
        runsOn: 'local',
        steps: [{ id: 'init', name: 'Init', run: 'echo init' }],
      },
      review: {
        needs: ['prepare'],
        runsOn: 'local',
        steps: [
          { id: 'draft', name: 'Draft', run: 'echo draft' },
          {
            id: 'check',
            name: 'Check',
            uses: 'builtin:gate',
            with: {
              decision: 'steps.draft.outputs.status',
              maxIterations: 3,
              routes: {
                ok: 'continue',
                stop: 'fail',
                retry_step: { restartFrom: 'draft' },
                retry_job: { restartFrom: 'prepare' },
                jump_end: { skipTo: 'finalize' },
              },
            },
          },
          { id: 'optional', name: 'Optional', run: 'echo optional' },
          { id: 'finalize', name: 'Finalize', run: 'echo finalize' },
        ],
      },
    })

    expect(validateWorkflowGraph(validSpec)).toEqual([])

    const invalidSpec = makeSpec({
      review: {
        runsOn: 'local',
        steps: [
          { id: 'draft', name: 'Draft', run: 'echo draft' },
          {
            id: 'check',
            name: 'Check',
            uses: 'builtin:gate',
            with: {
              decision: 'steps.future.outputs.status',
              routes: {
                bad_restart_forward: { restartFrom: 'after' },
                bad_restart_self: { restartFrom: 'check' },
                bad_restart_missing: { restartFrom: 'nonexistent' },
                bad_skip_backward: { skipTo: 'draft' },
                bad_skip_self: { skipTo: 'check' },
                bad_skip_missing: { skipTo: 'ghost' },
                bad_shape: { unknownAction: true },
              },
            },
          },
          { id: 'after', name: 'After', run: 'echo after' },
        ],
      },
    })

    const issues = validateWorkflowGraph(invalidSpec)
    const gateIssues = issues.filter((i) => i.code === 'GATE_INVALID_ROUTE')
    expect(gateIssues).toHaveLength(7)
    expect(issues.some((i) => i.code === 'INVALID_STEP_ORDER_REF' && i.fieldPath === 'with.decision')).toBe(true)
  })
})

describe('S-457: Multi-job diamond DAG, job outputs & stable logical identity', () => {
  // case: S-457.1
  it('accepts a diamond DAG with repeated step IDs across different jobs', () => {
    const spec = makeSpec({
      plan: {
        runsOn: 'local',
        steps: [{ id: 'prepare', name: 'Prepare', run: 'echo plan' }],
        outputs: { target: { source: '${{ steps.prepare.outputs.target }}' } },
      },
      lint: {
        needs: ['plan'],
        runsOn: 'sandbox',
        steps: [
          {
            id: 'run',
            name: 'Lint',
            run: 'pnpm lint',
            with: { target: '${{ jobs.plan.outputs.target }}' },
          },
        ],
        outputs: { ok: '${{ steps.run.outputs.ok }}' },
      },
      build: {
        needs: ['plan'],
        runsOn: 'sandbox',
        steps: [
          {
            id: 'run',
            name: 'Build',
            run: 'pnpm build',
            with: { target: '${{ jobs.plan.outputs.target }}' },
          },
        ],
        outputs: { version: { source: '${{ steps.run.outputs.version }}' } },
      },
      deploy: {
        needs: ['lint', 'build'],
        runsOn: 'sandbox',
        if: '${{ jobs.lint.outputs.ok == true }}',
        steps: [
          {
            id: 'publish',
            name: 'Publish',
            uses: 'plugin:publisher/release',
            with: { version: '${{ jobs.build.outputs.version }}' },
          },
        ],
      },
    })

    expect(validateWorkflowGraph(spec)).toEqual([])
  })

  // case: S-457.2
  it('detects dependency cycles, missing dependencies, and duplicate step IDs inside one job', () => {
    const spec = makeSpec({
      a: {
        needs: ['b', 'ghost'],
        runsOn: 'local',
        steps: [
          { id: 'dup', name: 'Dup 1', run: 'echo 1' },
          { id: 'dup', name: 'Dup 2', run: 'echo 2' },
        ],
      },
      b: {
        needs: ['a'],
        runsOn: 'local',
        steps: [{ id: 'step_b', name: 'B', run: 'echo b' }],
      },
      self: {
        needs: ['self'],
        runsOn: 'local',
        steps: [{ id: 'step_s', name: 'Self', run: 'echo s' }],
      },
    })

    const issues = validateWorkflowGraph(spec)
    expect(issues.some((i) => i.code === 'DAG_MISSING_DEPENDENCY' && i.jobKey === 'a')).toBe(true)
    expect(issues.filter((i) => i.code === 'DAG_CYCLE').length).toBeGreaterThanOrEqual(2)
    expect(
      issues.some(
        (i) =>
          i.code === 'DUPLICATE_STEP_ID' &&
          i.jobKey === 'a' &&
          i.stepKey === 'dup',
      ),
    ).toBe(true)
  })

  // case: S-457.2
  it('rejects undeclared job dependencies (including transitive) and undeclared job outputs', () => {
    const spec = makeSpec({
      plan: {
        runsOn: 'local',
        steps: [{ id: 'p', name: 'Plan', run: 'echo p' }],
        outputs: { env: { source: '${{ steps.p.outputs.env }}' } },
      },
      build: {
        needs: ['plan'],
        runsOn: 'sandbox',
        steps: [{ id: 'compile', name: 'Compile', run: 'echo c' }],
        outputs: { version: { source: '${{ steps.compile.outputs.version }}' } },
      },
      deploy: {
        needs: ['build'],
        runsOn: 'sandbox',
        steps: [
          {
            id: 'publish',
            name: 'Publish',
            uses: 'plugin:publisher/release',
            with: {
              env: '${{ jobs.plan.outputs.env }}',
              missingOut: '${{ jobs.build.outputs.checksum }}',
            },
          },
        ],
      },
    })

    const issues = validateWorkflowGraph(spec)
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UNDECLARED_JOB_DEPENDENCY',
          jobKey: 'deploy',
          stepKey: 'publish',
          fieldPath: 'with.env',
        }),
        expect.objectContaining({
          code: 'UNDECLARED_JOB_OUTPUT',
          jobKey: 'deploy',
          stepKey: 'publish',
          fieldPath: 'with.missingOut',
        }),
      ]),
    )
  })

  // case: S-457.5
  it('produces stable logical node IDs independent of run IDs, indexes, and job count', () => {
    expect(GRAPH_LAYOUT_ALGORITHM).toBe('dag-v1')
    expect(makeWorkflowNodeId('pr-review')).toBe('workflow:pr-review')

    const singleJobStepId = makeStepNodeId('build', 'compile')
    const multiJobStepId = makeStepNodeId('build', 'compile')
    expect(makeJobNodeId('build')).toBe('job:build')
    expect(singleJobStepId).toBe('step:build:compile')
    expect(multiJobStepId).toBe(singleJobStepId)

    const anonKey = makeAnonymousStepKey('local-1')
    expect(isAnonymousStepKey(anonKey)).toBe(true)
    expect(isAnonymousStepKey('compile')).toBe(false)
    expect(makeAnonymousStepKey(anonKey)).toBe(anonKey)

    const anonNodeId = makeStepNodeId('build', anonKey)
    expect(isAnonymousStepNodeId(anonNodeId)).toBe(true)
    expect(isAnonymousStepNodeId(singleJobStepId)).toBe(false)
    expect(isAnonymousStepNodeId('job:build')).toBe(false)
  })

  // case: S-457.1
  it('validates StagedSavePlanSchema, AiGraphPatchProposalSchema, and RerunCompatibilityResultSchema', () => {
    const plan = StagedSavePlanSchema.parse({
      planId: 'plan_1',
      projectId: 'proj_1',
      workflowKey: 'ci.yaml',
      baseDocumentHash: 'sha256:base',
      targetDocumentHash: 'sha256:next',
      status: 'staged',
      steps: [
        { id: 's1', kind: 'yaml', entityId: 'ci.yaml', status: 'succeeded' },
        { id: 's2', kind: 'activate', entityId: 'sub_1', status: 'pending' },
      ],
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    })
    expect(plan.status).toBe('staged')

    const proposal = AiGraphPatchProposalSchema.parse({
      proposalId: 'prop_1',
      projectId: 'proj_1',
      workflowKey: 'ci.yaml',
      sourceRevision: 'a81c92e',
      baseDocumentHash: 'sha256:base',
      proposalDigest: 'sha256:digest',
      status: 'pending',
      operations: [
        {
          opId: 'op_1',
          kind: 'add_step',
          targetNodeId: 'step:build:scan',
          summary: 'Add security scan step',
        },
      ],
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    })
    expect(proposal.acceptedOpIds).toEqual([])
    expect(proposal.operations[0]?.dependsOnOpIds).toEqual([])

    const rerun = RerunCompatibilityResultSchema.parse({
      mode: 'rerun_from_here',
      compatible: true,
      targetJobId: 'deploy',
      targetStepId: 'publish',
      reusableJobIds: ['plan', 'build'],
      invalidatedJobIds: ['deploy'],
      reusableStepIds: ['step:plan:prepare', 'step:build:run'],
      invalidatedStepIds: ['step:deploy:publish'],
      reasons: [],
      checkedChecks: {
        upstreamDependencies: true,
        inputsMatch: true,
        pluginVersionsMatch: true,
        artifactIntegrityMatch: true,
        executionScopeMatch: true,
        authorizationValid: true,
      },
    })
    expect(rerun.mode).toBe('rerun_from_here')
  })
})
