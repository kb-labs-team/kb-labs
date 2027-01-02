import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isQACaseClaimKind, QA_CASE_EVIDENCE_RUN_SCHEMA, QA_CASE_RUN_SCHEMA, type QACase, type QACaseClaim, type QACaseEvidencePlan, type QACaseEvidenceRunResult, type QACaseRunResult } from '../../src/contracts/index.js';
import { computeQACaseCoverage, computeQACaseEvidenceCoverage, parseQACatalog, scanQACaseClaims, validateReleaseCaseClaims } from '../../src/core/index.js';

const temporaryDirectories: string[] = [];
function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'qa-cases-'));
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) {rmSync(directory, { recursive: true, force: true });} });

function caseDocument(id = 'S-010', extra = '', status = 'active', modes = '[local, secured]'): string {
  return `---\nid: ${id}\ntitle: Marketplace install\npersona: solo-developer\narea: marketplace\npriority: P0\nstatus: ${status}\nrelease: true\nmodes: ${modes}\nsurfaces: [cli, studio]\n${extra}---\n\n## Goal\nInstall a plugin.\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| ${id}.1 | Run install | Plugin appears in the project |\n| ${id}.2 | Verify plugin | Plugin command works |\n`;
}

function parsedCase(directory: string, id = 'S-010', document = caseDocument(id)): QACase {
  writeFileSync(join(directory, `${id}.md`), document);
  const parsed = parseQACatalog(directory);
  expect(parsed.diagnostics).toEqual([]);
  return parsed.cases[0]!;
}

function run(mode: QACaseRunResult['mode'], claimId: string, status: 'PASS' | 'FAIL', kind: QACaseRunResult['claims'][number]['kind'] = 'journey'): QACaseRunResult {
  return { schema: QA_CASE_RUN_SCHEMA, runId: `${mode}-${status}`, mode, claims: [{ claimId, kind, status }] };
}

