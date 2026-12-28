// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JobRun, StepRun, WorkflowRun } from '@kb-labs/workflow-contracts'
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api'
import { GraphView } from '../components/graph/GraphView'
import { DashboardView } from '../components/dashboard/DashboardView'
import { RunWorkflowModal } from '../components/RunWorkflowModal'
import { MemoryRouter } from 'react-router-dom'

vi.mock('@kb-labs/sdk/studio-canvas', () => ({
  UIGraphCanvas: ({ nodes, onNodeClick }: {
    nodes: Array<{ id: string; data: { stepRun: { name: string } } }>
    onNodeClick?: (nodeId: string) => void
  }) => <div>
    {nodes.map(node => <button key={node.id} onClick={() => onNodeClick?.(node.id)}>{node.data.stepRun.name}</button>)}
  </div>,
}))

const timestamp = '2026-01-01T00:00:00.000Z'

function makeRun(): WorkflowRun {
  const steps: StepRun[] = [
    { id: 'collect', runId: 'run-1', jobId: 'job-1', name: 'Collect report data', index: 0, status: 'success', eventSequence: 1, queuedAt: timestamp, attempt: 0, spec: { name: 'Collect report data', uses: 'builtin:shell' } },
    { id: 'render', runId: 'run-1', jobId: 'job-1', name: 'Render scheduled report', index: 1, status: 'success', eventSequence: 2, queuedAt: timestamp, attempt: 0, spec: { name: 'Render scheduled report', uses: 'builtin:shell' } },
  ]
  const job: JobRun = { id: 'job-1', runId: 'run-1', tenantId: 'default', jobName: 'scheduled-report', status: 'success', eventSequence: 2, runsOn: 'local', queuedAt: timestamp, attempt: 0, hooks: {}, steps }
  return { id: 'run-1', tenantId: 'default', name: 'scheduled-report', version: '1.0.0', status: 'success', eventSequence: 2, createdAt: timestamp, queuedAt: timestamp, trigger: { type: 'manual' }, jobs: [job] }
}

