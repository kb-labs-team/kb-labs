import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { ActivityContext, IServiceTransport } from '@kb-labs/core-platform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSurfaceActivityService, verifyActivityReferenceRequest, expandActivityReferenceHref } from './activity.js';

const context: ActivityContext = {
  tenantId: 'tenant', projectId: 'project', actorId: 'publisher', actorType: 'machine',
  permissions: ['activity.read', 'activity.publish', 'notes.read'],
};
const manifests = [{ projectApi: { serviceId: 'notes' }, activityReferences: [{ kind: 'note', permission: 'notes:read' }] }];

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Activity reference resolution', () => {
  it('dispatches only registered, authorized references to the scoped service', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'reference-test-secret');
    const resolveProjectService = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:1234' }));
    const transport: IServiceTransport = {
      resolveProjectService, connectionInfo: () => undefined, call: vi.fn(), stream: vi.fn(),
    };
    const fetch = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.href).toBe('http://127.0.0.1:1234/api/v1/activity/references/resolve');
      const body: unknown = JSON.parse(String(init.body));
      const headers = init.headers as Record<string, string>;
      expect(verifyActivityReferenceRequest(headers, body, 'project', 'notes:read')).toBeDefined();
      expect(verifyActivityReferenceRequest(headers, body, 'other', 'notes:read')).toBeUndefined();
      expect(verifyActivityReferenceRequest(headers, body, 'project', 'notes:write')).toBeUndefined();
      expect(verifyActivityReferenceRequest(headers, { ...body as object, context: {} }, 'project', 'notes:read')).toBeUndefined();
      return new Response(JSON.stringify({ ok: true, data: { available: true, href: '/p/notes/note-1' } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const service = await createSurfaceActivityService({ docs: new InMemoryDocumentDatabase(), transport, manifests });
    const input = { reference: { label: 'Note', entityRef: { kind: 'note', id: 'note-1' } } };
    expect(await service.execute(context, 'activity.reference.resolve', input)).toMatchObject({
      available: true, href: '/p/notes/note-1',
    });
    expect(resolveProjectService).toHaveBeenCalledWith('project', 'notes');
    fetch.mockClear();
    expect(await service.execute({ ...context, permissions: ['activity.read'] }, 'activity.reference.resolve', input))
      .toMatchObject({ available: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  // case: S-361.7
  it('delegates plugin references to the project REST owner for authorization', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'reference-test-secret');
    const resolveProjectService = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:1234' }));
    const transport: IServiceTransport = {
      resolveProjectService, connectionInfo: () => undefined, call: vi.fn(), stream: vi.fn(),
    };
    vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
      const body: unknown = JSON.parse(String(init.body));
      const headers = init.headers as Record<string, string>;
      expect(verifyActivityReferenceRequest(headers, body, 'project', 'agents:read')).toBeDefined();
      return new Response(JSON.stringify({ ok: true, data: { available: true, href: '/p/agent?session=session-1' } }));
    }));
    const service = await createSurfaceActivityService({ docs: new InMemoryDocumentDatabase(), transport });
    const result = await service.execute({ ...context, permissions: [...context.permissions!, 'agents.read'] },
      'activity.reference.resolve', { reference: { label: 'Session', entityRef: { kind: 'agent-session', id: 'session-1' } } });
    expect(result).toMatchObject({ available: true, href: '/p/agent?session=session-1' });
    expect(resolveProjectService).toHaveBeenCalledWith('project', 'rest');
  });

  it('checks activity references within the caller project', async () => {
    const service = await createSurfaceActivityService({ docs: new InMemoryDocumentDatabase() });
    const root = await service.execute(context, 'activity.create', { source: 'test', title: 'Root', requestKey: 'root' });
    const input = { reference: { label: 'Root', entityRef: { kind: 'activity', id: root.id } } };
    expect(await service.execute(context, 'activity.reference.resolve', input)).toMatchObject({
      available: true, href: '/p/activity?activityId=' + root.id,
    });
    await expect(service.execute({ ...context, projectId: 'other' }, 'activity.reference.resolve', input))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // case: S-354.8
  it('expands only safe static-origin HTTP(S) templates', () => {
    expect(expandActivityReferenceHref('https://business.example/items/{id}?view=full#details', 'note-1'))
      .toBe('https://business.example/items/note-1?view=full#details');
    for (const template of [
      'javascript:alert({id})', '//business.example/{id}', 'https://{id}.example/item',
      'https://user:pass@business.example/{id}', 'https://business.example\\evil/{id}',
    ]) { expect(expandActivityReferenceHref(template, 'note-1')).toBeUndefined(); }
  });

  // case: S-354.8
  it('returns authorized external manifest links without fetching the destination', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'reference-test-secret');
    const fetch = vi.fn(async (_url: URL) => new Response(JSON.stringify({
      ok: true, data: { available: true, href: 'https://business.example/items/note-1?view=full#details' },
    })));
    vi.stubGlobal('fetch', fetch);
    const transport: IServiceTransport = {
      resolveProjectService: async () => ({ baseUrl: 'http://127.0.0.1:1234' }),
      connectionInfo: () => undefined, call: vi.fn(), stream: vi.fn(),
    };
    const service = await createSurfaceActivityService({ docs: new InMemoryDocumentDatabase(), transport, manifests });
    const input = { reference: { label: 'Note', entityRef: { kind: 'note', id: 'note-1' } } };
    expect(await service.execute(context, 'activity.reference.resolve', input)).toMatchObject({
      available: true, href: 'https://business.example/items/note-1?view=full#details',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('127.0.0.1');
    expect(await service.execute({ ...context, permissions: ['activity.read'] }, 'activity.reference.resolve', input))
      .toMatchObject({ available: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects unsafe service destinations and returned links', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'reference-test-secret');
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      ok: true, data: { available: true, href: '//untrusted.example' },
    })));
    vi.stubGlobal('fetch', fetch);
    const transport: IServiceTransport = {
      resolveProjectService: async () => ({ baseUrl: 'http://127.0.0.1:1234' }),
      connectionInfo: () => undefined, call: vi.fn(), stream: vi.fn(),
    };
    const service = await createSurfaceActivityService({ docs: new InMemoryDocumentDatabase(), transport, manifests });
    expect(await service.execute(context, 'activity.reference.resolve', {
      reference: { label: 'Note', entityRef: { kind: 'note', id: 'note-1' } },
    })).toMatchObject({ available: false });
  });
});