describe('QA case catalog diagnostics', () => {
  // case: S-328.5
  it('rejects duplicate case IDs with a diagnostic on the colliding file', () => {
    const directory = fixture();
    writeFileSync(join(directory, 'S-010.md'), caseDocument('S-010'));
    writeFileSync(join(directory, 'S-011.md'), caseDocument('S-010'));

    const result = parseQACatalog(directory);

    expect(result.diagnostics).toEqual([
      expect.objectContaining({ file: expect.stringContaining('S-011.md'), line: 1, message: 'duplicate case id S-010' }),
    ]);
    expect(result.cases.map(testCase => testCase.id)).toEqual(['S-010']);
  });

  it('reports file and line for missing fields, duplicate and mismatched steps, invalid enums, and unknown supersedes', () => {
    const directory = fixture();
    const invalid = caseDocument().replace('persona: solo-developer\n', '')
      .replace('status: active', 'status: retired').replace('modes: [local, secured]', 'modes: [remote]')
      .replace('| S-010.2 | Verify plugin | Plugin command works |', '| S-010.1 | Verify plugin | Plugin command works |\n| S-011.3 | Wrong case | Not valid |')
      .replace('surfaces:', 'superseded_by: S-999\nsurfaces:');
    writeFileSync(join(directory, 'S-010.md'), invalid);
    const result = parseQACatalog(directory);
    const diagnostics = result.diagnostics;
    for (const expected of [
      'missing required frontmatter field persona', 'duplicate step id S-010.1',
      'step id S-011.3 must use S-010.<number>', 'status must be active, planned, draft, or historical',
      'modes must contain local and/or secured',
    ]) {expect(diagnostics.some(item => item.message === expected)).toBe(true);}
    expect(diagnostics.every(item => item.file.endsWith('S-010.md') && item.line > 0)).toBe(true);
    writeFileSync(join(directory, 'S-010.md'), caseDocument('S-010', 'superseded_by: S-999\n', 'historical').replace(/\n## Steps[\s\S]*$/, '\n'));
    const unknownTarget = parseQACatalog(directory).diagnostics;
    expect(unknownTarget).toEqual([expect.objectContaining({ file: expect.stringContaining('S-010.md'), line: 11, message: 'superseded_by references unknown case S-999' })]);
  });

  it('parses active cases and allows step-free historical design records', () => {
    const directory = fixture();
    writeFileSync(join(directory, 'S-010.md'), caseDocument());
    const historical = caseDocument('S-011', 'superseded_by: S-010\n', 'historical').replace(/\n## Steps[\s\S]*$/, '\n');
    writeFileSync(join(directory, 'S-011.md'), historical);
    const parsed = parseQACatalog(directory);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.cases.find(item => item.id === 'S-011')).toMatchObject({ supersededBy: 'S-010', steps: [] });
  });

  // case: S-314.1
  it('parses per-step execution-model applicability without implying a run result', () => {
    const directory = fixture();
    const profileRows = [
      '', '## Profile applicability', '', '| Step | Execution models |', '|---|---|',
      '| S-243.6 | in-process, subprocess, worker-pool |',
      '| S-243.7 | in-process, subprocess, worker-pool |', '',
    ].join('\n');
    const document = caseDocument('S-243').replace('| S-243.1 | Run install | Plugin appears in the project |', '| S-243.6 | Run handler | The returned failure is normalized |')
      .replace('| S-243.2 | Verify plugin | Plugin command works |', '| S-243.7 | Run handler | The thrown failure is normalized |') + profileRows;
    const parsed = parsedCase(directory, 'S-243', document);

    expect(parsed.steps.map(step => ({ id: step.id, executionModels: step.executionModels }))).toEqual([
      { id: 'S-243.6', executionModels: ['in-process', 'subprocess', 'worker-pool'] },
      { id: 'S-243.7', executionModels: ['in-process', 'subprocess', 'worker-pool'] },
    ]);
  });

  // case: S-314.1
  it('rejects unknown steps and execution models in profile applicability', () => {
    const directory = fixture();
    const document = caseDocument('S-243').replace('| S-243.1 | Run install | Plugin appears in the project |', '| S-243.6 | Run handler | The returned failure is normalized |')
      .replace('| S-243.2 | Verify plugin | Plugin command works |', '| S-243.7 | Run handler | The thrown failure is normalized |')
      + '\n## Profile applicability\n\n| Step | Execution models |\n|---|---|\n| S-243.8 | in-process |\n| S-243.6 | container |\n';
    writeFileSync(join(directory, 'S-243.md'), document);

    const parsed = parseQACatalog(directory);

    expect(parsed.diagnostics.map(item => item.message)).toEqual(expect.arrayContaining([
      'profile applicability references unknown step S-243.8',
      'execution models must contain only in-process, subprocess, and worker-pool without duplicates',
    ]));
  });

  it('recognizes the native macOS installer entrypoint as a journey claim source', () => {
    const directory = fixture();
    const testCase = parsedCase(directory, 'S-298');
    const entrypoint = join(directory, 'e2e', 'journey', 'native-macos-install.mjs');
    mkdirSync(join(directory, 'e2e', 'journey'), { recursive: true });
    writeFileSync(entrypoint, 'export const cases = ["S-298.1"];\n');

    const result = scanQACaseClaims(directory, [testCase]);

    expect(result.diagnostics).toEqual([]);
    expect(result.claims).toEqual([expect.objectContaining({ id: 'S-298.1', kind: 'journey' })]);
  });

  it('parses draft cases as non-release product proposals', () => {
    const directory = fixture();
    writeFileSync(join(directory, 'S-269.md'), caseDocument('S-269', '', 'draft').replace('release: true', 'release: false'));
    const parsed = parseQACatalog(directory);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.cases[0]).toMatchObject({ id: 'S-269', status: 'draft', release: false });
  });

  // case: S-477.7
  it('parses doc_targets and planned_steps, handles inline YAML comments, and skips planned steps in release claim validation', () => {
    const directory = fixture();
    writeFileSync(
      join(directory, 'S-410.md'),
      caseDocument(
        'S-410',
        'doc_targets: [use/connect-ide-and-mcp, plugins/agents/README.md] # user docs\nplanned_steps: [S-410.2]\n',
        'active',
      ),
    );
    writeFileSync(
      join(directory, 'PC-004.md'),
      caseDocument('PC-004', 'scope: internal\ndoc_targets: [] # internal invariant\n', 'active').replace('release: true', 'release: false'),
    );

    const parsed = parseQACatalog(directory);
    expect(parsed.diagnostics).toEqual([]);

    const s410 = parsed.cases.find(item => item.id === 'S-410')!;
    expect(s410.docTargets).toEqual(['use/connect-ide-and-mcp', 'plugins/agents/README.md']);
    expect(s410.steps.map(step => ({ id: step.id, planned: Boolean(step.planned) }))).toEqual([
      { id: 'S-410.1', planned: false },
      { id: 'S-410.2', planned: true },
    ]);
    expect(parsed.cases.find(item => item.id === 'PC-004')?.docTargets).toEqual([]);

    const claims: QACaseClaim[] = [
      { id: 'S-410.1', stepId: 'S-410.1', kind: 'journey', source: 'tools/kb-journey/suites/core.journey.yaml', line: 10 },
    ];
    expect(validateReleaseCaseClaims([s410], claims, [])).toEqual([]);
  });

  // case: S-477.7
  it('rejects malformed doc_targets, doc_targets on historical cases, and invalid planned_steps', () => {
    const directory = fixture();
    writeFileSync(
      join(directory, 'S-411.md'),
      caseDocument('S-411', 'doc_targets: [../secret.md, use/quick-start.mdx]\nplanned_steps: [S-411.99]\n', 'active'),
    );
    writeFileSync(
      join(directory, 'S-412.md'),
      caseDocument('S-412', 'superseded_by: S-411\ndoc_targets: [use/quick-start]\n', 'historical').replace(/\n## Steps[\s\S]*$/, '\n'),
    );
    writeFileSync(
      join(directory, 'S-413.md'),
      caseDocument('S-413', 'planned_steps: [S-413.1, S-413.2]\n', 'active'),
    );
    writeFileSync(
      join(directory, 'S-414.md'),
      caseDocument('S-414', '# comment line\ndoc_targets: use/quick-start\nplanned_steps: [S-414.1]\n', 'planned'),
    );

    const parsed = parseQACatalog(directory);
    const messages = parsed.diagnostics.map(item => item.message);
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('invalid doc_targets entry'),
      expect.stringContaining('planned_steps references unknown step S-411.99'),
      expect.stringContaining('doc_targets is not valid for historical cases'),
      expect.stringContaining('active case cannot mark all steps in planned_steps'),
      expect.stringContaining('invalid YAML list for doc_targets'),
      expect.stringContaining('planned_steps is only valid on active cases'),
    ]));
  });
});

