import { describe, expect, it, vi } from 'vitest'
import { requestReferences, resolveActivityHref } from './request-reference'

describe('Activity request navigation', () => {
  const reference = { label: 'Open session', entityRef: { kind: 'agent-session', id: 'one' } }
  // case: S-369.14
  it('reads only the requested parent and preserves the authorized query string', async () => {
    const read = vi.fn(async () => ({
      record: {
        recordType: 'activity' as const, id: 'run', schemaVersion: 1 as const, owner: 'plugin', source: 'plugin',
        rootId: 'run', title: 'Run', status: 'completed' as const, version: 2, startedAt: '', updatedAt: '',
        supportedActions: [], references: [reference],
      }, actions: [],
    }))
    const resolve = vi.fn(async () => ({ available: true, href: '/p/agent?session=one', reference }))
    expect(await requestReferences({ read }, 'run')).toEqual([reference])
    expect(read).toHaveBeenCalledExactlyOnceWith('run')
    expect(await resolveActivityHref({ resolve }, reference, 'https://studio.test')).toMatchObject({ external: false, href: 'https://studio.test/p/agent?session=one' })
    expect(resolve).toHaveBeenCalledExactlyOnceWith(reference)
  })

  // case: S-369.14
  it.each(['javascript:void(0)', 'data:text/plain,hello', 'https://user@studio.test', 'https://a:b@outside.test', undefined])(
    'does not follow unsafe or unavailable destinations (%s)', async href => {
      const resolve = async () => ({ available: Boolean(href), href, reference })
      await expect(resolveActivityHref({ resolve }, reference, 'https://studio.test')).rejects.toThrow(/unavailable/)
    },
  )
})

describe('External Activity references (S-354.8)', () => {
  const reference = { label: 'Report', entityRef: { kind: 'report', id: 'one' } }
  it.each(['https://EXAMPLE.test:443/a/../chat', '//EXAMPLE.test/chat', 'http://example.test/chat', 'https://пример.рф/chat'])(
    'requires approval for the canonical destination %s', async href => {
      const resolve = async () => ({ available: true, href, reference })
      const url = new URL(href, 'https://studio.test')
      expect(await resolveActivityHref({ resolve }, reference, 'https://studio.test'))
        .toEqual({ external: true, host: url.host, href: url.href })
    })
  it('rejects a denied reference even with a destination', async () => {
    const resolve = async () => ({ available: false, href: 'https://example.test', reference })
    await expect(resolveActivityHref({ resolve }, reference, 'https://studio.test')).rejects.toThrow(/unavailable/)
  })
})
