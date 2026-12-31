import { describe, expect, it } from 'vitest';
import type { BaseDocument } from './adapters/database.js';
import { createInMemoryDocumentDatabase } from './inmemory/adapters/document-database.js';
import { PLATFORM_AUDIT_COLLECTION, PlatformAuditStore } from './audit-store.js';

describe('PlatformAuditStore', () => {
  it('persists Gateway auth and MCP tool-call events in its shared collection', async () => {
    const docs = createInMemoryDocumentDatabase();
    const audit = new PlatformAuditStore(docs, () => 1234);

    await audit.record({
      action: 'user.password_reset_link_created',
      actorUserId: 'admin-1',
      targetUserId: 'member-1',
      tenantId: 'tenant-1',
    });
    await audit.record({
      kind: 'mcp.tool.call',
      actorUserId: 'user-1',
      tokenId: 'token-1',
      tenantId: 'tenant-1',
      project: '/projects/one',
      tool: 'fixture__mutate',
      outcome: 'success',
      correlationId: 'call-1',
    });

    const events = await docs.find<BaseDocument & Record<string, unknown>>(PLATFORM_AUDIT_COLLECTION, {});
    expect(PLATFORM_AUDIT_COLLECTION).toBe('logs');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      timestamp: 1234,
      message: 'user.password_reset_link_created',
      fields: {
        origin: 'platform',
        event: 'user.password_reset_link_created',
        actorId: 'admin-1',
        targetId: 'member-1',
        tenantId: 'tenant-1',
      },
    });
    expect(events[1]).toMatchObject({
      timestamp: 1234,
      message: 'mcp.tool.call',
      source: 'mcp',
      fields: {
        origin: 'platform',
        event: 'mcp.tool.call',
        actorId: 'user-1',
        actorType: 'user',
        credentialId: 'token-1',
        tenantId: 'tenant-1',
        projectId: '/projects/one',
        targetType: 'mcp-tool',
        targetId: 'fixture__mutate',
        targetLabel: 'fixture__mutate',
        outcome: 'success',
        correlationId: 'call-1',
      },
    });
  });
});