describe('QA case claim scanning', () => {
  // case: S-331.1
  it('ignores isolated Git worktrees instead of treating them as project sources', () => {
    const directory = fixture();
    const isolatedSource = join(directory, '.worktrees', 'wt-task', 'src');
    mkdirSync(isolatedSource, { recursive: true });
    writeFileSync(join(isolatedSource, 'unrelated.ts'), '// case: S-999.1\nexport const helper = true;\n');

    const scanned = scanQACaseClaims(directory, []);

    expect(scanned.claims).toEqual([]);
    expect(scanned.diagnostics).toEqual([]);
  });

  // case: S-328.1, S-328.2, S-328.3, S-328.4
  it('scans JavaScript Playwright tags and grouped comma-separated unit claims', () => {
    const directory = fixture();
    const testCase = parsedCase(directory, 'S-328', `---\nid: S-328\ntitle: QA claim scanning\npersona: platform-team\narea: qa\npriority: P1\nstatus: active\nrelease: false\nmodes: [local]\nsurfaces: [cli]\n---\n\n## Goal\nInventory source claims.\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-328.1 | Run inventory | Tagged JavaScript spec is reported. |\n| S-328.2 | Run inventory with invalid claim | Unknown and malformed IDs are diagnosed without partial claims. |\n| S-328.3 | Run inventory with Go claim | The first Go comment ID is a unit claim. |\n| S-328.4 | Run inventory with adjacent Go comments | The second adjacent annotation is claimed. |\n`);
    const source = join(directory, 'e2e/marketplace/cases');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'adapter.spec.mjs'), [
      "test('installed adapter is selected @S-328.1', async () => {})",
      "test('unknown case is diagnosed @S-999.1', async () => {})",
      "test('unknown step is diagnosed @S-328.9', async () => {})",
      "test('malformed step is diagnosed @S-328', async () => {})",
      "test('untagged title S-328.1 is not a claim', async () => {})",
      "test('punctuated valid tag stays valid @S-328.1.', async () => {})",
    ].join('\n'));
    const tests = join(directory, 'tests');
    mkdirSync(tests, { recursive: true });
    writeFileSync(join(tests, 'claims.go'), [
      '// case: S-328.3, S-328.4',
      'func TestCommaSeparatedCaseClaims(t *testing.T) {}',
    ].join('\n'));
    writeFileSync(join(tests, 'malformed.test.ts'), [
      '// case: S-328.1, not-a-step, S-328.2 — malformed IDs remain invalid',
      "it('does not partially claim malformed list', () => {})",
    ].join('\n'));
    writeFileSync(join(tests, 'descriptive.test.ts'), [
      '// case: S-328.1 — HTTP boundary of the installed same-version update.',
      "it('keeps the existing descriptive case annotation', () => {})",
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);

    expect(scanned.claims).toEqual([
      expect.objectContaining({ id: 'S-328.1', kind: 'e2e', source: expect.stringContaining('adapter.spec.mjs'), line: 1 }),
      expect.objectContaining({ id: 'S-999.1', kind: 'e2e', source: expect.stringContaining('adapter.spec.mjs'), line: 2 }),
      expect.objectContaining({ id: 'S-328.9', kind: 'e2e', source: expect.stringContaining('adapter.spec.mjs'), line: 3 }),
      expect.objectContaining({ id: 'S-328.1', kind: 'e2e', source: expect.stringContaining('adapter.spec.mjs'), line: 6 }),
      expect.objectContaining({ id: 'S-328.3', kind: 'unit', source: expect.stringContaining('claims.go'), line: 2, testName: 'TestCommaSeparatedCaseClaims' }),
      expect.objectContaining({ id: 'S-328.4', kind: 'unit', source: expect.stringContaining('claims.go'), line: 2, testName: 'TestCommaSeparatedCaseClaims' }),
      expect.objectContaining({ id: 'S-328.1', kind: 'unit', source: expect.stringContaining('descriptive.test.ts'), line: 2, testName: 'keeps the existing descriptive case annotation' }),
    ]);
    expect(scanned.diagnostics).toEqual([
      expect.objectContaining({ file: expect.stringContaining('adapter.spec.mjs'), line: 2, message: 'claim references unknown case S-999' }),
      expect.objectContaining({ file: expect.stringContaining('adapter.spec.mjs'), line: 3, message: 'claim references unknown step S-328.9' }),
      expect.objectContaining({ file: expect.stringContaining('adapter.spec.mjs'), line: 4, message: 'invalid case step claim S-328' }),
      expect.objectContaining({ file: expect.stringContaining('malformed.test.ts'), line: 1, message: '// case: expected comma-separated case-step IDs' }),
    ]);

    writeFileSync(join(tests, 'claims.go'), [
      '// case: S-328.3',
      '// case: S-328.4',
      'func TestAdjacentCaseCommentClaims(t *testing.T) {}',
    ].join('\n'));
    writeFileSync(join(tests, 'claims.ts'), [
      '// case: S-328.3',
      '// case: S-328.4',
      "it('supports adjacent TypeScript case comments', () => {})",
    ].join('\n'));
    const adjacent = scanQACaseClaims(directory, [testCase]);
    expect(adjacent.claims.filter(item => item.source.includes('claims.go'))).toEqual([
      expect.objectContaining({ id: 'S-328.3', testName: 'TestAdjacentCaseCommentClaims', line: 3 }),
      expect.objectContaining({ id: 'S-328.4', testName: 'TestAdjacentCaseCommentClaims', line: 3 }),
    ]);
    expect(adjacent.claims.filter(item => item.source.includes('claims.ts'))).toEqual([
      expect.objectContaining({ id: 'S-328.3', testName: 'supports adjacent TypeScript case comments', line: 3 }),
      expect.objectContaining({ id: 'S-328.4', testName: 'supports adjacent TypeScript case comments', line: 3 }),
    ]);
    expect(adjacent.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: expect.stringContaining('malformed.test.ts'), line: 1, message: '// case: expected comma-separated case-step IDs' }),
    ]));
  });
  // case: S-179.2
  it('scans multiline journey claims and exact-step helpers', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const source = join(directory, 'e2e/journey');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'journey.py'), [
      'journey.step("multi", "capability", action,',
      '    cases=["S-010.1",',
      '           "S-010.2"] )',
      'exact_step("S-010.2", action, "single helper claim")',
    ].join('\n'));
    const scanned = scanQACaseClaims(directory, [testCase]);
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims.map(claim => [claim.stepId, claim.kind])).toEqual([
      ['S-010.1', 'journey'], ['S-010.2', 'journey'], ['S-010.2', 'journey'],
    ]);

    const otherSource = join(directory, 'other');
    mkdirSync(otherSource);
    writeFileSync(join(otherSource, 'fake.py'), 'cases=["S-010.1"]\nexact_step("S-010.2", action, "not a journey")\n');
    writeFileSync(join(otherSource, 'fake.spec.ts'), "test('fake @S-010.2', () => {})\n");
    expect(scanQACaseClaims(directory, [testCase]).claims).toEqual(scanned.claims);
  });

  // case: S-262.8
  it('does not turn a blocked fallback into a second journey claim owner', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const source = join(directory, 'e2e/journey');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'journey.py'), [
      'journey.step("install plugin", "marketplace", install, cases=["S-010.1"])',
      'journey.blocked("marketplace fallback", "marketplace", reason, cases=["S-010.1"])',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);

    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims.map(claim => claim.stepId)).toEqual(['S-010.1']);
  });

  it('scans journey, Playwright, and adjacent unit claims and rejects unknown ids', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const journeySource = join(directory, 'e2e/journey');
    const playwrightSource = join(directory, 'e2e/studio');
    const unitSource = join(directory, 'claims');
    mkdirSync(journeySource, { recursive: true });
    mkdirSync(playwrightSource, { recursive: true });
    mkdirSync(unitSource);
    const journeyCases = ['cases', '=', '[', '"S-010.1"', ']'].join('');
    const playwrightTest = ['test', '(', "'install flow ", '@', 'S-010.2', "', () => {})"].join('');
    const unitCase = ['/', '/', ' case: S-010.1'].join('');
    writeFileSync(join(journeySource, 'journey.py'), `step("install", ${journeyCases})\n`);
    writeFileSync(join(playwrightSource, 'flow.spec.ts'), `${playwrightTest}\n`);
    writeFileSync(join(unitSource, 'flow.test.ts'), `${unitCase}\nit('unit install', () => {})\n`);
    const goCase = ['/', '/', ' case: S-010.2'].join('');
    writeFileSync(join(unitSource, 'claim_test.go'), `package claims\n${goCase}\nfunc TestInstall(t *testing.T) {}\n`);
    const unknownStep = `S-${'999'}.1`;
    writeFileSync(join(playwrightSource, 'invalid.spec.ts'), `test('missing @${unknownStep}', () => {})\n`);
    const scanned = scanQACaseClaims(directory, [testCase]);
    expect(scanned.claims.map(claim => claim.kind).sort()).toEqual(['e2e', 'e2e', 'journey', 'unit', 'unit']);
    expect(scanned.claims.map(claim => claim.stepId).sort()).toEqual(['S-010.1', 'S-010.1', 'S-010.2', 'S-010.2', `S-${'999'}.1`]);
    expect(scanned.diagnostics).toEqual([expect.objectContaining({ file: expect.stringContaining('invalid.spec.ts'), message: 'claim references unknown case S-999' })]);
  });

  it('scans adjacent claims above parameterized Vitest declarations', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const unitSource = join(directory, 'claims');
    mkdirSync(unitSource);
    writeFileSync(join(unitSource, 'parameterized.test.ts'), [
      '// case: S-010.1',
      "it.each(['a', 'b'])('accepts %s', () => {})",
      '// case: S-010.2',
      'it.each([',
      "  { value: 'a' },",
      "  { value: 'b' },",
      "])('accepts expanded inputs', () => {})",
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);

    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims).toEqual([
      expect.objectContaining({ stepId: 'S-010.1', kind: 'unit', testName: 'accepts %s' }),
      expect.objectContaining({ stepId: 'S-010.2', kind: 'unit' }),
    ]);
  });

  // case: S-262.1
  it('scans Python unittest claims from comments immediately above test functions', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const testSource = join(directory, 'e2e/journey');
    mkdirSync(testSource, { recursive: true });
    writeFileSync(join(testSource, 'test_batch.py'), [
      '# case: S-010.1',
      '# case: S-010.2',
      'def test_batch():',
      '    pass',
      '',
      '# case: S-010.1-.2',
      'def test_batch_range():',
      '    pass',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);

    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims).toEqual([
      expect.objectContaining({ id: 'S-010.1', stepId: 'S-010.1', kind: 'unit', testName: 'test_batch' }),
      expect.objectContaining({ id: 'S-010.2', stepId: 'S-010.2', kind: 'unit', testName: 'test_batch' }),
      expect.objectContaining({ id: 'S-010.1', stepId: 'S-010.1', kind: 'unit', testName: 'test_batch_range' }),
      expect.objectContaining({ id: 'S-010.2', stepId: 'S-010.2', kind: 'unit', testName: 'test_batch_range' }),
    ]);
  });

  it('rejects journey case ids outside literal claim declarations and ignores comments and docstrings', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const journeySource = join(directory, 'e2e/journey');
    mkdirSync(journeySource, { recursive: true });
    writeFileSync(join(journeySource, 'journey.py'), [
      '"""Documentation example: S-010.2 is not a claim."""',
      '# S-010.2 is only a comment.',
      'step("assertion", cases=["S-010.1"])',
      'step_id = "S-010.2"',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);

    expect(scanned.claims.map(claim => claim.stepId)).toEqual(['S-010.1']);
    expect(scanned.diagnostics).toEqual([
      expect.objectContaining({
        file: expect.stringContaining('journey.py'),
        line: 4,
        message: 'case claim outside a literal cases=[...]; the validator cannot see it',
      }),
    ]);
  });

  it('reports source traversal errors instead of silently skipping the claim scan', () => {
    const directory = fixture();
    const sourceRoot = join(directory, 'not-a-directory');
    writeFileSync(sourceRoot, 'source');
    const testCase = parsedCase(directory);
    const scanned = scanQACaseClaims(sourceRoot, [testCase]);
    expect(scanned.diagnostics).toEqual([
      expect.objectContaining({ file: expect.stringContaining('not-a-directory'), line: 1, message: expect.stringContaining('unable to scan case-claim sources:') }),
    ]);
  });
});

