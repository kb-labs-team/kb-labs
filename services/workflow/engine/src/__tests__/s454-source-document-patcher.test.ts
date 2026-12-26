import { describe, it, expect } from 'vitest'
import type { WorkflowSpec } from '@kb-labs/workflow-contracts'
import {
  parseWorkflowSource,
  applySourcePatch,
  projectWorkflowGraph,
  GRAPH_LAYOUT_VERSION,
  STEP_WIDTH,
  STEP_HEIGHT,
  JOB_PADDING,
  COL_GAP,
  ROW_GAP,
} from '../authoring/index.js'

const RICH_WORKFLOW_YAML = [
  '# Top-level comment must stay intact',
  'name: "PR Review"',
  'version: "1.0.0"',
  '',
  'description: |',
  '  First line of description',
  '  Second line of description',
  '',
  'target:',
  '  workspaceId: ws-main',
  'on:',
  '  manual: true # allow manual launch',
  '',
  '# Unknown future field should survive untouched',
  'x-future-metadata:',
  '  owner: platform',
  '  tier: \'gold\'',
  '',
  'outputs:',
  '  summary:',
  '    source: ${{ jobs.build.outputs.version }}',
  '',
  'phases:',
  '  verify:',
  '    label: Verify',
  '',
  'jobs:',
  '  build:',
  '    runsOn: sandbox',
  '    timeoutMs: 30000 # thirty seconds',
  '    steps:',
  '      # Compile step comment',
  '      - id: compile',
  '        name: Compile',
  '        run: echo "compiling"',
  '',
  '      - id: test',
  '        name: Run tests',
  '        uses: builtin:shell',
  '        timeoutMs: 60000',
  '        with:',
  '          command: pnpm test',
  '        # keep this comment inside step',
  '        unknownStepField: keep-me',
  '',
].join('\n')

function diffLines(before: string, after: string): number[] {
  const a = before.split('\n')
  const b = after.split('\n')
  const maxLen = Math.max(a.length, b.length)
  const changed: number[] = []
  for (let i = 0; i < maxLen; i += 1) {
    if (a[i] !== b[i]) {
      changed.push(i + 1)
    }
  }
  return changed
}

