import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue(null),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import qaCasesListCommand from '../../src/cli/commands/qa-cases-list.js';
import type { QaCasesListFlags } from '../../src/cli/commands/flags.js';

function validCase(id = 'S-010'): string {
  return [
    '---',
    `id: ${id}`,
    'title: Example case',
    'persona: solo-developer',
    'area: cli',
    'priority: P0',
    'status: active',
    'release: true',
    'modes: [local]',
    'surfaces: [cli]',
    '---',
    '',
    '## Goal',
    'Verify listing.',
    '',
    '## Steps',
    '| # | Action | Expected |',
    '|---|---|---|',
    `| ${id}.1 | Run command | Output succeeds |`,
    '',
  ].join('\n');
}

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-cases-list-'));
  mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:cases:list', () => {
  // audit: qa-cases-list-valid-json
  it('lists parsed QA cases with schema kb.qa-case-list/v1', async () => {
    writeFileSync(join(cwd, 'docs/qa/scenarios/S-010.md'), validCase('S-010'));

    const { ui } = createCapturedUI();
    const res = await qaCasesListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaCasesListFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({
      schema: 'kb.qa-case-list/v1',
      cases: [expect.objectContaining({ id: 'S-010' })],
      diagnostics: [],
    });
  });

  // audit: qa-cases-list-invalid-catalog
  it('returns KB_RUNTIME_INPUT_INVALID when catalog contains duplicate case IDs', async () => {
    writeFileSync(join(cwd, 'docs/qa/scenarios/S-010.md'), validCase('S-010'));
    writeFileSync(join(cwd, 'docs/qa/scenarios/S-011.md'), validCase('S-010'));

    const { ui, captured } = createCapturedUI();
    const res = await qaCasesListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaCasesListFlags>({ flags: { json: false } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_INPUT_INVALID',
        diagnostics: [expect.objectContaining({ code: 'QA_CASE_INVALID', severity: 'error' })],
      },
    });
    expect(captured.warnings.length).toBeGreaterThan(0);
  });
});
