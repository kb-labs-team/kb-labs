import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUxSuccessResult, createUxFailureResult } from '@kb-labs/core-platform/ux-result';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { KBPlatform } from '../client.js';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => { vi.clearAllMocks(); fetchMock.mockReset(); });

describe('project Activity client', () => {
  // case: S-354.6
  it('uses the project REST boundary and preserves the snapshot cursor', async () => {
    const snapshot = { records: [], cursor: 'opaque' };
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(createUxSuccessResult(snapshot)) });
    const platform = new KBPlatform({ endpoint: 'http://localhost:4000/', apiKey: 'key' });
    await expect(platform.activity('project one').snapshot({ view: 'history', filters: { source: 'scheduler' } })).resolves.toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:4000/api/v1/projects/project%20one/rest/activity/activity.snapshot',
      expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer key' },
        body: JSON.stringify({ view: 'history', filters: { source: 'scheduler' } }) }),
    );
  });

  // case: S-358.1
  it('sends the caller request key and expected version for a control', async () => {
    const receipt = { id: 'command', status: 'pending' };
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(createUxSuccessResult(receipt)) });
    const platform = new KBPlatform({ endpoint: 'http://localhost:4000', apiKey: 'key' });
    await expect(platform.activity('p').control({ id: 'a', action: 'pause', expectedVersion: 2, requestKey: 'key-1' })).resolves.toEqual(receipt);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:4000/api/v1/projects/p/rest/activity/activity.control',
      expect.objectContaining({ body: JSON.stringify({ id: 'a', action: 'pause', expectedVersion: 2, requestKey: 'key-1' }) }));
  });

  it('pulls owner control commands with the requested page and id', async () => {
    const page = { records: [{ id: 'command', status: 'pending' }], nextPageToken: 'next' };
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(createUxSuccessResult(page)) });
    const platform = new KBPlatform({ endpoint: 'http://localhost:4000', apiKey: 'key' });
    await expect(platform.activity('p').pullControls({ id: 'command', pageSize: 2 })).resolves.toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:4000/api/v1/projects/p/rest/activity/activity.control.pull',
      expect.objectContaining({ body: JSON.stringify({ id: 'command', pageSize: 2 }) }));
  });

  // case: S-355.2
  it('preserves structured failures for conflict recovery', async () => {
    const error = { ...createErrorEnvelope('KB_RUNTIME_UNEXPECTED', { correlationId: 'test', message: 'Already resolved', hint: 'Read the request.' }), code: 'KB_ACTIVITY_CONFLICT' as const };
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, text: async () => JSON.stringify(createUxFailureResult(error)) });
    const platform = new KBPlatform({ endpoint: 'http://localhost:4000', apiKey: 'key' });
    await expect(platform.activity('p').answer({ id: 'r', expectedVersion: 1, answer: 'yes', requestKey: 'k' }))
      .rejects.toMatchObject({ code: 'KB_ACTIVITY_CONFLICT', message: 'Already resolved', hint: 'Read the request.', status: 409 });
  });
});
