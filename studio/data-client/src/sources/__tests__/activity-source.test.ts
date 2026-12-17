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
      baseURL: '', method: 'POST', data: { view: 'history', filters: { source: 'scheduler' } },
    })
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
