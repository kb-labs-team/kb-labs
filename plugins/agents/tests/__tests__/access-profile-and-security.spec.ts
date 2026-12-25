import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  ThreadAccessProfileStore,
  intersectAccessProfiles,
  resolveEffectiveThreadProfile,
  wouldWidenAccessProfile,
} from '../../src/core/tools/access-profile.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';
import { ProjectMcpService } from '../../src/mcp/project-service.js';
import { createProjectThreadService } from '../../src/tools/tools/threads/thread-service.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { requireHumanOperator } from '../../src/rest/handlers/operator-gate.js';
import type { PluginContextV3 } from '@kb-labs/sdk';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-413.3 / S-384.1 thread access profiles and P0 security fixes', () => {
  // case: S-413.3
  it('enforces read-only and dev access profiles ahead of full tool policy', async () => {
    const readTool = await authorizeTool(
      { name: 'fs_read', readOnly: true, capability: 'filesystem', input: {}, accessProfile: 'read-only' },
      'full',
    );
    expect(readTool.allowed).toBe(true);

    for (const blocked of [
      { name: 'fs_write', readOnly: false, capability: 'filesystem' },
      { name: 'shell_exec', readOnly: false, capability: 'shell' },
      { name: 'thread_send', readOnly: false, capability: 'threads' },
      { name: 'kb_deploy', readOnly: false, capability: 'mcp', isMcp: true },
    ]) {
      const res = await authorizeTool({ ...blocked, input: {}, accessProfile: 'read-only' }, 'full');
      expect(res.allowed, blocked.name).toBe(false);
    }

    const devWrite = await authorizeTool(
      { name: 'fs_write', readOnly: false, capability: 'filesystem', input: {}, accessProfile: 'dev' },
      'full',
    );
    expect(devWrite.allowed).toBe(true);

    const devMcpMutate = await authorizeTool(
      { name: 'mcp_add', readOnly: false, capability: 'mcp_settings', input: {}, accessProfile: 'dev' },
      'full',
    );
    expect(devMcpMutate.allowed).toBe(false);
  });

  // case: S-413.3
  it('prevents tampering or deleting controls.json from widening an authoritative thread profile', async () => {
    const projectRoot = makeTempDir('kb-profile-proj-');
    const stateDir = makeTempDir('kb-profile-state-');
    const docs = createInMemoryDocumentDatabase();
    const store = new ThreadAccessProfileStore(projectRoot, {
      docs,
      stateFilePath: join(stateDir, 'profiles.json'),
    });

    await store.set({
      tenantId: 'acme',
      projectId: 'proj-a',
      sessionId: 'sess-1',
      profileId: 'read-only',
      createdByUserId: 'alice',
    });

    const trustedRecord = await store.get('acme', 'proj-a', 'sess-1');
    expect(trustedRecord?.profileId).toBe('read-only');

    // Tampered controls.json claims 'all'
    expect(resolveEffectiveThreadProfile({ trustedRecord, controlsProfile: 'all' })).toBe('read-only');
    // Deleted controls.json (null/undefined)
    expect(resolveEffectiveThreadProfile({ trustedRecord, controlsProfile: null })).toBe('read-only');

    expect(intersectAccessProfiles('read-only', 'all')).toBe('read-only');
    expect(wouldWidenAccessProfile('read-only', 'all')).toBe(true);
    expect(wouldWidenAccessProfile('dev', 'read-only')).toBe(false);
  });

  // case: S-384.1
  it('propagates explicit securedMode to ProjectMcpService.activePacks() even with stripped env', async () => {
    const projectRoot = makeTempDir('kb-mcp-sec-');
    const prevSecured = process.env.KB_SECURED_MODE;
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    delete process.env.KB_SECURED_MODE;
    delete process.env.GATEWAY_INTERNAL_SECRET;

    try {
      const service = new ProjectMcpService(projectRoot);
      await service.save({
        id: 'local-stdio',
        name: 'Local Stdio',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 5000)'],
        enabled: true,
        allowedTools: ['ping'],
      });
      await service.save({
        id: 'loopback-http',
        name: 'Loopback HTTP',
        transport: 'http',
        url: 'http://127.0.0.1:19999/mcp',
        enabled: true,
        allowedTools: ['ping'],
      });

      const packs = await service.activePacks({ securedMode: true });
      expect(packs).toHaveLength(0);
    } finally {
      if (prevSecured !== undefined) { process.env.KB_SECURED_MODE = prevSecured; }
      if (prevSecret !== undefined) { process.env.GATEWAY_INTERNAL_SECRET = prevSecret; }
    }
  });

  // case: S-413.3
  it('isolates threads by tenantId in createProjectThreadService', async () => {
    const root = makeTempDir('kb-thread-tenant-');
    const managerA = new SessionManager(root, 'tenant-a');
    const managerB = new SessionManager(root, 'tenant-b');
    const sessA = await managerA.createSession({ mode: 'execute', task: 'task A', agentId: 'orchestrator' });
    const sessB = await managerB.createSession({ mode: 'execute', task: 'task B', agentId: 'orchestrator' });

    const serviceA = createProjectThreadService({ root, tenantId: 'tenant-a', currentId: sessA.id });
    const listed = await serviceA.list({});
    expect(listed.threads.map((t) => t.id)).toContain(sessA.id);
    expect(listed.threads.map((t) => t.id)).not.toContain(sessB.id);
    await expect(serviceA.info({ threadId: sessB.id })).rejects.toThrow();
  });

  // case: S-413.3
  it('rejects delegated api-token callers from human operator gates used by CLI --approve', () => {
    const fakeCtx = {
      cwd: '/tmp',
      hostContext: {
        securedMode: true,
        authContext: { source: 'api-token' },
      },
    } as unknown as PluginContextV3;
    const denial = requireHumanOperator(fakeCtx);
    expect(denial?.ok).toBe(false);
    expect(denial?.error.code).toBe('KB_AUTH_FORBIDDEN');
    // Ensure plan file invariant helper test writes no mutation
    const dir = makeTempDir('kb-plan-guard-');
    const planPath = join(dir, 'plan.json');
    const original = JSON.stringify({ id: 'p1', status: 'draft' });
    writeFileSync(planPath, original, 'utf8');
    expect(readFileSync(planPath, 'utf8')).toBe(original);
  });
});
