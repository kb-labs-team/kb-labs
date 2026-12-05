import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: vi.fn().mockResolvedValue(null) };
});

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import command from '../../../src/cli/commands/qa-cases-inventory.js';

const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('qa:cases-inventory', () => {
  // case: S-328.1
  it('includes claims from tagged JavaScript Playwright specs in JSON inventory', async () => {
    const root = join(tmpdir(), `qa-cases-inventory-mjs-${Date.now()}-${Math.random()}`);
    dirs.push(root);
    mkdirSync(join(root, 'docs', 'qa', 'scenarios'), { recursive: true });
    mkdirSync(join(root, 'e2e', 'marketplace', 'cases'), { recursive: true });
    writeFileSync(join(root, 'docs', 'qa', 'scenarios', 'S-328.md'), [
      '---', 'id: S-328', 'title: QA claim inventory', 'persona: platform-team', 'area: qa', 'priority: P1',
      'status: active', 'release: false', 'modes: [local]', 'surfaces: [cli]', '---', '',
      '## Steps', '', '| # | Action | Expected |', '|---|---|---|',
      '| S-328.1 | Run inventory | The source-backed E2E claim is visible and untagged titles are ignored. |',
      '| S-328.2 | Run inventory with an invalid claim | A diagnostic identifies the bad source and line. |',
      '| S-328.3 | Run inventory with Go claim | The first comma-separated ID is reported. |',
      '| S-328.4 | Run inventory with Go claim | The second comma-separated ID is reported. |', '',
    ].join('\n'));
    writeFileSync(join(root, 'e2e', 'marketplace', 'cases', 'adapter.spec.mjs'), [
      "test('selects adapter @S-328.1', async () => {})",
      "test('untagged title S-328.1 is not a claim', async () => {})",
    ].join('\n'));
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools', 'claims_test.go'), [
      '// case: S-328.3, S-328.4',
      'func TestCommaSeparatedCaseClaims(t *testing.T) {}',
    ].join('\n'));
    const { ui } = createCapturedUI();

    const result = await command.execute(
      createMockContext({ ui, cwd: root }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    );

    expect(result).toMatchObject({
      totals: { cases: 1, steps: 4 },
      steps: [{
        stepId: 'S-328.1', ownership: 'CLAIMED',
        claims: [expect.objectContaining({
          id: 'S-328.1', kind: 'e2e', line: 1,
          source: expect.stringContaining('adapter.spec.mjs'),
        })],
      }, {
        stepId: 'S-328.2', ownership: 'UNCLAIMED', claims: [],
      }, {
        stepId: 'S-328.3', ownership: 'CLAIMED', claims: [expect.objectContaining({ id: 'S-328.3', kind: 'unit', line: 2, source: expect.stringContaining('claims_test.go'), testName: 'TestCommaSeparatedCaseClaims' })],
      }, {
        stepId: 'S-328.4', ownership: 'CLAIMED', claims: [expect.objectContaining({ id: 'S-328.4', kind: 'unit', line: 2, source: expect.stringContaining('claims_test.go'), testName: 'TestCommaSeparatedCaseClaims' })],
      }],
    });
  });

  // case: S-328.2
  it('reports unknown claims from JavaScript Playwright specs with source location', async () => {
    const root = join(tmpdir(), `qa-cases-inventory-mjs-invalid-${Date.now()}-${Math.random()}`);
    dirs.push(root);
    mkdirSync(join(root, 'docs', 'qa', 'scenarios'), { recursive: true });
    mkdirSync(join(root, 'e2e', 'marketplace', 'cases'), { recursive: true });
    writeFileSync(join(root, 'docs', 'qa', 'scenarios', 'S-328.md'), [
      '---', 'id: S-328', 'title: QA claim inventory', 'persona: platform-team', 'area: qa', 'priority: P1',
      'status: active', 'release: false', 'modes: [local]', 'surfaces: [cli]', '---', '',
      '## Steps', '', '| # | Action | Expected |', '|---|---|---|',
      '| S-328.1 | Run inventory | Claims are visible. |',
      '| S-328.2 | Run inventory with invalid claim | Source diagnostic is returned. |', '',
    ].join('\n'));
    writeFileSync(join(root, 'e2e', 'marketplace', 'cases', 'adapter.spec.mjs'), "test('invalid case claim @S-999.1', async () => {})\ntest('invalid step claim @S-328.9', async () => {})\ntest('malformed step @S-328', async () => {})\n");
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'tests', 'malformed.test.ts'), [
      '// case: S-328.1, invalid-token, S-328.2',
      "it('invalid list', () => {})",
    ].join('\n'));
    const { ui } = createCapturedUI();

    const result = await command.execute(
      createMockContext({ ui, cwd: root }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    ) as { ok?: boolean; error?: { diagnostics?: Array<{ path: string; line: number; message: string }> } };

    expect(result.ok).toBe(false);
    expect(result.error?.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: expect.stringContaining('adapter.spec.mjs'), line: 1, message: 'claim references unknown case S-999' }),
      expect.objectContaining({ path: expect.stringContaining('adapter.spec.mjs'), line: 2, message: 'claim references unknown step S-328.9' }),
      expect.objectContaining({ path: expect.stringContaining('adapter.spec.mjs'), line: 3, message: 'invalid case step claim S-328' }),
      expect.objectContaining({ path: expect.stringContaining('malformed.test.ts'), line: 1, message: '// case: expected comma-separated case-step IDs' }),
    ]));
  });

  // case: S-314.1
  it('returns source claims with an explicit Release 1 profile policy and undeclared dimensions', async () => {
    const root = join(tmpdir(), `qa-cases-inventory-${Date.now()}-${Math.random()}`);
    dirs.push(root);
    mkdirSync(join(root, 'docs', 'qa', 'scenarios'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'docs', 'qa', 'scenarios', 'S-314.md'), [
      '---', 'id: S-314', 'title: Inventory', 'persona: developer', 'area: qa', 'priority: P1',
      'status: active', 'release: false', 'modes: [local]', 'surfaces: [cli]', '---', '',
      '## Steps', '', '| # | Action | Expected |', '|---|---|---|',
      '| S-314.1 | Run inventory | Profile gaps are explicit |', '',
      '## Profile applicability', '', '| Step | Execution models |', '|---|---|',
      '| S-314.1 | subprocess, worker-pool |', '',
    ].join('\n'));
    writeFileSync(join(root, 'tests', 'inventory.test.ts'), [
      '// case: S-314.1', 'it("reports inventory", () => {});',
    ].join('\n'));
    const { ui } = createCapturedUI();

    const result = await command.execute(
      createMockContext({ ui, cwd: root }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    );

    expect(result).toMatchObject({
      schema: 'kb.qa-case-evidence-inventory/v1',
      policy: { release1: { requiredOperatingSystems: ['macos', 'linux'], supplementalNonGatingMode: 'secured' } },
      totals: { cases: 1, steps: 1 },
      steps: [{
        stepId: 'S-314.1', ownership: 'CLAIMED',
        profileDeclarations: { operatingSystem: 'UNDECLARED', runtime: 'UNDECLARED', executionModel: 'DECLARED', candidateArtifactIdentity: 'UNDECLARED' },
        profileExpectations: { executionModel: { required: ['subprocess', 'worker-pool'], evaluation: 'NOT EVALUATED' } },
      }],
    });
  });
});
