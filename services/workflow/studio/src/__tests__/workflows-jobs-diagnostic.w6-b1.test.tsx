// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobStatusInfo } from '@kb-labs/workflow-contracts'

const state = vi.hoisted(() => ({
  useData: vi.fn(),
  error: 'Registry upload failed after retries. Request ID: req-123. ' + 'request-context-'.repeat(30),
}))

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>()
  return {
    ...actual,
    useData: state.useData,
    useProjectScope: () => 'project-a',
    useFormatters: () => ({
      locale: 'en',
      formatDate: (value?: string | number | Date | null) => value ? String(value) : '—',
      formatRelativeTime: (value?: string | number | Date | null) => value ? String(value) : '—',
      formatNumber: (value: number) => String(value),
      compareText: (a: string, b: string) => a.localeCompare(b),
    }),
    usePluginI18n: () => ({ locale: 'en', t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key }),
  }
})

import WorkflowsJobs from '../pages/WorkflowsJobs.js'

describe('WorkflowsJobs diagnostic details', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    state.useData.mockReturnValue({
      data: { jobs: [{
        id: 'job-1234567890abcdef', type: 'release:publish', status: 'failed',
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:01:00.000Z',
        finishedAt: '2026-01-01T00:02:30.000Z', attempt: 2, maxRetries: 4, error: state.error,
      } satisfies JobStatusInfo] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  // case: S-352.8
  it('opens the actual jobs component detail drawer with full identity, attempts and diagnostic text', () => {
    render(<WorkflowsJobs />)
    fireEvent.click(screen.getByRole('button', { name: 'release:publish' }))

    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('job-1234567890abcdef')
    expect(dialog.textContent).toContain('2 / 4')
    expect(dialog.textContent).toContain('Request ID: req-123')
    expect(dialog.textContent).toContain('request-context-'.repeat(30))
  })
})
