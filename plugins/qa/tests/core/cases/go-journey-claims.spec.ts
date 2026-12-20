import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QACase } from '../../../src/contracts/index.js';
import { scanQACaseClaims } from '../../../src/core/cases/claims.js';

const temporaryDirectories: string[] = [];

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'qa-go-journey-claims-'));
  temporaryDirectories.push(directory);
  return directory;
}

function makeCase(id: string): QACase {
  return {
    id,
    title: `Case ${id}`,
    persona: 'solo-developer',
    area: 'marketplace',
    priority: 'P0',
    status: 'active',
    release: true,
    modes: ['local'],
    surfaces: ['cli'],
    file: `docs/qa/scenarios/${id}.md`,
    steps: [
      { id: `${id}.1`, action: 'Step one', expected: 'First outcome', line: 1 },
      { id: `${id}.2`, action: 'Step two', expected: 'Second outcome', line: 2 },
    ],
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Go journey case claim scanning', () => {
  it('emits journey claims for registered Go step declarations under tools/kb-journey/suites without false positives', () => {
    const directory = fixture();
    const testCase = makeCase('S-016');
    const suitesRoot = join(directory, 'tools', 'kb-journey', 'suites');
    const nestedDir = join(suitesRoot, 'marketplace');
    const otherGoDir = join(directory, 'tools', 'other');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(otherGoDir, { recursive: true });

    writeFileSync(join(suitesRoot, 'top.go'), [
      'package suites',
      'func RegisterTop(s *Suite) {',
      '\ts.Step("top-level", []string{"S-016.1"}, nil)',
      '}',
    ].join('\n'));

    writeFileSync(join(nestedDir, 'install.go'), [
      'package marketplace',
      '// s.Step("commented", []string{"S-016.2"}, nil)',
      '/* Cases: []string{"S-016.2"} */',
      'func (s *Suite) Step(name string, cases []string, fn func()) {}',
      'func Register(s *Suite) {',
      '\t_ = "s.Step(\\"quoted\\", []string{\\"S-016.2\\"}, nil)"',
      '\t_ = `Cases: []string{"S-016.2"}`',
      '\t_ = helper("ignored", []string{"S-016.2"})',
      '\t_ = Spec{OtherCases: []string{"S-016.2"}}',
      '\ts.Step("install", []string{"S-016.1"}, func() {',
      '\t\thelper("nested", []string{"S-016.2"})',
      '\t})',
      '\ts.Step("multi", []string{',
      '\t\t"S-016.1",',
      '\t\t// "S-016.2",',
      '\t\t/* "S-016.2", */',
      '\t\t"S-016.2",',
      '\t}, nil)',
      '\t_ = StepDef{',
      '\t\tCases: []string{',
      '\t\t\t"S-016.1",',
      '\t\t\t`S-016.2`,',
      '\t\t},',
      '\t}',
      '\ts.Step("wrapped", StepDef{Cases: []string{"S-016.1"}})',
      '\t_ = func() rune { return \'{\' }()',
      '}',
    ].join('\n'));

    writeFileSync(join(otherGoDir, 'outside.go'), [
      'package other',
      'func Register(s *Suite) {',
      '\ts.Step("outside", []string{"S-016.1"}, nil)',
      '\t_ = StepDef{Cases: []string{"S-016.2"}}',
      '}',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);
    expect(scanned.diagnostics).toEqual([]);

    const topClaims = scanned.claims.filter(claim => claim.source.endsWith('suites/top.go'));
    expect(topClaims.map(claim => [claim.stepId, claim.kind, claim.line])).toEqual([
      ['S-016.1', 'journey', 3],
    ]);

    const nestedClaims = scanned.claims.filter(claim => claim.source.endsWith('marketplace/install.go'));
    expect(nestedClaims.map(claim => [claim.stepId, claim.kind, claim.line])).toEqual([
      ['S-016.1', 'journey', 10],
      ['S-016.1', 'journey', 13],
      ['S-016.2', 'journey', 13],
      ['S-016.1', 'journey', 20],
      ['S-016.2', 'journey', 20],
      ['S-016.1', 'journey', 25],
    ]);

    expect(scanned.claims.filter(claim => claim.source.endsWith('other/outside.go'))).toEqual([]);
  });

  it('keeps Go *_test.go files under tools/kb-journey/suites as unit-only claims', () => {
    const directory = fixture();
    const testCase = makeCase('S-016');
    const nestedDir = join(directory, 'tools', 'kb-journey', 'suites', 'marketplace');
    mkdirSync(nestedDir, { recursive: true });

    writeFileSync(join(nestedDir, 'install_test.go'), [
      'package marketplace',
      '// case: S-016.1',
      'func TestInstallHelper(t *testing.T) {',
      '\ts.Step("not journey", []string{"S-016.2"}, nil)',
      '\t_ = StepDef{Cases: []string{"S-016.2"}}',
      '}',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims).toEqual([
      expect.objectContaining({
        id: 'S-016.1',
        stepId: 'S-016.1',
        kind: 'unit',
        testName: 'TestInstallHelper',
      }),
    ]);
  });

  it('preserves existing Python journey and TS/Go unit claim scanning behavior', () => {
    const directory = fixture();
    const testCase = makeCase('S-010');
    const journeyDir = join(directory, 'e2e', 'journey');
    const unitDir = join(directory, 'claims');
    mkdirSync(journeyDir, { recursive: true });
    mkdirSync(unitDir, { recursive: true });

    writeFileSync(join(journeyDir, 'journey.py'), [
      'journey.step("multi", "capability", action,',
      '    cases=["S-010.1", "S-010.2"])',
      'exact_step("S-010.2", action, "single helper claim")',
      'journey.blocked("fallback", "capability", reason, cases=["S-010.1"])',
    ].join('\n'));

    writeFileSync(join(unitDir, 'flow.test.ts'), [
      '// case: S-010.1',
      "it('unit install', () => {})",
    ].join('\n'));

    writeFileSync(join(unitDir, 'claim_test.go'), [
      'package claims',
      '// case: S-010.2',
      'func TestInstall(t *testing.T) {}',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [testCase]);
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims.map(claim => [claim.stepId, claim.kind])).toEqual([
      ['S-010.2', 'unit'],
      ['S-010.1', 'unit'],
      ['S-010.1', 'journey'],
      ['S-010.2', 'journey'],
      ['S-010.2', 'journey'],
    ]);
  });

  it('scans declarative *.journey.yaml specs under tools/kb-journey/suites and excludes steps/*.step.yaml and other YAML', () => {
    const directory = fixture();
    const s016 = makeCase('S-016');
    const pc001 = makeCase('PC-001');
    const suitesRoot = join(directory, 'tools', 'kb-journey', 'suites');
    const nestedDir = join(suitesRoot, 'marketplace');
    const stepsDir = join(directory, 'tools', 'kb-journey', 'steps');
    const otherDir = join(directory, 'other');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(stepsDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    writeFileSync(join(nestedDir, 'install.journey.yaml'), [
      'name: marketplace-install',
      '# cases: [S-016.2]',
      'description: "cases: [S-016.2]"',
      'case: [S-016.2]',
      'other_cases: [S-016.2]',
      'script: |',
      '  cases:',
      '    - S-016.2',
      'steps:',
      '  - name: inline',
      '    cases: [S-016.1, "S-016.2", \'PC-001.1\'] # ignored S-016.2',
      '  - name: block',
      '    cases:',
      '      # full-line comment S-016.2',
      '      - S-016.1 # inline comment ignored S-016.2',
      '      - "S-016.2"',
      '      - \'PC-001.2\'',
      '  - cases:',
      '      - S-016.1',
      '    name: list-item-key',
      '  - name: multiline-flow',
      '    cases: [',
      '      S-016.1, # inline comment',
      '      "PC-001.1",',
      '    ]',
    ].join('\n'));

    writeFileSync(join(stepsDir, 'install.step.yaml'), [
      'name: reusable-step',
      'cases: [S-016.1, S-016.2]',
    ].join('\n'));

    writeFileSync(join(suitesRoot, 'config.yaml'), [
      'cases: [S-016.1]',
    ].join('\n'));

    writeFileSync(join(suitesRoot, 'alt.journey.yml'), [
      'cases: [S-016.1]',
    ].join('\n'));

    writeFileSync(join(otherDir, 'outside.journey.yaml'), [
      'cases: [S-016.1]',
    ].join('\n'));

    const scanned = scanQACaseClaims(directory, [s016, pc001]);
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims.map(claim => [claim.source.replace(`${directory}/`, ''), claim.stepId, claim.kind, claim.line])).toEqual([
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.1', 'journey', 11],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.2', 'journey', 11],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'PC-001.1', 'journey', 11],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.1', 'journey', 15],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.2', 'journey', 16],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'PC-001.2', 'journey', 17],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.1', 'journey', 19],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'S-016.1', 'journey', 23],
      [expect.stringContaining('marketplace/install.journey.yaml'), 'PC-001.1', 'journey', 24],
    ]);
  });

  it('discovers Go and YAML journey claims through symlinked directories without looping on cycles', () => {
    const targetRoot = fixture();
    const stagedRoot = fixture();
    const s016 = makeCase('S-016');
    const suitesRoot = join(targetRoot, 'tools', 'kb-journey', 'suites', 'mind');
    mkdirSync(suitesRoot, { recursive: true });
    writeFileSync(join(suitesRoot, 'rag.go'), [
      'package mind',
      'func Register(s *Suite) {',
      '\ts.Step("rag-go", []string{"S-016.1"}, nil)',
      '}',
    ].join('\n'));
    writeFileSync(join(suitesRoot, 'rag.journey.yaml'), [
      'steps:',
      '  - name: rag-yaml',
      '    cases: [S-016.2]',
    ].join('\n'));

    symlinkSync(join(targetRoot, 'tools'), join(stagedRoot, 'tools'), 'dir');
    symlinkSync(stagedRoot, join(stagedRoot, 'loop'), 'dir');

    const scanned = scanQACaseClaims(stagedRoot, [s016]);
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.claims.map(claim => [claim.stepId, claim.kind, claim.source.replace(`${stagedRoot}/`, '')])).toEqual([
      ['S-016.1', 'journey', expect.stringContaining('tools/kb-journey/suites/mind/rag.go')],
      ['S-016.2', 'journey', expect.stringContaining('tools/kb-journey/suites/mind/rag.journey.yaml')],
    ]);
  });
});
