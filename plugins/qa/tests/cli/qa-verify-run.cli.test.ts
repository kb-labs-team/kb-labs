import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput, mockCache } from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaVerifyRunFlags } from '../../src/cli/commands/flags.js';
import qaVerifyRunCommand from '../../src/cli/commands/qa-verify-run.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-verify-run-cli-'));
  mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
  mkdirSync(join(cwd, 'e2e/smoke'), { recursive: true });
  writeFileSync(
    join(cwd, 'docs/qa/scenarios/S-100.md'),
    [
      '---',
      'id: S-100',
      'title: Smoke release case',
      'persona: developer',
      'area: qa',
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
      '| S-100.1 | Run smoke check | Exits 0 |',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(cwd, 'e2e/smoke/smoke.spec.ts'),
    `import { test } from '@playwright/test';\ntest('smoke @S-100.1', async () => {});\n`,
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:verify:run', () => {
  // case: S-468.2
  it('separates static protection from --require-evidence readiness and rejects unknown profiles', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    (ctx.platform as unknown as Record<string, unknown>).cache = mockCache();

    const staticPass = await qaVerifyRunCommand.execute(
      ctx as never,
      mockCLIInput<QaVerifyRunFlags>({
        flags: { 'require-evidence': false, json: true },
      }),
    );
    expect(staticPass).toMatchObject({
      schema: 'kb.qa-verify/v1',
      ok: true,
      readiness: { ready: false, verifiedObligations: 0 },
    });

    const missingEvidence = await qaVerifyRunCommand.execute(
      ctx as never,
      mockCLIInput<QaVerifyRunFlags>({
        flags: { 'require-evidence': true, json: true },
      }),
    );
    expect(missingEvidence).toMatchObject({
      ok: false,
      error: { code: 'QA_EVIDENCE_INCOMPLETE' },
    });

    const badProfile = await qaVerifyRunCommand.execute(
      ctx as never,
      mockCLIInput<QaVerifyRunFlags>({
        flags: { profile: 'nonexistent-os', 'require-evidence': false, json: true },
      }),
    );
    expect(badProfile).toMatchObject({
      ok: false,
      error: { code: 'QA_POLICY_INVALID' },
    });
  });
});
