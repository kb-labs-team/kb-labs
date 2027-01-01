import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from './inmemory/index.js';
import { ActivityHost, issueActivityScope } from './activity-host.js';
import type { ActivityRecord } from './activity.js';

const scope = (pluginId: string, permissions: ('activity.read' | 'activity.publish' | 'activity.update')[], readSources?: string[], parentId?: string) =>
  issueActivityScope({ tenantId: 'tenant', projectId: 'project', pluginId, permissions, readSources, parentId });

describe('host-scoped plugin Activity', () => {
  it('binds source and owner, restricts reads and writes, and supports explicit source grants', async () => {
    const host = new ActivityHost(new InMemoryDocumentDatabase());
    const writer = scope('publisher', ['activity.publish', 'activity.update', 'activity.read']);
    const record = await host.call(writer, 'activity.create', { title: 'Run', source: 'forged', requestKey: 'one' }) as ActivityRecord;
    expect(record.source).toBe('publisher');
    expect(record.owner).toBe('publisher');
    const reader = scope('other', ['activity.read', 'activity.update']);
    await expect(host.call(reader, 'activity.read', { id: record.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(host.call(reader, 'activity.update', { id: record.id, expectedVersion: record.version, patch: { title: 'Changed' }, requestKey: 'two' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const allowed = scope('other', ['activity.read', 'activity.update'], ['publisher']);
    expect(await host.call(allowed, 'activity.read', { id: record.id })).toMatchObject({ record: { id: record.id } });
    await expect(host.call(allowed, 'activity.update', { id: record.id, expectedVersion: record.version, patch: { title: 'Changed' }, requestKey: 'three' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const writeOnly = scope('publisher', ['activity.publish', 'activity.update']);
    expect(await host.call(writeOnly, 'activity.update', { id: record.id, expectedVersion: record.version,
      patch: { status: 'completed' }, requestKey: 'complete' })).toMatchObject({ status: 'completed' });
    await expect(host.call(writeOnly, 'activity.read', { id: record.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const wildcard = scope('observer', ['activity.read'], ['*']);
    expect(await host.call(wildcard, 'activity.read', { id: record.id })).toMatchObject({ record: { id: record.id } });
    await expect(host.call(wildcard, 'activity.create', { title: 'Denied', requestKey: 'four' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('filters snapshots and changes by source and invalidates cursors after grants change', async () => {
    const host = new ActivityHost(new InMemoryDocumentDatabase());
    const writer = scope('publisher', ['activity.publish']);
    await host.call(writer, 'activity.create', { title: 'Private', requestKey: 'private' });
    const observer = scope('observer', ['activity.read']);
    const snapshot = await host.call(observer, 'activity.snapshot', { view: 'live' }) as { records: unknown[]; cursor: string };
    expect(snapshot.records).toEqual([]);
    const expanded = scope('observer', ['activity.read'], ['publisher']);
    await expect(host.call(expanded, 'activity.changes', { cursor: snapshot.cursor })).rejects.toMatchObject({ code: 'RESYNC_REQUIRED' });
    const visible = await host.call(expanded, 'activity.snapshot', { view: 'live' }) as { records: unknown[] };
    expect(visible.records).toHaveLength(1);
  });

  it('rejects forged scopes and links only the host-provided workflow parent', async () => {
    const host = new ActivityHost(new InMemoryDocumentDatabase());
    const parent = await host.call(scope('workflow', ['activity.publish']), 'activity.create', { title: 'Parent', requestKey: 'parent' }) as ActivityRecord;
    const child = await host.call(scope('plugin', ['activity.publish'], undefined, parent.id), 'activity.create', { title: 'Child', requestKey: 'child' }) as ActivityRecord;
    expect(child.parentId).toBe(parent.id);
    await expect(host.call('forged', 'activity.read', { id: parent.id })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(host.call(scope('other', ['activity.publish']), 'activity.create', { title: 'Child', parentId: parent.id, requestKey: 'bad' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // case: S-355.7
  it('enforces strict plugin ownership for ActivityInteraction.surface on child activities', async () => {
    const host = new ActivityHost(new InMemoryDocumentDatabase());
    const agentsScope = scope('@kb-labs/agents', ['activity.publish', 'activity.read']);
    const parent = await host.call(agentsScope, 'activity.create', { title: 'Agent turn', requestKey: 'agent-turn' }) as ActivityRecord;
    const deskScope = scope('@kb-labs/agent-desk', ['activity.publish', 'activity.read'], undefined, parent.id);
    const deskChild = await host.call(deskScope, 'activity.create', { title: 'Browser login', requestKey: 'desk-child' }) as ActivityRecord;
    expect(deskChild.parentId).toBe(parent.id);
    expect(deskChild.owner).toBe('@kb-labs/agent-desk');

    const deskSurface = {
      schema: 'kb.studio-surface/1',
      provider: 'plugin',
      ownerId: '@kb-labs/agent-desk',
      surfaceId: 'session-card',
      instanceId: 'br_1',
      placement: 'inspector',
      propsVersion: 1,
      props: { sessionId: 'br_1' },
      fallback: { title: 'Agent Desk' },
    };

    // Orchestrator cannot spoof another plugin's surface
    await expect(host.call(agentsScope, 'activity.interaction.open', {
      activityId: parent.id, kind: 'acknowledgement', prompt: 'Spoof', inputSchema: { type: 'boolean' },
      surface: deskSurface, requestKey: 'spoof',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owning plugin can publish its own surface on its child activity
    const interaction = await host.call(deskScope, 'activity.interaction.open', {
      activityId: deskChild.id, kind: 'acknowledgement', prompt: 'Sign in', inputSchema: { type: 'boolean' },
      operatorOnly: true, surface: deskSurface, requestKey: 'desk-open',
    }) as { id: string; owner: string; surface?: Record<string, unknown> };
    expect(interaction.owner).toBe('@kb-labs/agent-desk');
    expect(interaction.surface).toMatchObject({ ownerId: '@kb-labs/agent-desk', surfaceId: 'session-card' });
  });
});