describe('release case journey claim validation', () => {
  // case: S-179.2
  it('reports an unclaimed release step and rejects stale baseline entries', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const unclaimed = validateReleaseCaseClaims([testCase], [], []);
    expect(unclaimed).toEqual([
      expect.objectContaining({ file: testCase.file, line: 19, message: 'active release step S-010.1 has no journey or Playwright claim' }),
      expect.objectContaining({ file: testCase.file, line: 20, message: 'active release step S-010.2 has no journey or Playwright claim' }),
    ]);

    const claimed = testCase.steps.map(step => ({ id: step.id, stepId: step.id, kind: 'journey' as const, source: 'e2e/journey/example.py', line: 1 }));
    const staleBaseline = validateReleaseCaseClaims([testCase], claimed, ['S-010.1']);
    expect(staleBaseline).toEqual([
      expect.objectContaining({ file: 'plugins/qa/src/core/cases/release-claim-baseline.json', line: 5, message: 'stale release claim baseline entry S-010.1; remove it' }),
    ]);
  });

  it('ignores non-release and non-active cases and unit-only claims', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const unitClaim = testCase.steps.map(step => ({ id: step.id, stepId: step.id, kind: 'unit' as const, source: 'test.ts', line: 1 }));
    expect(validateReleaseCaseClaims([testCase], unitClaim, [])).toHaveLength(2);
    expect(validateReleaseCaseClaims([{ ...testCase, release: false }], [], [])).toEqual([]);
    expect(validateReleaseCaseClaims([{ ...testCase, status: 'planned' }], [], [])).toEqual([]);
  });
});

