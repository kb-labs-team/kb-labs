// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { WorkflowRun } from '@kb-labs/workflow-contracts'
import { GraphView } from '../components/graph/GraphView'

vi.mock('reactflow', () => ({
  default: ({ nodes, onNodeClick, children }: {
    nodes: Array<{ id: string; data: { stepRun: { name: string } } }>
    onNodeClick: (event: unknown, node: { id: string }) => void
    children: ReactNode
  }) => <>{nodes.map(node => <button key={node.id} onClick={() => onNodeClick({}, node)}>{node.data.stepRun.name}</button>)}{children}</>,
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Controls: () => null,
}))
vi.mock('../components/graph/StepNode', () => ({ StepNode: () => null }))
vi.mock('../components/graph/WorkflowEdge', () => ({ WorkflowEdge: () => null }))
vi.mock('../components/pipeline/StepDetailDrawer', () => ({
  StepDetailDrawer: ({ step, open, onClose }: { step: { name: string; status: string } | null; open: boolean; onClose: () => void }) =>
    open && step ? <div role="dialog">{step.name}: {step.status}<button onClick={onClose}>Close</button></div> : null,
}))

function runWithStatus(status: string): WorkflowRun {
  return {
    id: 'run',
    jobs: [{ id: 'job', jobName: 'report', steps: [{ id: 'step', jobId: 'job', name: 'Prepare report', status, spec: {} }] }],
  } as unknown as WorkflowRun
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
})