describe('workflow UI interactions', () => {
  afterEach(() => {
    cleanup()
  })

  // case: S-354.7
  it('links failed steps only through their typed activity identifier', () => {
    const run = makeRun()
    const step = run.jobs[0]!.steps[0]!
    run.jobs[0]!.steps = [{ ...step, status: 'failed', outputs: { activityId: 'untrusted' } }]
    const { rerender } = render(<MemoryRouter><DashboardView run={run} events={[]} /></MemoryRouter>)
    expect(screen.getByLabelText('Selected step result').textContent).toContain(step.name)
    expect(screen.queryByRole('link', { name: 'Open activity' })).toBeNull()
    const linked = globalThis.structuredClone(run)
    linked.jobs[0]!.steps[0]!.activityId = 'parent/one'
    rerender(<MemoryRouter><DashboardView run={linked} events={[]} /></MemoryRouter>)
    expect(screen.getByRole('link', { name: 'Open activity' }).getAttribute('href')).toBe('/p/activity?record=parent%2Fone')
  })

  // case: S-021.12
  it('keeps the graph drawer dismissed until a node is deliberately activated again', async () => {
    const { rerender } = render(<GraphView run={makeRun()} events={[]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Collect report data' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('dialog').textContent).toContain('Collect report data')

    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<GraphView run={makeRun()} events={[]} />)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Render scheduled report' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('dialog').textContent).toContain('Render scheduled report')
  })

  // case: S-021.13
  // case: S-021.14
  it('pins a manually selected result while live step state advances, then follows the active step', () => {
    const initial = makeRun()
    initial.status = 'running'
    initial.jobs[0]!.status = 'running'
    initial.jobs[0]!.steps = [
      { ...initial.jobs[0]!.steps[0]!, outputs: { stdout: 'First output' } },
      { ...initial.jobs[0]!.steps[1]!, status: 'queued' },
    ]
    const { rerender } = render(<MemoryRouter><DashboardView run={initial} events={[]} /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /Collect report data/ }))

    const advanced = globalThis.structuredClone(initial)
    advanced.jobs[0]!.steps[1] = { ...advanced.jobs[0]!.steps[1]!, status: 'running' }
    rerender(<MemoryRouter><DashboardView run={advanced} events={[]} /></MemoryRouter>)
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Collect report data')
    expect(screen.getByLabelText('Selected step result').textContent).toContain('First output')

    fireEvent.click(screen.getByRole('button', { name: 'Follow live' }))
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Render scheduled report')
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Waiting for output…')
  })

  // case: S-021.13
  it('shows waiting, live log output, and persisted output as the run advances', () => {
    const running = makeRun()
    running.status = 'running'
    running.jobs[0]!.status = 'running'
    running.jobs[0]!.steps = [
      { ...running.jobs[0]!.steps[0]!, status: 'running' },
      { ...running.jobs[0]!.steps[1]!, status: 'queued' },
    ]
    const { rerender } = render(<MemoryRouter><DashboardView run={running} events={[]} /></MemoryRouter>)
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Waiting for output…')

    const events: WorkflowLogEvent[] = [{
      type: 'log.appended', runId: running.id, jobId: running.jobs[0]!.id, stepId: 'collect',
      timestamp, payload: { stream: 'stdout', message: 'Live report output' },
    }]
    rerender(<MemoryRouter><DashboardView run={running} events={events} /></MemoryRouter>)
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Live report output')

    const finished = globalThis.structuredClone(running)
    finished.status = 'success'
    finished.jobs[0]!.status = 'success'
    finished.jobs[0]!.steps = [
      { ...finished.jobs[0]!.steps[0]!, status: 'success', outputs: { stdout: 'Persisted first output' } },
      { ...finished.jobs[0]!.steps[1]!, status: 'success', outputs: { stdout: 'Final output' } },
    ]
    rerender(<MemoryRouter><DashboardView run={finished} events={events} /></MemoryRouter>)
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Final output')
    expect(screen.getByLabelText('Selected step result').textContent).not.toContain('Live report output')
  })

  // case: S-022.6
  it('marks a launch pending and ignores repeat submits until the accepted request settles', async () => {
    let accept!: () => void
    const request = new Promise<void>(resolve => { accept = resolve })
    const onRun = vi.fn(() => request)
    render(<RunWorkflowModal open workflow={{
      id: 'launch-check', name: 'Launch Check', source: 'standalone',
      inputs: { message: { type: 'string', required: true } },
    }} onClose={vi.fn()} onRun={onRun} />)

    fireEvent.change(screen.getByRole('textbox', { name: /message/i }), { target: { value: 'hello' } })
    const run = screen.getByRole('button', { name: 'Run' })
    fireEvent.click(run)
    fireEvent.click(run)
    expect((await screen.findByRole('button', { name: 'Starting…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun).toHaveBeenCalledWith('launch-check', { message: 'hello' })

    await act(async () => { accept() })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(false))
    expect(onRun).toHaveBeenCalledTimes(1)
  })

  // case: S-022.7
  it('keeps launch inputs after rejection and permits a successful retry', async () => {
    const onRun = vi.fn()
      .mockRejectedValueOnce(new Error('Message rejected by host'))
      .mockResolvedValueOnce(undefined)
    render(<RunWorkflowModal open workflow={{
      id: 'launch-check', name: 'Launch Check', source: 'standalone',
      inputs: { message: { type: 'string', required: true } },
    }} onClose={vi.fn()} onRun={onRun} />)

    const input = screen.getByRole('textbox', { name: /message/i })
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Message rejected by host')
    expect((input as HTMLInputElement).value).toBe('hello')

    fireEvent.change(input, { target: { value: 'corrected' } })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(2))
    expect(onRun.mock.calls.at(-1)).toEqual(['launch-check', { message: 'corrected' }])
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})
