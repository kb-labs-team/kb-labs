import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

import qaVerifyRun from '../../../src/cli/commands/qa-verify-run.js';
import qaProposalCreate from '../../../src/cli/commands/qa-proposal-create.js';
import qaProposalList from '../../../src/cli/commands/qa-proposal-list.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'qa-json-parity-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('QA CLI JSON and human failure parity', () => {
  // case: S-203.1
  // case: S-477.2
  it('returns identical structured error envelopes in JSON and human mode when qa verify run detects broken catalog claims', async () => {
    const cwd = makeRoot();
    mkdirSync(join(cwd, 'docs', 'qa', 'scenarios'), { recursive: true });
    writeFileSync(
      join(cwd, 'docs', 'qa', 'scenarios', 'S-010.md'),
      [
        '---',
        'id: S-010',
        'title: Release case without claim',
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
        '| S-010.1 | Run check | Outcome verified |',
      ].join('\n'),
    );

    const { ui: ui1 } = createCapturedUI();
    const { ui: ui2 } = createCapturedUI();
    const jsonRes = await qaVerifyRun.execute(
      createMockContext({ ui: ui1, cwd }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    );
    const humanRes = await qaVerifyRun.execute(
      createMockContext({ ui: ui2, cwd }) as never,
      mockCLIInput({ flags: {} }) as never,
    );

    expect(jsonRes).toMatchObject({
      ok: false,
      error: {
        code: 'QA_GATE_FAILED',
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ code: 'QA_GATE_FAILED' }),
        ]),
      },
    });
    expect(humanRes).toEqual(jsonRes);
  });

  // case: S-203.1
  // case: S-477.3
  it('returns identical structured input validation failures for qa proposal create and list', async () => {
    const cwd = makeRoot();
    const { ui: ui1 } = createCapturedUI();
    const { ui: ui2 } = createCapturedUI();

    const createJson = await qaProposalCreate.execute(
      createMockContext({ ui: ui1, cwd }) as never,
      mockCLIInput({ flags: { json: true, reason: '' } }) as never,
    );
    const createHuman = await qaProposalCreate.execute(
      createMockContext({ ui: ui2, cwd }) as never,
      mockCLIInput({ flags: { reason: '' } }) as never,
    );
    expect(createJson).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(createHuman).toEqual(createJson);

    const listBadStatus = await qaProposalList.execute(
      createMockContext({ ui: ui1, cwd }) as never,
      mockCLIInput({ flags: { status: 'invalid-state', json: true } }) as never,
    );
    expect(listBadStatus).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });
});
