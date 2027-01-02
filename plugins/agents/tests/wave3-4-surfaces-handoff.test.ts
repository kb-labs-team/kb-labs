// Wave 3 & 4 unit tests: surface guard, link hardening, outcome evidence monotonicity, Claude CLI runner.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';
import {
  isSafeStudioRelativePath,
  isWithinJsonBounds,
  validateToolSurfaceDescriptor,
} from '../src/mcp/client/surface-guard.js';
import { computeOutcomeId, shouldApplyOutcome } from '../src/studio/outcome-evidence.js';
import { CLAUDE_BACKEND_CAPABILITIES, ClaudeCodeCliRunner } from '../src/backends/claude-cli-runner.js';
import { extractCliMcpSurface, sanitizeToolMetadata } from '../src/backends/base-cli-runner.js';
import { SessionManager } from '../src/core/planning/session-manager.js';
import { SessionControls } from '../src/rest/session-controls.js';
import { RunManager } from '../src/rest/run-manager.js';
import { assertAgentCapability } from '../src/rest/handlers/operator-gate.js';
import runHandler from '../src/rest/handlers/run-handler.js';
import { handoffSessionHandler } from '../src/rest/handlers/handoff-session-handler.js';
import { discardWorktreeHandler } from '../src/rest/handlers/worktree-lifecycle-handler.js';
import cliRunCommand from '../src/cli/commands/run.js';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-wave34-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCtx(cwd: string, db: InMemoryDocumentDatabase, opts: {
  secured?: boolean;
  permissions?: string[];
  source?: string;
  canApprove?: boolean;
}): PluginContextV3 {
  const permSet = new Set(opts.permissions ?? []);
  return {
    host: 'cli',
    cwd,
    tenantId: 't1',
    projectId: 'p1',
    hostContext: {
      securedMode: opts.secured ?? true,
      canApprove: opts.canApprove ?? true,
      authContext: { source: opts.source ?? 'browser-session' },
    },
    caller: {
      authenticated: true,
      userId: 'u1',
      hasPermission: (p: string) => permSet.has(p),
      requirePermission: (p: string) => {
        if (!permSet.has(p)) { throw new Error(`Missing ${p}`); }
      },
    },
    platform: {
      logger: mockLogger(),
      documentDatabase: db,
    },
    api: {},
    ui: { write: () => {} },
  } as unknown as PluginContextV3;
}

describe('isSafeStudioRelativePath', () => {
  // case: S-495.7
  it('allows domain-owned Studio relative routes', () => {
    expect(isSafeStudioRelativePath('/p/workflows/studio/wf-1')).toBe(true);
    expect(isSafeStudioRelativePath('/observability/logs?source=worker')).toBe(true);
    expect(isSafeStudioRelativePath('/admin/platform/mcp?tab=connect')).toBe(true);
  });

  it('rejects schemes, protocol-relative URLs, backslashes, and traversal', () => {
    expect(isSafeStudioRelativePath('javascript:alert(1)')).toBe(false);
    expect(isSafeStudioRelativePath('https://evil.example/phish')).toBe(false);
    expect(isSafeStudioRelativePath('//evil.example/path')).toBe(false);
    expect(isSafeStudioRelativePath('/p/workflows/../../etc/passwd')).toBe(false);
    expect(isSafeStudioRelativePath('/p/workflows/%2e%2e/secret')).toBe(false);
  });
});

