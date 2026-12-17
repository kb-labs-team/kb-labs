/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useActivityNavigation } from './use-activity-navigation'

// case: S-354.8
it('discards consent and late destinations when switching projects', () => {
  const destination = { external: true, href: 'https://example.test/report', host: 'example.test' }
  const { result, rerender } = renderHook(scope => useActivityNavigation(scope), { initialProps: 'project-a' })
  const openFirstProject = result.current.openDestination
  act(() => openFirstProject(destination))
  expect(result.current.dialog).toBeDefined()
  rerender('project-b')
  expect(result.current.dialog).toBeUndefined()
  act(() => openFirstProject(destination))
  expect(result.current.dialog).toBeUndefined()
})