describe('QA case coverage', () => {
  it('accepts only primitive claim-kind strings from evidence records', () => {
    expect(isQACaseClaimKind('journey')).toBe(true);
    expect(isQACaseClaimKind({ toString: () => 'journey' })).toBe(false);
    expect(isQACaseClaimKind(['unit'])).toBe(false);
  });

  it('gates planned release cases but excludes release-false cases and inapplicable modes', () => {
    const directory = fixture();
    const active = parsedCase(directory);
    const planned = { ...active, id: 'S-011', status: 'planned' as const, release: true, modes: ['local' as const], steps: active.steps.map(step => ({ ...step, id: step.id.replace('S-010', 'S-011') })) };
    const historical = { ...planned, id: 'S-012', status: 'historical' as const };
    const draft = { ...planned, id: 'S-013', status: 'draft' as const, release: false };
    const modeOnly = { ...active, id: 'S-014', modes: ['secured' as const], steps: active.steps.map(step => ({ ...step, id: step.id.replace('S-010', 'S-014') })) };
    const result = computeQACaseCoverage([active, planned, draft, historical, modeOnly], [], [], 'local');
    expect(result.cases[0]?.steps[0]).toMatchObject({ status: 'NOT COVERED', reason: expect.any(String) });
    expect(result.cases[1]?.steps[0]).toMatchObject({ status: 'NOT COVERED' });
    expect(result.cases[1]).toMatchObject({ statusResult: 'NOT COVERED', status: 'planned', release: true });
    expect(result.cases[2]).toMatchObject({ statusResult: 'NOT REQUIRED', reason: expect.any(String) });
    expect(result.cases[3]).toMatchObject({ statusResult: 'NOT COVERED', status: 'historical', release: true });
    expect(result.cases[4]).toMatchObject({ statusResult: 'NOT REQUIRED', reason: expect.stringContaining('local') });
    expect(computeQACaseCoverage([historical], [], [], 'local').releasePassed).toBe(false);
    expect(result.cases.every(item => item.reason || item.statusResult === 'NOT COVERED')).toBe(true);
    expect(result.releasePassed).toBe(false);
  });

  // case: S-315.3
  it('lets a planned release case pass only after each applicable step has a passing journey result', () => {
    const directory = fixture();
    const active = parsedCase(directory);
    const planned = { ...active, status: 'planned' as const };
    const claims = planned.steps.map(step => ({ id: step.id, stepId: step.id, kind: 'journey' as const, source: 'journey.py', line: 1 }));
    const missing = computeQACaseCoverage([planned], claims, [], 'local');
    expect(missing.cases[0]?.statusResult).toBe('NOT RUN');
    expect(missing.releasePassed).toBe(false);
    const complete = computeQACaseCoverage([planned], claims, planned.steps.map(step => run('local', step.id, 'PASS')), 'local');
    expect(complete.cases[0]).toMatchObject({ status: 'planned', statusResult: 'PASS' });
    expect(complete.cases[0]?.reason).toContain('must be active');
    expect(complete.releasePassed).toBe(false);
    const activeComplete = computeQACaseCoverage([{ ...planned, status: 'active' as const }], claims,
      planned.steps.map(step => run('local', step.id, 'PASS')), 'local');
    expect(activeComplete.releasePassed).toBe(true);

    const evidencePlan: QACaseEvidencePlan = { schema: 'kb.qa-evidence-plan/v1', mode: 'local', candidateId: 'candidate-a', profile: { os: 'linux' } };
    const evidenceMissing = computeQACaseEvidenceCoverage([planned], claims, [], 'local', evidencePlan);
    expect(evidenceMissing.cases[0]).toMatchObject({ status: 'planned', statusResult: 'NOT RUN' });
    expect(evidenceMissing.evidencePassed).toBe(false);
    expect(evidenceMissing.releasePassed).toBe(false);
    const completeEvidenceRun: QACaseEvidenceRunResult = {
      schema: QA_CASE_EVIDENCE_RUN_SCHEMA, runId: 'planned-run', mode: 'local', recordPath: 'runs/planned.json',
      candidateId: 'candidate-a', profile: evidencePlan.profile,
      claims: planned.steps.map(step => ({ claimId: step.id, kind: 'journey' as const, status: 'PASS' as const,
        configRef: 'artifacts/config.json', configDigest: 'a'.repeat(64), configVerified: true as const,
        logRef: 'artifacts/log.txt', logDigest: 'b'.repeat(64), logVerified: true as const })),
    };
    const evidencePassForPlanned = computeQACaseEvidenceCoverage([planned], claims, [completeEvidenceRun], 'local', evidencePlan);
    expect(evidencePassForPlanned).toMatchObject({ evidencePassed: true, releasePassed: false });
  });

  // case: S-315.3
  it('fails closed when the legacy release matrix has no applicable release steps', () => {
    expect(computeQACaseCoverage([], [], [], 'local').releasePassed).toBe(false);
    const directory = fixture();
    const testCase = parsedCase(directory);
    const stepFree = computeQACaseCoverage([{ ...testCase, steps: [] }], [], [], 'local');
    expect(stepFree.cases[0]).toMatchObject({ statusResult: 'NOT COVERED' });
    expect(stepFree.releasePassed).toBe(false);
  });

  it('gives an executed failure precedence, reports unrun claims, and rejects unit-only release coverage', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const journey: QACaseClaim = { id: 'S-010.1', stepId: 'S-010.1', kind: 'journey', source: 'journey.py', line: 1 };
    const unit: QACaseClaim = { id: 'S-010.1', stepId: 'S-010.1', kind: 'unit', source: 'case.test.ts', line: 1 };
    const failed = computeQACaseCoverage([testCase], [journey], [run('local', 'S-010.1', 'FAIL')], 'local');
    expect(failed.cases[0]?.steps[0]).toMatchObject({ status: 'FAIL', reason: expect.stringContaining('failed') });
    const notRun = computeQACaseCoverage([testCase], [journey], [], 'local');
    expect(notRun.cases[0]?.steps[0]).toMatchObject({ status: 'NOT RUN', reason: expect.any(String) });
    const unitOnly = computeQACaseCoverage([testCase], [unit], [run('local', 'S-010.1', 'PASS', 'unit')], 'local');
    expect(unitOnly.cases[0]?.steps[0]).toMatchObject({ status: 'NOT COVERED', reason: expect.stringContaining('journey/e2e') });
    expect(unitOnly.cases[0]?.statusResult).toBe('NOT COVERED');
    expect(unitOnly.releasePassed).toBe(false);
  });

  it('passes only when every applicable release step has a passing journey result for that mode', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const claims = testCase.steps.map(step => ({ id: step.id, stepId: step.id, kind: 'journey' as const, source: 'journey.py', line: 1 }));
    const securedPass = run('secured', 'S-010.1', 'PASS');
    const result = computeQACaseCoverage([testCase], claims, [securedPass], 'local');
    expect(result.cases[0]?.statusResult).toBe('NOT RUN');
    expect(result.releasePassed).toBe(false);
    const complete = computeQACaseCoverage([testCase], claims, testCase.steps.map(step => run('local', step.id, 'PASS')), 'local');
    expect(complete.cases[0]?.statusResult).toBe('PASS');
    expect(complete.releasePassed).toBe(true);
  });

  it('fails evidence-backed readiness when the required release matrix is empty or inapplicable', () => {
    const directory = fixture();
    const active = parsedCase(directory);
    const plan: QACaseEvidencePlan = {
      schema: 'kb.qa-evidence-plan/v1', mode: 'local', candidateId: 'candidate-a', profile: { os: 'linux' },
    };
    const empty = computeQACaseEvidenceCoverage([], [], [], 'local', plan);
    expect(empty).toMatchObject({ releasePassed: false, evidencePassed: false });
    const stepFree = computeQACaseEvidenceCoverage([{ ...active, steps: [] }], [], [], 'local', plan);
    expect(stepFree).toMatchObject({ releasePassed: false, evidencePassed: false });
    const inapplicable = computeQACaseEvidenceCoverage([{ ...active, modes: ['secured'] }], [], [], 'local', plan);
    expect(inapplicable).toMatchObject({ releasePassed: false, evidencePassed: false });
    const missingPlan = computeQACaseEvidenceCoverage([active], [], [], 'local');
    expect(missingPlan).toMatchObject({ releasePassed: false, evidencePassed: false });
  });

  // case: S-315.1
  it('keeps product failure distinct from incomplete evidence and requires matching candidate, profile, config, and log references', () => {
    const directory = fixture();
    const testCase = parsedCase(directory);
    const claims: QACaseClaim[] = testCase.steps.map(step => ({ id: step.id, stepId: step.id, kind: 'journey', source: 'journey.py', line: 1 }));
    const base = {
      schema: QA_CASE_EVIDENCE_RUN_SCHEMA,
      runId: 'run-a',
      mode: 'local' as const,
      recordPath: 'runs/run-a.json',
      candidateId: 'sha256:candidate-a',
      profile: { os: 'linux', runtime: 'node-24', surface: 'cli' },
    };
    const runs: QACaseEvidenceRunResult[] = [{
      ...base,
      claims: [
        { claimId: 'S-010.1', kind: 'journey', status: 'PASS', configRef: 'artifacts/config.json', configDigest: 'a'.repeat(64), configVerified: true, logRef: 'artifacts/step.log', logDigest: 'b'.repeat(64), logVerified: true },
        { claimId: 'S-010.2', kind: 'journey', status: 'FAIL', configRef: 'artifacts/config.json', configDigest: 'a'.repeat(64), configVerified: true, logRef: 'artifacts/failed.log', logDigest: 'c'.repeat(64), logVerified: true },
      ],
    }];
    const plan: QACaseEvidencePlan = { schema: 'kb.qa-evidence-plan/v1', mode: 'local', candidateId: 'sha256:candidate-a', profile: base.profile };
    const complete = computeQACaseEvidenceCoverage([testCase], claims, runs, 'local', plan);
    expect(complete.cases[0]?.steps.map(step => [step.status, step.evidenceStatus])).toEqual([['PASS', 'COMPLETE'], ['FAIL', 'COMPLETE']]);
    expect(complete.cases[0]?.steps[0]).toMatchObject({
      configRefs: [{ runId: 'run-a', runRoot: 'runs', path: 'artifacts/config.json', sha256: 'a'.repeat(64) }],
      logRefs: [{ runId: 'run-a', runRoot: 'runs', path: 'artifacts/step.log', sha256: 'b'.repeat(64) }],
      observedCandidateIds: ['sha256:candidate-a'],
    });
    expect(complete.releasePassed).toBe(false);

    const missing = computeQACaseEvidenceCoverage([testCase], claims, [{ ...runs[0]!, claims: [runs[0]!.claims[0]!] }], 'local', plan);
    expect(missing.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'COMPLETE' });
    expect(missing.cases[0]?.steps[1]).toMatchObject({ status: 'NOT RUN', evidenceStatus: 'INCOMPLETE' });
    expect(missing.evidencePassed).toBe(false);
    expect(missing.releasePassed).toBe(false);

    const missingRefs = computeQACaseEvidenceCoverage([testCase], claims, [{ ...runs[0]!, claims: [
      { claimId: 'S-010.1', kind: 'journey', status: 'PASS', configRef: 'artifacts/missing.json', configDigest: 'd'.repeat(64), configVerified: false },
      runs[0]!.claims[1]!,
    ] }], 'local', plan);
    expect(missingRefs.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'INCOMPLETE' });
    expect(missingRefs.releasePassed).toBe(false);

    const mismatched = computeQACaseEvidenceCoverage([testCase], claims, [runs[0]!, {
      ...base, runId: 'run-b', candidateId: 'sha256:candidate-b',
      recordPath: 'runs/run-b.json',
      claims: [{ claimId: 'S-010.2', kind: 'journey', status: 'PASS', configRef: 'artifacts/config.json', configDigest: 'a'.repeat(64), configVerified: true, logRef: 'artifacts/step.log', logDigest: 'b'.repeat(64), logVerified: true }],
    }], 'local', plan);
    expect(mismatched.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'INCOMPLETE' });
    expect(mismatched.releasePassed).toBe(false);

    const unexpectedCandidate = computeQACaseEvidenceCoverage([testCase], claims, runs, 'local', { ...plan, candidateId: 'sha256:approved-candidate' });
    expect(unexpectedCandidate.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'INCOMPLETE' });
    expect(unexpectedCandidate.releasePassed).toBe(false);

    const unexpectedProfile = computeQACaseEvidenceCoverage([testCase], claims, runs, 'local', { ...plan, profile: { ...plan.profile, os: 'darwin-arm64' } });
    expect(unexpectedProfile.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'INCOMPLETE' });
    expect(unexpectedProfile.releasePassed).toBe(false);

    const noPlan = computeQACaseEvidenceCoverage([testCase], claims, runs, 'local');
    expect(noPlan.cases[0]?.steps[0]).toMatchObject({ status: 'PASS', evidenceStatus: 'INCOMPLETE' });
    expect(noPlan.releasePassed).toBe(false);

    const reversed = computeQACaseEvidenceCoverage([testCase], claims, [{
      ...runs[0]!,
      claims: [runs[0]!.claims[1]!, { ...runs[0]!.claims[0]!, status: 'FAIL' }],
    }], 'local', plan);
    expect(reversed.cases[0]?.steps[0]).toMatchObject({ status: 'FAIL', evidenceStatus: 'COMPLETE' });

    const failureWithoutEvidence = computeQACaseEvidenceCoverage([testCase], claims, [runs[0]!, {
      ...base,
      runId: 'run-failed-without-artifacts',
      recordPath: 'runs/run-failed-without-artifacts.json',
      claims: [{ claimId: 'S-010.1', kind: 'journey', status: 'FAIL', configRef: 'artifacts/missing.json', configDigest: 'f'.repeat(64), configVerified: false, logRef: 'artifacts/missing.log', logDigest: 'e'.repeat(64), logVerified: false }],
    }], 'local', plan);
    expect(failureWithoutEvidence.cases[0]?.steps[0]).toMatchObject({ status: 'FAIL', evidenceStatus: 'INCOMPLETE' });
    expect(failureWithoutEvidence.releasePassed).toBe(false);
  });
});