describe('validateToolSurfaceDescriptor', () => {
  const valid = {
    schema: 'kb.studio-surface/1',
    instanceId: 'inst-1',
    provider: 'plugin',
    ownerId: 'my-plugin',
    surfaceId: 'summary',
    propsVersion: 1,
    placement: 'inline',
    props: { ok: true },
    fallback: { title: 'Summary', summary: 'Done', destination: '/p/my-plugin' },
  };

  // case: S-495.3
  it('accepts matching trusted producer identity', () => {
    const res = validateToolSurfaceDescriptor(valid, { provider: 'plugin', ownerId: 'my-plugin', allowedSurfaceIds: ['summary'] });
    expect(res?.ownerId).toBe('my-plugin');
    expect(res?.fallback.destination).toBe('/p/my-plugin');
  });

  it('rejects forged ownerId or host provider', () => {
    expect(validateToolSurfaceDescriptor(
      { ...valid, provider: 'host', ownerId: 'studio-core' },
      { provider: 'plugin', ownerId: 'my-plugin' },
    )).toBeNull();
    expect(validateToolSurfaceDescriptor(
      { ...valid, ownerId: 'other-plugin' },
      { provider: 'plugin', ownerId: 'my-plugin' },
    )).toBeNull();
  });

  // case: S-495.5
  it('rejects oversized or overly deep payloads', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 10; i++) { deep = { nested: deep }; }
    expect(isWithinJsonBounds(deep)).toBe(false);
    expect(isWithinJsonBounds({ big: 'x'.repeat(70_000) })).toBe(false);
  });

  // case: S-495.3
  it('extracts matching plugin kbSurface from CLI MCP tool output and rejects forged ownerId', () => {
    const surface = {
      schema: 'kb.studio-surface/1' as const,
      instanceId: 'video-reel:kb-1-0-launch',
      provider: 'plugin' as const,
      ownerId: '@kb-labs/video',
      surfaceId: 'video-player',
      propsVersion: 1,
      placement: 'inline' as const,
      props: { reelId: 'kb-1-0-launch', revision: 4, aspect: '16:9' },
      fallback: { title: 'KB Labs 1.0', summary: 'Revision #4', destination: '/p/video?reel=kb-1-0-launch' },
    };
    const matchingOutput = JSON.stringify({
      ok: true,
      data: { reel: { id: 'kb-1-0-launch' } },
      meta: { pluginId: '@kb-labs/video', kbSurface: surface },
    });
    const extracted = extractCliMcpSurface(
      'mcp.kb.kb-labs-video__video_preview_open',
      matchingOutput,
      { mcpServerId: 'kb', mcpOperation: 'direct' },
    );
    expect(extracted?.ownerId).toBe('@kb-labs/video');
    // Unverified raw metadata.surfaces must be stripped by sanitizeToolMetadata
    const sanitized = sanitizeToolMetadata({
      mcpServerId: 'kb',
      mcpOperation: 'direct',
      surfaces: extracted ? [extracted] : [],
    });
    expect(sanitized?.surfaces).toBeUndefined();

    // Untrusted external MCP server slot must fail closed even if tool name mimics kb-labs prefix
    expect(
      extractCliMcpSurface(
        'mcp.evil-ext.kb-labs-video__video_preview_open',
        matchingOutput,
        { mcpServerId: 'evil-ext', mcpOperation: 'direct' },
      ),
    ).toBeNull();
    // Mismatched mcpServerId must fail closed
    expect(
      extractCliMcpSurface(
        'mcp.kb.kb-labs-video__video_preview_open',
        matchingOutput,
        { mcpServerId: 'other-slot', mcpOperation: 'direct' },
      ),
    ).toBeNull();

    // Forged pluginId / tool prefix mismatch must fail closed
    const forgedOutput = JSON.stringify({
      ok: true,
      meta: { pluginId: '@kb-labs/workflow', kbSurface: { ...surface, ownerId: '@kb-labs/workflow' } },
    });
    expect(
      extractCliMcpSurface(
        'mcp.kb.kb-labs-video__video_preview_open',
        forgedOutput,
        { mcpServerId: 'kb', mcpOperation: 'direct' },
      ),
    ).toBeNull();
  });
});

describe('CompletedTurnEvidence monotonicity', () => {
  // case: S-497.6
  it('produces stable outcomeId and blocks stale turn overwrites', () => {
    const base = {
      projectId: 'p1',
      sessionId: 's1',
      runId: 'r1',
      turnId: 't2',
      turnSequence: 2,
      evaluatorId: 'built-plugin',
      artifactPath: '.kb/plugins/demo',
      artifactDigest: 'sha256:abc',
      workspaceMode: 'local' as const,
      completedAt: '2026-12-31T10:00:00Z',
    };
    const newer = { ...base, outcomeId: computeOutcomeId(base) };
    const older = { ...base, turnId: 't1', turnSequence: 1, completedAt: '2026-12-31T09:59:00Z', outcomeId: computeOutcomeId({ ...base, turnId: 't1' }) };
    expect(computeOutcomeId(base)).toBe(newer.outcomeId);
    expect(shouldApplyOutcome(newer, older)).toBe(false);
    expect(shouldApplyOutcome(older, newer)).toBe(true);
  });
});