describe('S-454 SourceDocument lossless YAML patcher', () => {
  it('parses valid workflow YAML with hash, preview, and no errors', () => {
    const parsed = parseWorkflowSource(RICH_WORKFLOW_YAML)
    expect(parsed.parseStatus).toBe('valid')
    expect(parsed.syntaxErrors).toHaveLength(0)
    expect(parsed.unsupportedConstructs).toHaveLength(0)
    expect(parsed.documentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(parsed.rawYaml).toBe(RICH_WORKFLOW_YAML)
    expect(parsed.specPreview).not.toBeNull()
    expect(parsed.specPreview?.name).toBe('PR Review')
    expect(parsed.specPreview?.['x-future-metadata']).toEqual({
      owner: 'platform',
      tier: 'gold',
    })
  })

  it('guarantees byte-identical no-op for empty patches and equal scalar writes', () => {
    const initial = parseWorkflowSource(RICH_WORKFLOW_YAML)

    const empty = applySourcePatch(RICH_WORKFLOW_YAML, [])
    expect(empty.ok).toBe(true)
    if (empty.ok) {
      expect(empty.changed).toBe(false)
      expect(empty.changedRanges).toEqual([])
      expect(empty.rawYaml).toBe(RICH_WORKFLOW_YAML)
      expect(empty.documentHash).toBe(initial.documentHash)
    }

    const sameScalar = applySourcePatch(RICH_WORKFLOW_YAML, [
      { op: 'set_scalar', path: ['jobs', 'build', 'timeoutMs'], value: 30000 },
      { op: 'set_scalar', path: ['name'], value: 'PR Review' },
      { op: 'set_on_manual', enabled: true },
    ])
    expect(sameScalar.ok).toBe(true)
    if (sameScalar.ok) {
      expect(sameScalar.changed).toBe(false)
      expect(sameScalar.changedRanges).toEqual([])
      expect(sameScalar.rawYaml).toBe(RICH_WORKFLOW_YAML)
      expect(sameScalar.documentHash).toBe(initial.documentHash)
    }
  })

  it('edits only the single targeted scalar line while preserving comments, blank lines, quotes, multiline blocks, run shorthand, and unknown fields', () => {
    const result = applySourcePatch(RICH_WORKFLOW_YAML, [
      { op: 'set_scalar', path: ['jobs', 'build', 'timeoutMs'], value: 45000 },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }

    expect(result.changed).toBe(true)
    expect(result.changedRanges).toHaveLength(1)

    const changedLines = diffLines(RICH_WORKFLOW_YAML, result.rawYaml)
    expect(changedLines).toHaveLength(1)
    const editedLine = result.rawYaml.split('\n')[changedLines[0]! - 1]
    expect(editedLine).toBe('    timeoutMs: 45000 # thirty seconds')

    // All preserved constructs remain byte-for-byte intact
    expect(result.rawYaml).toContain('# Top-level comment must stay intact')
    expect(result.rawYaml).toContain('name: "PR Review"')
    expect(result.rawYaml).toContain("  tier: 'gold'")
    expect(result.rawYaml).toContain('description: |\n  First line of description\n  Second line of description')
    expect(result.rawYaml).toContain('run: echo "compiling"')
    expect(result.rawYaml).toContain('x-future-metadata:')
    expect(result.rawYaml).toContain('unknownStepField: keep-me')
    expect(result.rawYaml).toContain('# keep this comment inside step')
    expect(result.rawYaml).not.toMatch(/\bx:\s|\by:\s/)
  })

  it('preserves double and single quoting styles when editing quoted scalars', () => {
    const result = applySourcePatch(RICH_WORKFLOW_YAML, [
      { op: 'set_scalar', path: ['name'], value: 'Updated Review' },
      { op: 'set_scalar', path: ['x-future-metadata', 'tier'], value: 'platinum' },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.rawYaml).toContain('name: "Updated Review"')
    expect(result.rawYaml).toContain("  tier: 'platinum'")
  })

  it('detects anchors, aliases, merge keys, and custom tags and fails closed with UNSAFE_YAML_PATCH_CONSTRUCT', () => {
    const anchorYaml = [
      'defaults: &job_defaults',
      '  runsOn: local',
      '  timeoutMs: 10000',
      'jobs:',
      '  build:',
      '    <<: *job_defaults',
      '    timeoutMs: 20000',
      '    steps:',
      '      - id: s1',
      '        name: Step 1',
      '        run: echo ok',
      '  extra: *job_defaults',
      '  tagged: !custom value',
    ].join('\n')

    const parsed = parseWorkflowSource(anchorYaml)
    expect(parsed.parseStatus).toBe('valid')

    const kinds = new Set(parsed.unsupportedConstructs.map((c) => c.kind))
    expect(kinds.has('anchor')).toBe(true)
    expect(kinds.has('alias')).toBe(true)
    expect(kinds.has('merge_key')).toBe(true)
    expect(kinds.has('custom_tag')).toBe(true)

    // Guard blocks editing an anchored map
    const editAnchor = applySourcePatch(anchorYaml, [
      { op: 'set_scalar', path: ['defaults', 'timeoutMs'], value: 999 },
    ])
    expect(editAnchor.ok).toBe(false)
    if (!editAnchor.ok) {
      expect(editAnchor.code).toBe('UNSAFE_YAML_PATCH_CONSTRUCT')
      expect(editAnchor.line).toBe(1)
    }

    // Guard blocks editing a key inside a map containing a merge key <<
    const editMerged = applySourcePatch(anchorYaml, [
      { op: 'set_scalar', path: ['jobs', 'build', 'timeoutMs'], value: 30000 },
    ])
    expect(editMerged.ok).toBe(false)
    if (!editMerged.ok) {
      expect(editMerged.code).toBe('UNSAFE_YAML_PATCH_CONSTRUCT')
      expect(editMerged.line).toBe(6)
    }

    // Guard blocks editing an alias target
    const editAlias = applySourcePatch(anchorYaml, [
      { op: 'set_scalar', path: ['jobs', 'extra', 'runsOn'], value: 'sandbox' },
    ])
    expect(editAlias.ok).toBe(false)
    if (!editAlias.ok) {
      expect(editAlias.code).toBe('UNSAFE_YAML_PATCH_CONSTRUCT')
    }

    // Guard blocks editing a custom-tagged scalar
    const editTag = applySourcePatch(anchorYaml, [
      { op: 'set_scalar', path: ['jobs', 'tagged'], value: 'other' },
    ])
    expect(editTag.ok).toBe(false)
    if (!editTag.ok) {
      expect(editTag.code).toBe('UNSAFE_YAML_PATCH_CONSTRUCT')
    }
  })

  it('fails closed with SOURCE_YAML_INVALID when YAML syntax is broken', () => {
    const invalidYaml = [
      'name: broken',
      'jobs:',
      '  build: [unterminated',
    ].join('\n')

    const parsed = parseWorkflowSource(invalidYaml)
    expect(parsed.parseStatus).toBe('invalid')
    expect(parsed.syntaxErrors.length).toBeGreaterThan(0)
    expect(parsed.specPreview).toBeNull()

    const patched = applySourcePatch(invalidYaml, [
      { op: 'set_scalar', path: ['name'], value: 'fixed' },
    ])
    expect(patched.ok).toBe(false)
    if (!patched.ok) {
      expect(patched.code).toBe('SOURCE_YAML_INVALID')
      expect(patched.line).toBeGreaterThanOrEqual(1)
    }
  })

  it('supports upsert_step (insert & update), remove_step, reorder_step, set_job_needs, set_job_outputs, set_on_manual, and delete_key', () => {
    const base = [
      'name: multi-op',
      'version: "1.0.0"',
      'on:',
      '  manual: true',
      'jobs:',
      '  plan:',
      '    runsOn: local',
      '    steps:',
      '      - id: init',
      '        name: Init',
      '        run: echo init',
      '  build:',
      '    runsOn: sandbox',
      '    steps:',
      '      - id: first',
      '        name: First',
      '        run: echo 1',
      '',
      '      - id: second',
      '        name: Second',
      '        run: echo 2',
      '',
    ].join('\n')

    // Insert step at index 1
    const inserted = applySourcePatch(base, [
      {
        op: 'upsert_step',
        jobId: 'build',
        index: 1,
        step: { id: 'middle', name: 'Middle', run: 'echo mid' },
      },
    ])
    expect(inserted.ok).toBe(true)
    if (!inserted.ok) {
      return
    }
    const insertedSteps = (
      parseWorkflowSource(inserted.rawYaml).specPreview?.jobs as Record<
        string,
        { steps: Array<{ id: string; name: string }> }
      >
    ).build!.steps
    expect(insertedSteps.map((s) => s.id)).toEqual(['first', 'middle', 'second'])

    // Update existing step by id
    const updated = applySourcePatch(inserted.rawYaml, [
      {
        op: 'upsert_step',
        jobId: 'build',
        step: { id: 'middle', name: 'Middle Renamed', run: 'echo mid2' },
      },
    ])
    expect(updated.ok).toBe(true)
    if (!updated.ok) {
      return
    }
    const updatedSteps = (
      parseWorkflowSource(updated.rawYaml).specPreview?.jobs as Record<
        string,
        { steps: Array<{ id: string; name: string; run: string }> }
      >
    ).build!.steps
    expect(updatedSteps[1]).toEqual({
      id: 'middle',
      name: 'Middle Renamed',
      run: 'echo mid2',
    })

    // Reorder step 2 -> 0
    const reordered = applySourcePatch(updated.rawYaml, [
      { op: 'reorder_step', jobId: 'build', fromIndex: 2, toIndex: 0 },
    ])
    expect(reordered.ok).toBe(true)
    if (!reordered.ok) {
      return
    }
    const reorderedSteps = (
      parseWorkflowSource(reordered.rawYaml).specPreview?.jobs as Record<
        string,
        { steps: Array<{ id: string }> }
      >
    ).build!.steps
    expect(reorderedSteps.map((s) => s.id)).toEqual(['second', 'first', 'middle'])

    // Remove step 1
    const removed = applySourcePatch(reordered.rawYaml, [
      { op: 'remove_step', jobId: 'build', stepIndex: 1 },
    ])
    expect(removed.ok).toBe(true)
    if (!removed.ok) {
      return
    }
    const removedSteps = (
      parseWorkflowSource(removed.rawYaml).specPreview?.jobs as Record<
        string,
        { steps: Array<{ id: string }> }
      >
    ).build!.steps
    expect(removedSteps.map((s) => s.id)).toEqual(['second', 'middle'])

    // Set needs, outputs, disable manual, and delete key
    const wired = applySourcePatch(removed.rawYaml, [
      { op: 'set_job_needs', jobId: 'build', needs: ['plan'] },
      {
        op: 'set_job_outputs',
        jobId: 'build',
        outputs: {
          version: { source: '${{ steps.middle.outputs.version }}' },
          tag: 'latest',
        },
      },
      { op: 'set_on_manual', enabled: false },
      { op: 'delete_key', path: ['jobs', 'plan', 'steps', 0, 'name'] },
    ])
    expect(wired.ok).toBe(true)
    if (!wired.ok) {
      return
    }
    const preview = parseWorkflowSource(wired.rawYaml).specPreview!
    const buildJob = (
      preview.jobs as Record<
        string,
        { needs: string[]; outputs: Record<string, unknown> }
      >
    ).build!
    expect(buildJob.needs).toEqual(['plan'])
    expect(buildJob.outputs).toEqual({
      version: { source: '${{ steps.middle.outputs.version }}' },
      tag: 'latest',
    })
    expect((preview.on as { manual: boolean }).manual).toBe(false)
    const planStep0 = (
      preview.jobs as Record<string, { steps: Array<Record<string, unknown>> }>
    ).plan!.steps[0]!
    expect('name' in planStep0).toBe(false)
  })

  it('supports add_job and remove_job with dangling needs cleanup and last-job protection', () => {
    const base = [
      'name: jobs-ops',
      'version: 1.0.0',
      'on:',
      '  manual: true',
      'jobs:',
      '  plan:',
      '    runsOn: sandbox',
      '    steps:',
      '      - id: s1',
      '        name: Step 1',
      '        uses: builtin:shell',
      '        with:',
      '          command: echo plan',
      '',
    ].join('\n')

    const cannotRemoveOnly = applySourcePatch(base, [
      { op: 'remove_job', jobId: 'plan' },
    ])
    expect(cannotRemoveOnly.ok).toBe(false)

    const added = applySourcePatch(base, [
      {
        op: 'add_job',
        jobId: 'deploy',
        job: {
          runsOn: 'sandbox',
          needs: ['plan'],
          steps: [
            {
              id: 'ship',
              name: 'Ship',
              uses: 'builtin:shell',
              with: { command: 'echo ship' },
            },
          ],
        },
      },
      {
        op: 'add_job',
        jobId: 'verify',
        job: {
          runsOn: 'sandbox',
          needs: ['deploy'],
          steps: [
            {
              id: 'check',
              name: 'Check',
              uses: 'builtin:shell',
              with: { command: 'echo ok' },
            },
          ],
        },
      },
    ])
    expect(added.ok).toBe(true)
    if (!added.ok) {
      return
    }
    const jobsAfterAdd = parseWorkflowSource(added.rawYaml).specPreview?.jobs as Record<
      string,
      { needs?: string[] }
    >
    expect(Object.keys(jobsAfterAdd)).toEqual(['plan', 'deploy', 'verify'])
    expect(jobsAfterAdd.deploy?.needs).toEqual(['plan'])
    expect(jobsAfterAdd.verify?.needs).toEqual(['deploy'])

    const duplicate = applySourcePatch(added.rawYaml, [
      { op: 'add_job', jobId: 'deploy', job: { runsOn: 'sandbox', steps: [] } },
    ])
    expect(duplicate.ok).toBe(false)

    const removed = applySourcePatch(added.rawYaml, [
      { op: 'remove_job', jobId: 'deploy' },
    ])
    expect(removed.ok).toBe(true)
    if (!removed.ok) {
      return
    }
    const jobsAfterRemove = parseWorkflowSource(removed.rawYaml).specPreview?.jobs as Record<
      string,
      { needs?: string[] }
    >
    expect(Object.keys(jobsAfterRemove)).toEqual(['plan', 'verify'])
    expect(jobsAfterRemove.verify?.needs).toBeUndefined()
  })
})

describe('S-454 / S-457 Deterministic two-level DAG layout projection', () => {
  const diamondSpec: WorkflowSpec = {
    name: 'Diamond CI',
    version: '1.0.0',
    on: { manual: true },
    jobs: {
      plan: {
        runsOn: 'local',
        steps: [
          { id: 'analyze', name: 'Analyze', uses: 'builtin:shell' },
          { name: 'Anonymous check', uses: 'builtin:shell' },
        ],
        outputs: {
          scope: { source: '${{ steps.analyze.outputs.scope }}' },
        },
      },
      lint: {
        runsOn: 'sandbox',
        needs: ['plan'],
        steps: [{ id: 'run', name: 'Lint', uses: 'builtin:shell' }],
      },
      build: {
        runsOn: 'sandbox',
        needs: ['plan'],
        steps: [
          {
            id: 'run',
            name: 'Build',
            uses: 'builtin:shell',
            with: { scope: '${{ jobs.plan.outputs.scope }}' },
          },
        ],
        outputs: {
          version: { source: '${{ steps.run.outputs.version }}' },
        },
      },
      deploy: {
        runsOn: 'sandbox',
        needs: ['lint', 'build'],
        steps: [
          {
            id: 'publish',
            name: 'Publish',
            uses: 'builtin:shell',
            with: { version: '${{ jobs.build.outputs.version }}' },
          },
        ],
      },
    },
  }

  it('produces pinned dag-v1 geometry identical across repeated calls and locale changes', () => {
    const first = projectWorkflowGraph(diamondSpec, {
      workflowKey: 'diamond-ci',
      locale: 'en',
    })
    const second = projectWorkflowGraph(diamondSpec, {
      workflowKey: 'diamond-ci',
      locale: 'en',
    })
    const russian = projectWorkflowGraph(diamondSpec, {
      workflowKey: 'diamond-ci',
      locale: 'ru',
    })

    expect(first.layoutVersion).toBe(GRAPH_LAYOUT_VERSION)
    expect(first.layoutVersion).toBe('dag-v1')
    expect(first.dimensions).toEqual({
      STEP_WIDTH,
      STEP_HEIGHT,
      JOB_PADDING,
      JOB_HEADER_HEIGHT: first.dimensions.JOB_HEADER_HEIGHT,
      COL_GAP,
      ROW_GAP,
      LEVEL_GAP: first.dimensions.LEVEL_GAP,
    })

    expect(first).toEqual(second)
    expect(first).toEqual(russian)

    expect(first.workflow.id).toBe('workflow:diamond-ci')

    const byJob = new Map(first.jobs.map((j) => [j.jobKey, j]))
    expect(byJob.get('plan')?.level).toBe(0)
    expect(byJob.get('lint')?.level).toBe(1)
    expect(byJob.get('build')?.level).toBe(1)
    expect(byJob.get('deploy')?.level).toBe(2)

    // Parallel jobs share level y and sit in distinct columns in declaration order
    expect(byJob.get('lint')?.y).toBe(byJob.get('build')?.y)
    expect(byJob.get('lint')?.x).toBeLessThan(byJob.get('build')!.x)

    // Same step ID in parallel jobs yields distinct stable logical IDs
    const stepIds = first.steps.map((s) => s.id)
    expect(stepIds).toContain('step:lint:run')
    expect(stepIds).toContain('step:build:run')
    expect(stepIds).toContain('step:plan:anon:1')

    const anonStep = first.steps.find((s) => s.id === 'step:plan:anon:1')
    expect(anonStep?.isAnonymous).toBe(true)

    // Explicit control edges and data edges
    expect(first.controlEdges.filter((e) => e.kind === 'needs')).toHaveLength(4)
    expect(first.controlEdges.filter((e) => e.kind === 'step')).toHaveLength(1)
    expect(first.dataEdges).toEqual([
      {
        id: 'edge:data:plan.scope->build:run',
        kind: 'data',
        source: 'job:plan',
        target: 'step:build:run',
        sourceJobKey: 'plan',
        outputName: 'scope',
        targetJobKey: 'build',
        targetStepKey: 'run',
        isDeclaredDep: true,
      },
      {
        id: 'edge:data:build.version->deploy:publish',
        kind: 'data',
        source: 'job:build',
        target: 'step:deploy:publish',
        sourceJobKey: 'build',
        outputName: 'version',
        targetJobKey: 'deploy',
        targetStepKey: 'publish',
        isDeclaredDep: true,
      },
    ])
    expect(first.diagnostics).toHaveLength(0)
  })

  it('preserves first job logical step IDs and relative geometry on single-to-multi-job transition', () => {
    const singleJob: WorkflowSpec = {
      name: 'Starter',
      version: '1.0.0',
      on: { manual: true },
      jobs: {
        build: {
          runsOn: 'local',
          steps: [
            { id: 'compile', name: 'Compile', uses: 'builtin:shell' },
            { name: 'Check', uses: 'builtin:shell' },
          ],
        },
      },
    }

    const multiJob: WorkflowSpec = {
      ...singleJob,
      jobs: {
        ...singleJob.jobs,
        deploy: {
          runsOn: 'sandbox',
          needs: ['build'],
          steps: [{ id: 'ship', name: 'Ship', uses: 'builtin:shell' }],
        },
      },
    }

    const before = projectWorkflowGraph(singleJob, { workflowKey: 'starter' })
    const after = projectWorkflowGraph(multiJob, { workflowKey: 'starter' })

    const afterBuildSteps = after.steps.filter((s) => s.jobKey === 'build')
    expect(afterBuildSteps).toEqual(before.steps)
    expect(after.jobs.find((j) => j.jobKey === 'build')).toEqual(before.jobs[0])
  })

  it('reports missing needs, dependency cycles, and undeclared job output references without throwing', () => {
    const invalidDag: WorkflowSpec = {
      name: 'Broken DAG',
      version: '1.0.0',
      on: { manual: true },
      jobs: {
        a: {
          runsOn: 'local',
          needs: ['b', 'ghost'],
          steps: [
            {
              id: 's1',
              name: 'S1',
              uses: 'builtin:shell',
              with: { x: '${{ jobs.c.outputs.foo }}' },
            },
          ],
        },
        b: {
          runsOn: 'local',
          needs: ['a'],
          steps: [{ id: 's1', name: 'S1', uses: 'builtin:shell' }],
        },
        c: {
          runsOn: 'local',
          steps: [{ id: 's1', name: 'S1', uses: 'builtin:shell' }],
        },
      },
    }

    const graph = projectWorkflowGraph(invalidDag, { workflowKey: 'broken' })
    const codes = new Set(graph.diagnostics.map((d) => d.code))
    expect(codes.has('JOB_DEPENDENCY_MISSING')).toBe(true)
    expect(codes.has('JOB_DEPENDENCY_CYCLE')).toBe(true)
    expect(codes.has('UNDECLARED_JOB_OUTPUT_REF')).toBe(true)
    expect(graph.dataEdges[0]?.isDeclaredDep).toBe(false)
  })
})
