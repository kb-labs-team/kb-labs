import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchDependentTriggers,
  manifestDeclaresEvents,
  normalizeDependentTriggersResponse,
} from '../dependent-triggers';

describe('dependent-triggers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes Gateway envelope and counts', () => {
    const res = normalizeDependentTriggersResponse({
      ok: true,
      data: {
        count: 1,
        triggers: [
          {
            subscriptionId: 'sub_1',
            name: 'Deploy production',
            event: 'release.promoted',
            enabled: true,
            workflowRef: 'deploy-prod',
          },
        ],
      },
    });

    expect(res.count).toBe(1);
    expect(res.hasEvents).toBe(true);
    expect(res.triggers[0]?.name).toBe('Deploy production');
  });

  it('detects manifests declaring exports.events', () => {
    expect(manifestDeclaresEvents({ exports: { events: [{ type: 'release.promoted' }] } })).toBe(true);
    expect(manifestDeclaresEvents({ exports: { events: [] } })).toBe(false);
    expect(manifestDeclaresEvents({})).toBe(false);
  });

  it('URL-encodes scoped plugin IDs and falls back cleanly on non-OK responses', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { count: 0, triggers: [] } }), { status: 200 }),
    );

    const okRes = await fetchDependentTriggers('prj_demo', '@kb-labs/release');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v1/projects/prj_demo/plugins/%40kb-labs%2Frelease/dependent-triggers',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(okRes.count).toBe(0);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await fetchDependentTriggers('prj_demo', '@kb-labs/release')).toEqual({
      triggers: [],
      count: 0,
      hasEvents: false,
    });
  });
});