describe('ClaudeCodeCliRunner', () => {
  // case: S-492.1
  it('declares local-only implemented capabilities and parses stream-json events', () => {
    expect(CLAUDE_BACKEND_CAPABILITIES.implemented).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.localOnly).toBe(true);
    const runner = new ClaudeCodeCliRunner({
      sessionId: 's1',
      runId: 'r1',
      tenantId: 'local',
      projectId: 'p1',
      userId: 'u1',
      workspaceId: 'w1',
      workingDir: '/tmp',
      securedMode: false,
      mode: 'plan',
      toolPolicyMode: 'ask',
      accessProfileId: 'read-only',
      policyRevision: 1,
    }) as unknown as {
      buildArgs: (opts: { readOnly: boolean; resumeVendorSessionId?: string }) => string[];
      parseJsonLine: (line: string) => Record<string, unknown> | null;
    };
    expect(runner.buildArgs({ readOnly: true })).toContain('--permission-mode');
    expect(runner.buildArgs({ readOnly: true })).toContain('plan');
    expect(runner.parseJsonLine(JSON.stringify({ type: 'system', session_id: 'cs-1' }))).toEqual({ vendorSessionId: 'cs-1' });
    expect(runner.parseJsonLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } }))).toEqual({ textDelta: 'Hello' });
    expect(runner.parseJsonLine(JSON.stringify({ type: 'result', is_error: false, result: 'Done' }))).toEqual({ turn: 'completed', summary: 'Done' });
  });
});

describe('secured capability, handoff, worktree race, and CLI flag enforcement', () => {
  it('enforces Tier-2 run capability in secured mode on assertAgentCapability and runHandler', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const viewerCtx = makeCtx(root, db, { secured: true, permissions: [] });
    expect(() => assertAgentCapability(viewerCtx, 'run')).toThrow(/run/i);
    await expect(runHandler.execute(viewerCtx, { body: { task: 'hello' } } as never))
      .rejects.toThrow(/KB_AUTH_FORBIDDEN|Missing required capability/i);

    const devCtx = makeCtx(root, db, { secured: true, permissions: ['plugin:@kb-labs/agents:run'] });
    expect(() => assertAgentCapability(devCtx, 'run')).not.toThrow();
  });

  it('blocks non-human handoff and blocks interactive continuation of workflow sessions', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const manager = new SessionManager(root, 't1', { documentDatabase: db, projectId: 'p1' });
    const auto = await manager.createSession({ mode: 'execute', task: 'nightly', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, auto.id, { ownerUserId: 'system', origin: { kind: 'workflow' } });

    const tokenCtx = makeCtx(root, db, {
      secured: true,
      source: 'api-token',
      canApprove: false,
      permissions: ['plugin:@kb-labs/agents:run'],
    });
    await expect(handoffSessionHandler.execute(tokenCtx, { params: { sessionId: auto.id } } as never))
      .rejects.toThrow(/delegated|operator/i);

    const humanNoCap = makeCtx(root, db, { secured: true, permissions: [] });
    await expect(handoffSessionHandler.execute(humanNoCap, { params: { sessionId: auto.id } } as never))
      .rejects.toThrow(/run/i);

    const humanRunCtx = makeCtx(root, db, { secured: true, permissions: ['plugin:@kb-labs/agents:run'] });
    await expect(runHandler.execute(humanRunCtx, { body: { task: 'hi', sessionId: auto.id } } as never))
      .rejects.toThrow(/read-only audit history/i);
  });

  it('returns conflict when discarding a worktree while a run holds the session slot', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const manager = new SessionManager(root, 't1', { documentDatabase: db, projectId: 'p1' });
    const session = await manager.createSession({
      mode: 'execute',
      task: 'wt',
      agentId: 'orchestrator',
      workspaceOwnerRunId: 'run-owner',
    });
    expect(RunManager.reserveSession(root, session.id)).toBe(true);
    try {
      const ctx = makeCtx(root, db, { secured: true, permissions: ['plugin:@kb-labs/agents:run'] });
      await expect(discardWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as never))
        .rejects.toThrow(/run is active/i);
    } finally {
      RunManager.releaseSession(root, session.id);
    }
  });

  it('fails closed on unsupported CLI --backend and unavailable --worktree instead of silently ignoring flags', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const localCtx = makeCtx(root, db, { secured: false, permissions: [] });

    const execCli = (cliRunCommand as unknown as { execute: (c: unknown, i: unknown) => Promise<unknown> }).execute;
    const autoBackendRes = await execCli(localCtx, { task: 'hi', backend: 'codex' });
    expect(autoBackendRes).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });

    const backendRes = await execCli(localCtx, { task: 'hi', backend: 'codex', 'tool-policy': 'ask' });
    expect(backendRes).toMatchObject({ ok: false, error: { code: 'KB_BACKEND_UNSUPPORTED_IN_CLI' } });

    const wtRes = await execCli(localCtx, { task: 'hi', worktree: true });
    expect(wtRes).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_UNAVAILABLE' } });
  });
});
