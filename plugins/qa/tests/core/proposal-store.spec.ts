import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { InMemoryDocumentDatabase, createMockTrace, mockCache, mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertBrowserDecisionOperator,
  createQAProposal,
  decideQAProposal,
  getQAProposalById,
} from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildCtx(options: {
  cwd: string;
  db: InMemoryDocumentDatabase;
  host?: 'rest' | 'cli';
  runtimeMode?: 'local' | 'secured';
  principalType?: 'local' | 'user' | 'pat';
  source?: string;
  userId?: string;
  headers?: Record<string, string>;
}): PluginContextV3 {
  return {
    host: options.host ?? 'rest',
    requestId: 'req-1',
    pluginId: '@kb-labs/qa',
    pluginVersion: '2.0.0',
    projectId: 'prj_unit',
    tenantId: 'local',
    runtimeMode: options.runtimeMode ?? 'local',
    cwd: options.cwd,
    caller: {
      authenticated: true,
      tenantId: 'local',
      principalId: options.userId ? `user:${options.userId}` : 'local-admin',
      principalType: options.principalType ?? 'local',
      source: options.source,
      userId: options.userId,
      permissions: new Set(['*']),
      hasPermission: () => true,
      requirePermission: () => undefined,
    },
    trace: createMockTrace(),
    hostContext: {
      host: options.host ?? 'rest',
      method: 'POST',
      path: '/v1/plugins/qa/proposals',
      requestId: 'req-1',
      traceId: 'tr-1',
      securedMode: options.runtimeMode === 'secured',
      headers: options.headers ?? { origin: 'http://localhost:3000' },
    } as PluginContextV3['hostContext'],
    ui: {} as PluginContextV3['ui'],
    platform: {
      logger: mockLogger(),
      cache: mockCache(),
      documentDatabase: options.db,
    } as unknown as PluginContextV3['platform'],
    runtime: {} as PluginContextV3['runtime'],
    api: {} as PluginContextV3['api'],
  };
}

describe('proposal-store operator assurance & lifecycle', () => {
  // case: S-468.3
  it('blocks CLI hosts, headless local curl without browser headers, agent headers, and accepts browser sessions', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qa-prop-unit-'));
    tempDirs.push(cwd);
    const db = new InMemoryDocumentDatabase();

    const created = await createQAProposal({
      ctx: buildCtx({ cwd, db }),
      policyDigest: 'pol_1',
      input: { caseId: 'S-187', reason: 'Unit check' },
    });
    const fetched = await getQAProposalById({ ctx: buildCtx({ cwd, db }), proposalId: created.id });
    expect(fetched.id).toBe(created.id);

    // Reject non-REST host (CLI/MCP)
    expect(() =>
      assertBrowserDecisionOperator(buildCtx({ cwd, db, host: 'cli' }), fetched as never),
    ).toThrow(/Studio web interface/);

    // Reject headless local request lacking Origin / Sec-Fetch / x-kb-studio-browser
    expect(() =>
      assertBrowserDecisionOperator(buildCtx({ cwd, db, headers: {} }), fetched as never),
    ).toThrow(/active Studio browser session/);

    // Reject x-kb-agent-client header even when Origin is spoofed
    expect(() =>
      assertBrowserDecisionOperator(
        buildCtx({ cwd, db, headers: { origin: 'http://localhost:3000', 'x-kb-agent-client': '1' } }),
        fetched as never,
      ),
    ).toThrow(/API tokens and CLI\/agent credentials/);

    // Valid local Studio browser decision succeeds and replays idempotently
    const browserCtx = buildCtx({ cwd, db, headers: { 'x-kb-studio-browser': '1' } });
    const decided1 = await decideQAProposal({
      ctx: browserCtx,
      proposalId: created.id,
      input: { action: 'accept', expectedRevision: 1 },
    });
    expect(decided1.proposal.status).toBe('accepted');
    expect(decided1.approvalReceipt?.schema).toBe('kb.qa-approval/v1');

    const replay = await decideQAProposal({
      ctx: browserCtx,
      proposalId: created.id,
      input: { action: 'accept' },
    });
    expect(replay.proposal.id).toBe(created.id);
  });
});
