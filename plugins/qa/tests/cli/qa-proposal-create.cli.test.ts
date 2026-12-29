import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InMemoryDocumentDatabase,
  createCapturedUI,
  createMockContext,
  mockCLIInput,
  mockCache,
} from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaProposalCreateFlags } from '../../src/cli/commands/flags.js';
import qaProposalCreateCommand from '../../src/cli/commands/qa-proposal-create.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-prop-create-cli-'));
  mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
  writeFileSync(
    join(cwd, 'docs/qa/scenarios/S-187.md'),
    [
      '---',
      'id: S-187',
      'title: Clean registration',
      'persona: developer',
      'area: installer',
      'priority: P0',
      'status: active',
      'release: true',
      'modes: [local]',
      'surfaces: [cli]',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-187.1 | Register project | Zero .kb pollution |',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:proposal:create', () => {
  // case: S-468.3
  it('validates trigger and reason, supports --dry-run, and creates idempotent pending proposals', async () => {
    const { ui } = createCapturedUI();
    const db = new InMemoryDocumentDatabase();
    const ctx = createMockContext({ ui, cwd });
    const mutPlatform = ctx.platform as unknown as Record<string, unknown>;
    mutPlatform.documentDatabase = db;
    mutPlatform.cache = mockCache();
    (ctx as unknown as { caller: Record<string, unknown> }).caller = {
      authenticated: true,
      principalId: 'user:dev',
      principalType: 'local',
      requirePermission: () => undefined,
      hasPermission: () => true,
    };

    const badTrigger = await qaProposalCreateCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalCreateFlags>({
        flags: { case: 'S-187', reason: 'Update', trigger: 'invalid', 'dry-run': false, json: true },
      }),
    );
    expect(badTrigger).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    const missingReason = await qaProposalCreateCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalCreateFlags>({
        flags: { case: 'S-187', reason: '   ', 'dry-run': false, json: true },
      }),
    );
    expect(missingReason).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    const dryRun = await qaProposalCreateCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalCreateFlags>({
        flags: { case: 'S-187', reason: 'Preview split', 'dry-run': true, json: true },
      }),
    );
    expect(dryRun).toMatchObject({ id: 'prop_dry_run', status: 'pending' });

    const first = (await qaProposalCreateCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalCreateFlags>({
        flags: { case: 'S-187', reason: 'Split upgrade flow', 'dry-run': false, json: true },
      }),
    )) as { id: string; status: string };
    const second = (await qaProposalCreateCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalCreateFlags>({
        flags: { case: 'S-187', reason: 'Split upgrade flow', 'dry-run': false, json: true },
      }),
    )) as { id: string };

    expect(first.status).toBe('pending');
    expect(second.id).toBe(first.id);
  });
});
