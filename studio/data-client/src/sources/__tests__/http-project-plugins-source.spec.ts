import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../client/http-client';
import { HttpProjectPluginsSource } from '../http-project-plugins-source';

describe('HttpProjectPluginsSource', () => {
  it('installs a project plugin through the UX result route', async () => {
    const client = new HttpClient('/api/v1', 'user-token');
    const fetchUx = vi.spyOn(client, 'fetchUx').mockResolvedValueOnce({ installed: [] });
    const source = new HttpProjectPluginsSource(client);

    await source.installPlugin('project-a', '@kb-labs/commit@2.120.1');

    expect(fetchUx).toHaveBeenCalledWith('/plugins/install', {
      method: 'POST',
      data: { projectId: 'project-a', spec: '@kb-labs/commit@2.120.1' },
    });
  });

  it('updates a project plugin through the UX result route', async () => {
    const client = new HttpClient('/api/v1', 'user-token');
    const fetchUx = vi.spyOn(client, 'fetchUx').mockResolvedValueOnce({ installed: [] });
    const source = new HttpProjectPluginsSource(client);

    await source.updatePlugin('project-a', '@kb-labs/commit');

    expect(fetchUx).toHaveBeenCalledWith('/plugins/update', {
      method: 'POST',
      data: { projectId: 'project-a', packageId: '@kb-labs/commit' },
    });
  });

  it('normalizes host wire payload fields (effective, ownLayer, expectedRevision) on get and patch', async () => {
    const client = new HttpClient('/api/v1', 'user-token');
    const wirePayload = {
      pluginId: '@kb-labs/commit',
      projectId: 'project-a',
      configSection: 'commit',
      scope: 'project' as const,
      schemaMode: 'json-schema' as const,
      schema: { type: 'object', properties: {} },
      ownLayer: { 'llm.temperature': 0.5 },
      effective: { enabled: true, llm: { temperature: 0.3, maxTokens: 5000 } },
      expectedRevision: 'rev-wire-1',
      provenance: {},
      userOverridable: ['llm.temperature'],
    };
    const fetchSpy = vi.spyOn(client, 'fetch')
      .mockResolvedValueOnce(wirePayload)
      .mockResolvedValueOnce({ ...wirePayload, expectedRevision: 'rev-wire-2' });
    const source = new HttpProjectPluginsSource(client);

    const loaded = await source.getPluginSettings('project-a', '@kb-labs/commit', 'project');
    expect(loaded.values).toEqual({ 'llm.temperature': 0.5 });
    expect(loaded.effectiveValues).toEqual({ enabled: true, llm: { temperature: 0.3, maxTokens: 5000 } });
    expect(loaded.revision).toBe('rev-wire-1');

    const patched = await source.patchPluginSettings({
      projectId: 'project-a',
      pluginId: '@kb-labs/commit',
      scope: 'project',
      expectedRevision: 'rev-wire-1',
      set: { 'llm.temperature': 0.6 },
    });
    expect(patched.revision).toBe('rev-wire-2');
    expect(patched.effectiveValues).toEqual({ enabled: true, llm: { temperature: 0.3, maxTokens: 5000 } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
