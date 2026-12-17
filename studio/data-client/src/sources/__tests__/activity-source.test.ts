import { describe, expect, it, vi } from 'vitest'
import { HttpClient } from '../../client/http-client'
import { HttpActivitySource } from '../activity-source'

describe('HttpActivitySource', () => {
  // case: S-354.6
  it('uses the selected project REST route for the shared snapshot operation', async () => {
    const client = new HttpClient()
    const result = { records: [], cursor: 'opaque' }
    const fetch = vi.spyOn(client, 'fetch').mockResolvedValue(result)
    const source = new HttpActivitySource(client, 'project one')
    await expect(source.snapshot({ view: 'history', filters: { source: 'scheduler' } })).resolves.toEqual(result)
    expect(fetch).toHaveBeenCalledWith('/api/v1/projects/project%20one/rest/activity/activity.snapshot', {
      xsrfCookieName: 'kb_csrf', xsrfHeaderName: 'X-CSRF-Token',
      baseURL: '', method: 'POST', data: { view: 'history', filters: { source: 'scheduler' } },
    })
  })

  // case: S-369.10
  it('uses Axios same-origin CSRF protection for permission checks and answers', async () => {
    const client = new HttpClient('https://external.example/api/v1')
    const fetch = vi.spyOn(client, 'fetch').mockResolvedValue({})
    const source = new HttpActivitySource(client, 'project')
    await source.read('request')
    await source.answer({ id: 'request', expectedVersion: 1, answer: 'approve', requestKey: 'answer' })
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [path, options] of fetch.mock.calls) {
      expect(path).toMatch(/^\/api\/v1\/projects\/project\/rest\/activity\//)
      expect(options).toMatchObject({
        method: 'POST', baseURL: '', xsrfCookieName: 'kb_csrf', xsrfHeaderName: 'X-CSRF-Token',
      })
      // Axios defaults to same-origin. True would also send tokens cross-origin.
      expect(options?.withXSRFToken).toBeUndefined()
    }
  })

  // case: S-357.1
  it('does not send requests without a selected project', async () => {
    const client = new HttpClient()
    const fetch = vi.spyOn(client, 'fetch')
    const source = new HttpActivitySource(client)
    await expect(source.snapshot({ view: 'live' })).rejects.toThrow('Select a project')
    expect(fetch).not.toHaveBeenCalled()
  })
})
