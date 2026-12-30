import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaE2eFlakyListFlags } from '../../src/cli/commands/flags.js';
import qaE2eFlakyListCommand from '../../src/cli/commands/qa-e2e-flaky-list.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-flaky-list-cli-'));
  mkdirSync(join(cwd, '.kb/qa/snapshots'), { recursive: true });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:e2e:flaky:list', () => {
  it('returns empty overview when no snapshots exist and ranks intermittent specs across runs', async () => {
    const { ui } = createCapturedUI();
    const emptyRes = await qaE2eFlakyListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyListFlags>({ flags: { json: true, agent: false, window: 20 } }),
    );
    expect(emptyRes).toMatchObject({ runsAnalyzed: 0, flakyCases: 0, top: [] });

    writeFileSync(
      join(cwd, '.kb/qa/snapshots/e2e-flaky.json'),
      JSON.stringify([
        {
          kind: 'e2e-flaky',
          id: 's1',
          timestamp: '2026-12-29T10:00:00.000Z',
          durationMs: 500,
          cases: [
            {
              suite: 'studio',
              spec: 'qa.spec.ts',
              testId: 'T1',
              title: 'opens QA',
              outcome: 'passed',
              attempts: [{ status: 'passed', retry: 0, durationMs: 300 }],
            },
          ],
        },
        {
          kind: 'e2e-flaky',
          id: 's2',
          timestamp: '2026-12-29T11:00:00.000Z',
          durationMs: 900,
          cases: [
            {
              suite: 'studio',
              spec: 'qa.spec.ts',
              testId: 'T1',
              title: 'opens QA',
              outcome: 'failed',
              attempts: [
                {
                  status: 'failed',
                  retry: 0,
                  durationMs: 900,
                  errorCategory: 'infra-timeout',
                  errorMessage: 'Timeout waiting for selector',
                },
              ],
            },
          ],
        },
      ]),
    );

    const ranked = await qaE2eFlakyListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyListFlags>({ flags: { json: true, agent: true, window: 20 } }),
    );
    expect(ranked).toMatchObject({
      runsAnalyzed: 2,
      flakyCases: 1,
      top: [expect.objectContaining({ case: 'studio/qa.spec.ts#T1', category: 'infra-timeout' })],
    });

    const drilldown = await qaE2eFlakyListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyListFlags>({
        flags: { case: 'studio/qa.spec.ts#T1', json: true, agent: false, window: 20 },
      }),
    );
    expect(drilldown).toMatchObject({ caseKey: 'studio/qa.spec.ts#T1' });

    const missingCase = await qaE2eFlakyListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyListFlags>({
        flags: { case: 'studio/unknown.spec.ts#NONE', json: true, agent: false, window: 20 },
      }),
    );
    expect(missingCase).toMatchObject({ ok: false });
  });
});
