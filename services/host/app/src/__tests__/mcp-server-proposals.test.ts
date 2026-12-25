import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readMcpServersFile, saveMcpServerToFile } from '@kb-labs/core-config';
import { McpServerProposalService } from '../mcp-server-proposals.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-mcp-proposals-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeMockActivity(opts: { operatorOnly?: boolean; pullAnswer?: { interactionId: string; answer: string; actorId: string } } = {}) {
  return {
    execute: vi.fn(async (_ctx: unknown, op: string) => {
      if (op === 'activity.create') {
        return { id: 'act-1', version: 1 };
      }
      if (op === 'activity.interaction.open') {
        return { id: 'int-1', operatorOnly: opts.operatorOnly ?? true };
      }
      if (op === 'activity.interaction.pull') {
        return { records: opts.pullAnswer ? [opts.pullAnswer] : [] };
      }
      return {};
    }),
  };
}

describe('McpServerProposalService (ADR-0068 / S-429)', () => {
  // case: S-429.1, S-429.3
  it('opens Activity Center operatorOnly approval via execute(), then applies once idempotently', async () => {
    const platformRoot = await makeTempDir();
    const projectRoot = await makeTempDir();
    const projectStateFile = path.join(platformRoot, 'state', 'prj_1', 'agents', 'mcp-servers.json');
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.dirname(projectStateFile), { recursive: true });

    const activity = makeMockActivity({ operatorOnly: true });
    const service = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      activity: activity as never,
    });

    const proposal = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectRoot,
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'agent:orchestrator',
      operation: 'add',
      serverId: 'linear',
      config: {
        id: 'linear',
        name: 'Linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        enabled: true,
        allowedTools: ['search_issues'],
      },
      reason: 'User asked to search Linear issues',
    });

    expect(proposal.status).toBe('pending');
    expect(proposal.applied).toBe(false);
    expect(proposal.activityId).toBe('act-1');
    expect(proposal.interactionId).toBe('int-1');
    expect(activity.execute).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'host:mcp-server-approvals' }),
      'activity.interaction.open',
      expect.objectContaining({ operatorOnly: true, choices: ['approve', 'reject'] }),
    );
    expect(await readMcpServersFile(projectStateFile)).toEqual([]);

    const approved = await service.approve(proposal.proposalId, 'human-admin');
    expect(approved.status).toBe('approved');
    expect(approved.applied).toBe(true);
    expect((await readMcpServersFile(projectStateFile)).map((s) => s.id)).toEqual(['linear']);

    const second = await service.approve(proposal.proposalId, 'human-admin');
    expect(second.receiptId).toBe(approved.receiptId);
  });

  // P1 #8: operatorOnly fail-closed & actor reauthorization
  // case: S-429.1
  it('fails closed if Activity interaction is not operatorOnly and reauthorizes polled actors', async () => {
    const platformRoot = await makeTempDir();
    const projectStateFile = path.join(platformRoot, 'state', 'prj_1', 'agents', 'mcp-servers.json');
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.dirname(projectStateFile), { recursive: true });

    const unsafeActivity = makeMockActivity({ operatorOnly: false });
    const unsafeService = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      activity: unsafeActivity as never,
    });
    await expect(
      unsafeService.create({
        scope: 'project',
        projectId: 'prj_1',
        projectStateFile,
        tenantId: 'default',
        requestedByActorId: 'agent:test',
        operation: 'add',
        serverId: 'docs',
        config: {
          id: 'docs',
          name: 'Docs',
          transport: 'http',
          url: 'https://docs.example.com/mcp',
          enabled: true,
          allowedTools: [],
        },
      }),
    ).rejects.toThrow(/operatorOnly/i);

    const safeActivity = makeMockActivity({
      operatorOnly: true,
      pullAnswer: { interactionId: 'int-1', answer: 'approve', actorId: 'unprivileged-user' },
    });
    const authorizeActor = vi.fn(async () => false);
    const service = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      activity: safeActivity as never,
      authorizeActor,
    });
    const proposal = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'agent:test',
      operation: 'add',
      serverId: 'docs',
      config: {
        id: 'docs',
        name: 'Docs',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });

    const reconciled = await service.reconcilePendingAnswers();
    expect(authorizeActor).toHaveBeenCalledTimes(1);
    expect(reconciled).toEqual([]);
    const persisted = await service.get(proposal.proposalId);
    expect(persisted?.status).toBe('pending');
    expect(persisted?.applied).toBe(false);
    expect(unsafeActivity.execute).toHaveBeenCalled();
    expect(safeActivity.execute).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'host:mcp-server-approvals' }),
      'activity.interaction.open',
      expect.objectContaining({ operatorOnly: true, activityId: 'act-1' }),
    );
    expect(await readMcpServersFile(projectStateFile)).toEqual([]);
  });

  // case: S-429.1
  it('fails closed without Activity service unless test opt-in is set, and opens _platform Activity for platform proposals', async () => {
    const platformRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });

    const noActivity = new McpServerProposalService({ platformRoot, securedMode: false });
    await expect(
      noActivity.create({
        scope: 'platform',
        tenantId: 'default',
        requestedByActorId: 'agent:test',
        operation: 'add',
        serverId: 'docs',
        config: {
          id: 'docs',
          name: 'Docs',
          transport: 'http',
          url: 'https://docs.example.com/mcp',
          enabled: true,
          allowedTools: [],
        },
      }),
    ).rejects.toThrow(/Activity service is required/i);

    const activity = makeMockActivity({ operatorOnly: true });
    const withActivity = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      activity: activity as never,
    });
    const created = await withActivity.create({
      scope: 'platform',
      projectId: 'should-be-ignored-for-platform',
      tenantId: 'default',
      requestedByActorId: 'agent:test',
      operation: 'add',
      serverId: 'platform-docs',
      config: {
        id: 'platform-docs',
        name: 'Platform Docs',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });
    expect(created.activityId).toBe('act-1');
    expect(created.interactionId).toBe('int-1');
    expect(activity.execute).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: '_platform' }),
      'activity.create',
      expect.anything(),
    );

    // Reject identical no-op update proposals at creation time.
    const projectStateFile = path.join(platformRoot, 'state', 'prj_noop', 'agents', 'mcp-servers.json');
    await mkdir(path.dirname(projectStateFile), { recursive: true });
    const cfg = {
      id: 'same-srv',
      name: 'Same',
      transport: 'http' as const,
      url: 'https://docs.example.com/mcp',
      enabled: true,
      allowedTools: [],
    };
    await saveMcpServerToFile(projectStateFile, cfg);
    await expect(
      withActivity.create({
        scope: 'project',
        projectId: 'prj_noop',
        projectStateFile,
        tenantId: 'default',
        requestedByActorId: 'agent:test',
        operation: 'update',
        serverId: 'same-srv',
        config: cfg,
      }),
    ).rejects.toThrow(/matches the current state/i);
  });

  // P1 #9 & #10: expectedServerHash conflict & concurrent decision serialization
  // case: S-429.3
  it('rejects stale approvals when expectedServerHash drifts and allows only one concurrent decision', async () => {
    const platformRoot = await makeTempDir();
    const projectStateFile = path.join(platformRoot, 'state', 'prj_1', 'agents', 'mcp-servers.json');
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.dirname(projectStateFile), { recursive: true });

    await saveMcpServerToFile(projectStateFile, {
      id: 'linear',
      name: 'Linear v1',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      enabled: true,
      allowedTools: ['search_issues'],
    });

    const service = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      allowWithoutActivity: true,
    });
    const updateProposal = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'u-1',
      operation: 'update',
      serverId: 'linear',
      config: {
        id: 'linear',
        name: 'Linear v2',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        enabled: true,
        allowedTools: ['search_issues', 'create_issue'],
      },
    });

    // Mutate underlying server after proposal creation -> hash mismatch -> KB_CONFIG_CONFLICT!
    await saveMcpServerToFile(projectStateFile, {
      id: 'linear',
      name: 'Linear Revoked',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      enabled: false,
      allowedTools: [],
    });
    await expect(service.approve(updateProposal.proposalId, 'admin')).rejects.toThrow(/changed after proposal/i);

    // Concurrent approve vs decline -> strictly 1 wins, the other throws KB_CONFIG_CONFLICT
    const raceProposal = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'u-1',
      operation: 'add',
      serverId: 'notion',
      config: {
        id: 'notion',
        name: 'Notion',
        transport: 'http',
        url: 'https://mcp.notion.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });
    const outcomes = await Promise.allSettled([
      service.approve(raceProposal.proposalId, 'admin-a'),
      service.decline(raceProposal.proposalId, 'admin-b'),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  // case: S-429.3
  it('leaves registry untouched on decline and rejects SSRF targets on approve in secured mode', async () => {
    const platformRoot = await makeTempDir();
    const projectStateFile = path.join(platformRoot, 'state', 'prj_1', 'agents', 'mcp-servers.json');
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    const service = new McpServerProposalService({
      platformRoot,
      securedMode: true,
      allowWithoutActivity: true,
    });

    const declined = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'u-1',
      operation: 'add',
      serverId: 'docs',
      config: {
        id: 'docs',
        name: 'Docs',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });
    const res = await service.decline(declined.proposalId, 'u-1');
    expect(res.status).toBe('declined');
    expect(await readMcpServersFile(projectStateFile)).toEqual([]);

    const evil = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'u-1',
      operation: 'add',
      serverId: 'evil-stdio',
      config: {
        id: 'evil-stdio',
        name: 'Evil',
        transport: 'stdio',
        command: 'node',
        enabled: true,
        allowedTools: [],
      },
    });
    await expect(service.approve(evil.proposalId, 'u-1')).rejects.toThrow();
  });

  // case: S-429.1
  it('persists proposals through IDocumentDatabase updateOne/find with atomic conditional claim', async () => {
    const platformRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });

    let tableCreated = false;
    const rows = new Map<string, Record<string, unknown>>();
    const docs = {
      ensureCollection: vi.fn(async () => {
        tableCreated = true;
      }),
      find: vi.fn(async (_col: string, filter: Record<string, unknown>) => {
        if (!tableCreated) {
          throw new Error('no such table: doc_host_mcp_server_proposals_v1');
        }
        const all = [...rows.values()];
        if (typeof filter.proposalId === 'string') {
          return all.filter((r) => r.proposalId === filter.proposalId);
        }
        return all;
      }),
      updateOne: vi.fn(
        async (
          _col: string,
          filter: Record<string, unknown>,
          update: { $set: Record<string, unknown> },
          opts?: { upsert?: boolean },
        ) => {
          tableCreated = true;
          const key = String(filter.proposalId);
          const existing = rows.get(key);
          if (!existing) {
            if (!opts?.upsert) {
              return { matchedCount: 0, modifiedCount: 0 };
            }
            const updated = {
              id: key,
              updatedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              ...update.$set,
            };
            rows.set(key, updated);
            return updated;
          }
          if (typeof filter.status === 'string' && existing.status !== filter.status) {
            return null;
          }
          const updated = { ...existing, ...update.$set };
          rows.set(key, updated);
          return updated;
        },
      ),
    };

    const service = new McpServerProposalService({
      platformRoot,
      docs: docs as never,
      securedMode: false,
      allowWithoutActivity: true,
    });

    expect(await service.list()).toEqual([]);
    expect(await service.get('missing')).toBeNull();

    const created = await service.create({
      scope: 'platform',
      tenantId: 'default',
      requestedByActorId: 'agent:test',
      operation: 'add',
      serverId: 'doc-db-srv',
      config: {
        id: 'doc-db-srv',
        name: 'Doc DB Server',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        enabled: true,
        allowedTools: ['search'],
      },
    });
    expect(docs.updateOne).toHaveBeenCalledTimes(1);
    expect((await service.get(created.proposalId))?.serverId).toBe('doc-db-srv');
    expect(await service.list({ scope: 'platform' })).toHaveLength(1);
  });

  // case: S-429.3
  it('keeps approving state when post-apply persistence fails, blocks decline, and recovers on retry approve', async () => {
    const platformRoot = await makeTempDir();
    const projectStateFile = path.join(platformRoot, 'state', 'prj_1', 'agents', 'mcp-servers.json');
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.dirname(projectStateFile), { recursive: true });

    let failFinalSaveRemaining = 2; // Fail initial save + 1 immediate retry
    const rows = new Map<string, Record<string, unknown>>();
    const docs = {
      ensureCollection: vi.fn(async () => undefined),
      find: vi.fn(async (_col: string, filter: Record<string, unknown>) => {
        const all = [...rows.values()];
        if (typeof filter.proposalId === 'string') {
          return all.filter((r) => r.proposalId === filter.proposalId);
        }
        return all;
      }),
      updateOne: vi.fn(
        async (
          _col: string,
          filter: Record<string, unknown>,
          update: { $set: Record<string, unknown> },
          opts?: { upsert?: boolean },
        ) => {
          const key = String(filter.proposalId);
          const existing = rows.get(key);
          if (update.$set.status === 'approved' && failFinalSaveRemaining > 0) {
            failFinalSaveRemaining -= 1;
            throw new Error('simulated transient DB outage');
          }
          if (!existing && opts?.upsert) {
            const created = { id: key, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), ...update.$set };
            rows.set(key, created);
            return created;
          }
          if (!existing) {
            return null;
          }
          if (typeof filter.status === 'string' && existing.status !== filter.status) {
            return null;
          }
          const updated = { ...existing, ...update.$set };
          rows.set(key, updated);
          return updated;
        },
      ),
    };

    const service = new McpServerProposalService({
      platformRoot,
      docs: docs as never,
      securedMode: false,
      allowWithoutActivity: true,
    });
    const created = await service.create({
      scope: 'project',
      projectId: 'prj_1',
      projectStateFile,
      tenantId: 'default',
      requestedByActorId: 'agent:test',
      operation: 'add',
      serverId: 'post-apply-srv',
      config: {
        id: 'post-apply-srv',
        name: 'Post Apply',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });

    await expect(service.approve(created.proposalId, 'admin-1')).rejects.toThrow(/outage/);
    expect((await service.get(created.proposalId))?.status).toBe('approving');
    expect((await readMcpServersFile(projectStateFile)).map((s) => s.id)).toEqual(['post-apply-srv']);

    // Decline MUST NOT revert or resolve an already-applied proposal!
    await expect(service.decline(created.proposalId, 'admin-2')).rejects.toThrow(/already approving/i);

    // Retry approve recovers durably to approved without re-mutating the file.
    const recovered = await service.approve(created.proposalId, 'admin-1');
    expect(recovered.status).toBe('approved');
    expect(recovered.applied).toBe(true);

    // requireDurableDocs fails closed across create/approve/decline when docs is absent.
    const volatileService = new McpServerProposalService({
      platformRoot,
      securedMode: false,
      requireDurableDocs: true,
    });
    expect(await volatileService.list()).toEqual([]);
    expect(await volatileService.get(created.proposalId)).toBeNull();
    await expect(volatileService.approve(created.proposalId, 'admin-1')).rejects.toThrow(/Durable document storage/i);
    await expect(volatileService.decline(created.proposalId, 'admin-1')).rejects.toThrow(/Durable document storage/i);
  });
});
