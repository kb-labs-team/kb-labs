// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { JobRun, StepRun, WorkflowRun } from '@kb-labs/workflow-contracts'
import { GraphView } from '../components/graph/GraphView'
import { buildRunGraph } from '../hooks/use-workflow-graph'

vi.mock('@kb-labs/sdk/studio-canvas', () => ({
  UIGraphCanvas: ({ nodes, onNodeClick }: {
    nodes: Array<{ id: string; data: { stepRun: { name: string } } }>
    onNodeClick?: (nodeId: string) => void
  }) => <>{nodes.map(node => <button key={node.id} onClick={() => onNodeClick?.(node.id)}>{node.data.stepRun.name}</button>)}</>,
  UIGraphHandle: () => null,
}))
vi.mock('../components/graph/StepNode', () => ({ StepNode: () => null }))
vi.mock('../components/pipeline/StepDetailDrawer', () => ({
  StepDetailDrawer: ({ step, open, onClose }: { step: { name: string; status: string } | null; open: boolean; onClose: () => void }) =>
    open && step ? <div role="dialog">{step.name}: {step.status}<button onClick={onClose}>Close</button></div> : null,
}))

const TS = '2026-01-01T00:00:00.000Z'

function makeStep(overrides: Partial<StepRun> & { id: string; jobId: string; runId: string; name: string; status: StepRun['status'] }): StepRun {
  return {
    index: 0,
    eventSequence: 0,
    queuedAt: TS,
    attempt: 0,
    spec: { name: overrides.name, uses: 'builtin:shell' },
    ...overrides,
  }
}

function makeJob(overrides: Partial<JobRun> & { id: string; runId: string; jobName: string; status: JobRun['status']; steps: StepRun[] }): JobRun {
  return {
    tenantId: 'default',
    eventSequence: 0,
    runsOn: 'local',
    queuedAt: TS,
    attempt: 0,
    hooks: {},
    ...overrides,
  }
}

function makeRun(overrides: Partial<WorkflowRun> & { id: string; name: string; status: WorkflowRun['status']; jobs: JobRun[] }): WorkflowRun {
  return {
    tenantId: 'default',
    version: '1.0.0',
    eventSequence: 0,
    createdAt: TS,
    queuedAt: TS,
    trigger: { type: 'manual' },
    ...overrides,
  }
}

function runWithStatus(status: StepRun['status']): WorkflowRun {
  return makeRun({
    id: 'run',
    name: 'report-workflow',
    status: 'running',
    jobs: [
      makeJob({
        id: 'job',
        runId: 'run',
        jobName: 'report',
        status: 'running',
        steps: [makeStep({ id: 'step', jobId: 'job', runId: 'run', name: 'Prepare report', status })],
      }),
    ],
  })
}

describe('Graph live selection', () => {
  it('updates the open step while keeping a dismissed drawer closed', () => {
    const { rerender } = render(<GraphView run={runWithStatus('running')} events={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare report' }))
    expect(screen.getByRole('dialog').textContent).toContain('running')

    rerender(<GraphView run={runWithStatus('success')} events={[]} />)
    expect(screen.getByRole('dialog').textContent).toContain('success')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    rerender(<GraphView run={runWithStatus('success')} events={[]} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders all jobs together in the multi-job run graph by default', () => {
    const multiJobRun = makeRun({
      id: 'run-multi',
      name: 'qa-live-demo',
      status: 'failed',
      jobs: [
        makeJob({ id: 'j1', runId: 'run-multi', jobName: 'prepare', status: 'success', steps: [makeStep({ id: 's1', jobId: 'j1', runId: 'run-multi', name: 'Prepare', status: 'success' })] }),
        makeJob({ id: 'j2', runId: 'run-multi', jobName: 'verify', status: 'failed', steps: [makeStep({ id: 's2', jobId: 'j2', runId: 'run-multi', name: 'Verify', status: 'failed' })] }),
        makeJob({ id: 'j3', runId: 'run-multi', jobName: 'release', status: 'queued', steps: [makeStep({ id: 's3', jobId: 'j3', runId: 'run-multi', name: 'Release', status: 'queued' })] }),
      ],
    })
    render(<GraphView run={multiJobRun} events={[]} />)
    expect(screen.getByRole('button', { name: 'Prepare' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  })
})

describe('buildRunGraph dependencies', () => {
  it('keeps independent jobs disconnected when no needs are declared', () => {
    const parallelRun = makeRun({
      id: 'run-par',
      name: 'parallel-jobs',
      status: 'running',
      jobs: [
        makeJob({ id: 'j1', runId: 'run-par', jobName: 'lint', status: 'running', steps: [makeStep({ id: 's1', jobId: 'j1', runId: 'run-par', name: 'Lint', status: 'running' })] }),
        makeJob({ id: 'j2', runId: 'run-par', jobName: 'test', status: 'running', steps: [makeStep({ id: 's2', jobId: 'j2', runId: 'run-par', name: 'Test', status: 'running' })] }),
      ],
    })
    const graph = buildRunGraph(parallelRun)
    expect(graph.nodes.map((node) => node.id)).toEqual(['step:s1', 'step:s2'])
    expect(graph.edges).toEqual([])
  })

  it('connects jobs strictly from declared needs dependencies', () => {
    const dagRun = makeRun({
      id: 'run-dag',
      name: 'dag-jobs',
      status: 'running',
      jobs: [
        makeJob({ id: 'j1', runId: 'run-dag', jobName: 'build', status: 'success', steps: [makeStep({ id: 's1', jobId: 'j1', runId: 'run-dag', name: 'Build', status: 'success' })] }),
        makeJob({ id: 'j2', runId: 'run-dag', jobName: 'test', status: 'running', needs: ['build'], steps: [makeStep({ id: 's2', jobId: 'j2', runId: 'run-dag', name: 'Test', status: 'running' })] }),
        makeJob({ id: 'j3', runId: 'run-dag', jobName: 'scan', status: 'running', needs: ['build'], steps: [makeStep({ id: 's3', jobId: 'j3', runId: 'run-dag', name: 'Scan', status: 'running' })] }),
      ],
    })
    const graph = buildRunGraph(dagRun)
    expect(graph.edges.map((edge) => [edge.source, edge.target])).toEqual([
      ['step:s1', 'step:s2'],
      ['step:s1', 'step:s3'],
    ])
  })
})
