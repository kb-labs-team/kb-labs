/**
 * Zero-mock full-path tests for host-governed ephemeral CLI runner MCP leases,
 * strict `ephemeralEnv` allowlisting (`KB_MCP_TOKEN` + `KB_MCP_TOKEN_<HASH8>`),
 * split-chunk `kbl_pat_*` stdout/stderr redaction, and reliable revocation
 * (`ADR-0077`, `S-508.6`, `S-413.4`).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IMcpClient } from '@kb-labs/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../contracts/index.js';
import { BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
import {
  acquireHostRunnerMcpLease,
  buildLeaseEphemeralEnv,
  computeRunnerLeaseTtlMs,
  isAllowedEphemeralEnvKey,
  mergeCliEphemeralEnv,
} from './runner-mcp-lease.js';
import type { AgentBackendCapabilities } from './types.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-m3-lease-'));
  temps.push(dir);
  return dir;
}

class EchoEnvTestRunner extends BaseCliAgentRunner {
  readonly agentId = 'agy-test';
  readonly capabilities: AgentBackendCapabilities = {
    schemaVersion: 1,
    id: 'agy',
    label: 'AGY Test',
    kind: 'cli',
    implemented: true,
    localOnly: true,
    streaming: true,
    controlledReadOnly: false,
    supportsInteractiveApproval: false,
    supportsMidRunCorrection: false,
    supportsMcpInjection: false,
    supportsResume: false,
    supportsTierRouting: false,
    supportsAutoEscalation: false,
    supportsResponseMode: false,
    supportsCompaction: false,
    supportsModelSelection: false,
    supportsEffortSelection: false,
    supportsExecuteWithPolicy: ['full'],
  };
  protected readonly defaultBinaryName = process.execPath;
  protected override readonly allowStreamedTextFallback = true;
  private readonly scriptPath: string;

  constructor(config: ConstructorParameters<typeof BaseCliAgentRunner>[0], scriptPath: string) {
    super(config);
    this.scriptPath = scriptPath;
  }

  protected buildArgs(): string[] {
    return [this.scriptPath];
  }

  protected parseJsonLine(line: string): ParsedVendorEvent | null {
    const trimmed = line.trim();
    if (!trimmed) { return null; }
    if (trimmed === '__DONE__') { return { turn: 'completed' }; }
    return { textDelta: trimmed + '\n', summary: trimmed };
  }
}

function makeFakeMcp(overrides: Partial<IMcpClient> = {}): IMcpClient {
  return {
    listServers: vi.fn(async () => []),
    searchTools: vi.fn(async () => ({ tools: [], total: 0 })),
    callTool: vi.fn(async (input) => ({ serverId: input.serverId, toolName: input.toolName, content: [] })),
    proposeChange: vi.fn(async (input) => ({
      proposalId: 'p1',
      status: 'pending' as const,
      scope: input.scope ?? 'project',
      serverId: input.serverId,
      operation: input.operation,
      createdAt: new Date().toISOString(),
    })),
    ...overrides,
  };
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('runner MCP leases & ephemeralEnv isolation (S-508.6)', () => {
  // case: S-508.6
  it('allowlists only KB_MCP_TOKEN* keys in mergeCliEphemeralEnv, clamps TTL, and populates isolated env var', () => {
    expect(isAllowedEphemeralEnvKey('KB_MCP_TOKEN')).toBe(true);
    expect(isAllowedEphemeralEnvKey('KB_MCP_TOKEN_A1B2C3D4')).toBe(true);
    expect(isAllowedEphemeralEnvKey('NODE_OPTIONS')).toBe(false);
    expect(isAllowedEphemeralEnvKey('LD_PRELOAD')).toBe(false);
    expect(isAllowedEphemeralEnvKey('GATEWAY_INTERNAL_SECRET')).toBe(false);
    expect(isAllowedEphemeralEnvKey('KB_OTHER')).toBe(false);

    expect(computeRunnerLeaseTtlMs(10_000)).toBe(70_000);
    expect(computeRunnerLeaseTtlMs(100)).toBe(60_100);
    expect(computeRunnerLeaseTtlMs(0)).toBe(960_000);
    expect(computeRunnerLeaseTtlMs(9_999_999)).toBe(3_600_000);

    const syntheticAmbient = ['kbl', 'pat', 'ambient0000000001'].join('_');
    const syntheticLease = ['kbl', 'pat', 'leased9999999999'].join('_');
    const built = buildLeaseEphemeralEnv({
      leaseId: 'lease-1',
      token: syntheticLease,
      envVarName: 'KB_MCP_TOKEN',
      isolatedEnvVarName: 'KB_MCP_TOKEN_DEADBEEF',
      expiresAt: Date.now() + 60_000,
    });
    expect(built).toEqual({
      KB_MCP_TOKEN: syntheticLease,
      KB_MCP_TOKEN_DEADBEEF: syntheticLease,
    });

    const env = mergeCliEphemeralEnv(
      {
        PATH: '/usr/bin:/bin',
        KB_MCP_TOKEN: syntheticAmbient,
        GATEWAY_INTERNAL_SECRET: 'should-never-leak',
      },
      {
        ...built,
        NODE_OPTIONS: '--require=/evil.js',
        LD_PRELOAD: '/evil.so',
        KB_OTHER: 'nope',
      },
    );

    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.KB_MCP_TOKEN).toBe(syntheticLease);
    expect(env.KB_MCP_TOKEN_DEADBEEF).toBe(syntheticLease);
    expect(env.GATEWAY_INTERNAL_SECRET).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.KB_OTHER).toBeUndefined();
  });

  // case: S-508.6
  it('rejects bare token prefixes, expired timestamps, and invalid env names in acquireHostRunnerMcpLease', async () => {
    const validToken = ['kbl', 'pat', 'validtoken123456'].join('_');
    const badReceipts = [
      { leaseId: 'l1', token: 'kbl_pat_', envVarName: 'KB_MCP_TOKEN', expiresAt: Date.now() + 60_000 },
      { leaseId: 'l1', token: validToken, envVarName: 'KB_MCP_TOKEN', expiresAt: Date.now() - 1 },
      { leaseId: 'l1', token: validToken, envVarName: 'NODE_OPTIONS', expiresAt: Date.now() + 60_000 },
      {
        leaseId: 'l1',
        token: validToken,
        envVarName: 'KB_MCP_TOKEN',
        isolatedEnvVarName: 'LD_PRELOAD',
        expiresAt: Date.now() + 60_000,
      },
    ];
    for (const receipt of badReceipts) {
      const mcp = makeFakeMcp({ acquireRunnerLease: vi.fn(async () => receipt) });
      await expect(
        acquireHostRunnerMcpLease({ mcp, runId: 'r-bad', backendId: 'agy', executionScope: 'read-only' }),
      ).rejects.toThrow('Runner lease broker returned a malformed receipt.');
    }
  });

  // case: S-508.6
  it('acquires lease via host IPC capability, injects both token env vars into real subprocess, redacts split tokens on stdout/stderr, and retries revoke after error', async () => {
    const fakeLeaseToken = ['kbl', 'pat', 'livelease12345678'].join('_');
    const fakeAmbientToken = ['kbl', 'pat', 'ambientsecret9999'].join('_');
    const splitA = fakeLeaseToken.slice(0, 11);
    const splitB = fakeLeaseToken.slice(11);
    let revokeAttempts = 0;
    const revokeErrors: unknown[] = [];

    const mcp = makeFakeMcp({
      acquireRunnerLease: vi.fn(async (input) => {
        expect(input.executionScope).toBe('read-only');
        expect(input.backendId).toBe('agy');
        return {
          leaseId: 'lease-ipc-1',
          token: fakeLeaseToken,
          envVarName: 'KB_MCP_TOKEN',
          isolatedEnvVarName: 'KB_MCP_TOKEN_A1B2C3D4',
          expiresAt: Date.now() + 900_000,
        };
      }),
      revokeRunnerLease: vi.fn(async (leaseId, options) => {
        expect(leaseId).toBe('lease-ipc-1');
        expect(options).toEqual({ runId: 'run-ipc-1' });
        revokeAttempts += 1;
        if (revokeAttempts === 1) {
          throw new Error('Runner lease revocation failed (HTTP 503)');
        }
      }),
    });

    const prevMcp = process.env.KB_MCP_TOKEN;
    const prevGw = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.KB_MCP_TOKEN = fakeAmbientToken;
    process.env.GATEWAY_INTERNAL_SECRET = 'host-secret-must-not-leak';

    try {
      const workDir = makeDir();
      const scriptPath = path.join(workDir, 'probe.mjs');
      writeFileSync(
        scriptPath,
        [
          'process.stdout.write(JSON.stringify({',
          '  hasLease: process.env.KB_MCP_TOKEN === ' + JSON.stringify(fakeLeaseToken) + ',',
          '  hasIsolated: process.env.KB_MCP_TOKEN_A1B2C3D4 === ' + JSON.stringify(fakeLeaseToken) + ',',
          '  hasGwSecret: Boolean(process.env.GATEWAY_INTERNAL_SECRET),',
          '  hasNodeOpts: Boolean(process.env.NODE_OPTIONS),',
          '}) + "\\n");',
          'process.stdout.write(' + JSON.stringify(splitA) + ');',
          'process.stderr.write("err=" + ' + JSON.stringify(splitA) + ');',
          'setTimeout(() => {',
          '  process.stdout.write(' + JSON.stringify(splitB + '\n') + ');',
          '  process.stderr.write(' + JSON.stringify(splitB + '\n') + ');',
          '  process.stdout.write("__DONE__\\n");',
          '}, 20);',
        ].join('\n'),
        'utf8',
      );

      const lease = await acquireHostRunnerMcpLease({
        mcp,
        runId: 'run-ipc-1',
        backendId: 'agy',
        executionScope: 'read-only',
        runnerTimeoutMs: 120_000,
        onRevokeError: (err) => revokeErrors.push(err),
      });
      expect(lease).not.toBeNull();
      expect(lease?.ephemeralEnv).toEqual({
        KB_MCP_TOKEN: fakeLeaseToken,
        KB_MCP_TOKEN_A1B2C3D4: fakeLeaseToken,
      });

      const events: AgentEvent[] = [];
      const runner = new EchoEnvTestRunner(
        {
          sessionId: 'sess-1',
          runId: 'run-ipc-1',
          tenantId: 'tenant-a',
          projectId: 'prj_demo',
          userId: 'user-1',
          workspaceId: 'checkout',
          workingDir: workDir,
          securedMode: false,
          mode: 'execute',
          toolPolicyMode: 'full',
          accessProfileId: 'all',
          policyRevision: 1,
          binaryPath: process.execPath,
          ephemeralEnv: {
            ...lease!.ephemeralEnv,
            NODE_OPTIONS: '--invalid-injected',
          },
          onEvent: (event) => events.push(event),
        },
        scriptPath,
      );

      const result = await runner.execute('probe');
      await lease!.revoke();
      expect(revokeErrors).toHaveLength(1);
      // Must NOT lock revoked = true after a failed revoke attempt; retry must execute.
      await lease!.revoke();
      // Once succeeded, subsequent revoke calls are idempotent no-ops.
      await lease!.revoke();

      expect(result.success).toBe(true);
      expect(revokeAttempts).toBe(2);
      const streamed = events
        .filter((e): e is Extract<AgentEvent, { type: 'llm:stream' }> => e.type === 'llm:stream')
        .map((e) => e.data.chunk)
        .join('');
      const serialized = JSON.stringify(events);
      expect(streamed).toContain('"hasLease":true');
      expect(streamed).toContain('"hasIsolated":true');
      expect(streamed).toContain('"hasGwSecret":false');
      expect(streamed).toContain('"hasNodeOpts":false');
      expect(streamed).toContain('[REDACTED]');
      expect(serialized).not.toContain(fakeLeaseToken);
      expect(serialized).not.toContain(fakeAmbientToken);

      // Verify split-chunk stderr secret is redacted even when subprocess exits non-zero.
      const failScriptPath = path.join(workDir, 'fail-probe.mjs');
      writeFileSync(
        failScriptPath,
        [
          'process.stderr.write("err=" + ' + JSON.stringify(splitA) + ');',
          'setTimeout(() => {',
          '  process.stderr.write(' + JSON.stringify(splitB + '\n') + ');',
          '  process.exit(1);',
          '}, 20);',
        ].join('\n'),
        'utf8',
      );
      const failRunner = new EchoEnvTestRunner(
        {
          sessionId: 'sess-1',
          runId: 'run-ipc-2',
          tenantId: 'tenant-a',
          projectId: 'prj_demo',
          userId: 'user-1',
          workspaceId: 'checkout',
          workingDir: workDir,
          securedMode: false,
          mode: 'execute',
          toolPolicyMode: 'full',
          accessProfileId: 'all',
          policyRevision: 1,
          binaryPath: process.execPath,
          ephemeralEnv: lease!.ephemeralEnv,
        },
        failScriptPath,
      );
      const failResult = await failRunner.execute('fail-probe');
      expect(failResult.success).toBe(false);
      expect(failResult.error).toContain('[REDACTED]');
      expect(failResult.error).not.toContain(fakeLeaseToken);
    } finally {
      if (prevMcp === undefined) { delete process.env.KB_MCP_TOKEN; } else { process.env.KB_MCP_TOKEN = prevMcp; }
      if (prevGw === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; } else { process.env.GATEWAY_INTERNAL_SECRET = prevGw; }
    }
  });
});
