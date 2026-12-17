import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../client/http-client';
import { HttpProjectsSource } from '../http-projects-source';

describe('HttpProjectsSource project management', () => {
  // case: S-124.16
  it('posts the new name to the selected project', async () => {
    const client = new HttpClient('/api/v1');
    const fetch = vi.spyOn(client, 'fetch').mockResolvedValueOnce(undefined);
    await new HttpProjectsSource(client).manageProject('project/a', { type: 'rename', name: 'new-name' });
    expect(fetch).toHaveBeenCalledWith('/project-management/project%2Fa/rename', {
      method: 'POST',
      data: { name: 'new-name' },
    });
  });

  // case: S-124.17
  it.each(['start', 'restart'] as const)('posts %s for the selected project', async (type) => {
    const client = new HttpClient('/api/v1');
    const fetch = vi.spyOn(client, 'fetch').mockResolvedValueOnce(undefined);
    await new HttpProjectsSource(client).manageProject('project-a', { type });
    expect(fetch).toHaveBeenCalledWith(`/project-management/project-a/${type}`, { method: 'POST' });
  });
});
