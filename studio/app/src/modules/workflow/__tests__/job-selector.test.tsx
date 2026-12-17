// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobRun } from '@kb-labs/workflow-contracts'
import { JobSelector } from '../components/shared/JobSelector'

const jobs = [
  { id: 'build', jobName: 'Build', status: 'success', steps: [{}, {}], durationMs: 1200 },
  { id: 'verify', jobName: 'Verify', status: 'failed', steps: [{}], durationMs: 400 },
] as unknown as JobRun[]

describe('JobSelector', () => {
  // case: S-122.6
  it('lets keyboard users choose a real run job and announces its status', async () => {
    const onSelect = vi.fn()
    render(<JobSelector jobs={jobs} selectedJobId="build" onSelect={onSelect} />)
    const user = userEvent.setup()

    const build = screen.getByRole('button', { name: 'Build, success, 2 steps' })
    expect(build.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Verify, failed, 1 steps' })).toBeTruthy()

    await user.tab()
    await user.tab()
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith('verify')
  })

  it('does not render a selector for a single job', () => {
    const { container } = render(<JobSelector jobs={[jobs[0]!]} selectedJobId="build" onSelect={vi.fn()} />)
    expect(container.firstChild).toBeNull()
  })
})
