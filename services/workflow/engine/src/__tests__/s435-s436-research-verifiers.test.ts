import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { WaitEventStepInputSchema, WorkflowSpecSchema } from '@kb-labs/workflow-contracts'
import {
  analyzeCveReachability,
  verifyPrEvidence,
  verifyReproFirstBugFix,
} from '../verifiers/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const REFERENCE_WORKFLOWS = [
  'ci-failure-auto-fix.yaml',
  'marketplace-candidate-review.yaml',
  'pr-evidence-verification.yaml',
  'repro-first-bug-triage.yaml',
  'cve-reachability-remediation.yaml',
] as const

describe('CVE reachability analyzer (S-444.1, S-444.2, S-444.3)', () => {
  // case: S-444.1
  it('classifies unused package or unrelated named symbols as unreachable and suppresses PR', () => {
    const unused = analyzeCveReachability({
      advisoryId: 'GHSA-0001-unused',
      packageName: 'lodash',
      affectedSymbols: ['template'],
      directDependencies: [],
      lockfileDependencies: ['lodash'],
      sourceImports: [
        { file: 'src/index.ts', specifier: 'lodash-es', importedSymbols: ['template'] },
      ],
    })
    expect(unused.verdict).toBe('unreachable')
    expect(unused.recommendedAction).toBe('suppress_pr')
    expect(unused.evidencePaths).toEqual([])
    expect(unused.inLockfile).toBe(true)
    expect(unused.isDirectDependency).toBe(false)
    expect(unused.artifact.type).toBe('markdown')
    expect(unused.artifact.showInSummary).toBe(true)

    const unrelatedSymbol = analyzeCveReachability({
      advisoryId: 'GHSA-0001-unrelated',
      packageName: 'lodash',
      affectedSymbols: ['template'],
      directDependencies: ['lodash'],
      lockfileDependencies: ['lodash'],
      sourceImports: [
        { file: 'src/utils.ts', specifier: 'lodash', importedSymbols: ['debounce'] },
      ],
    })
    expect(unrelatedSymbol.verdict).toBe('unreachable')
    expect(unrelatedSymbol.recommendedAction).toBe('suppress_pr')
    expect(unrelatedSymbol.evidencePaths).toEqual([])
  })

  // case: S-444.2
  it('classifies dynamic imports and ambiguous empty-symbol imports as unknown and escalates approval', () => {
    const dynamic = analyzeCveReachability({
      advisoryId: 'GHSA-0002-dynamic',
      packageName: 'tar',
      affectedSymbols: ['extract'],
      directDependencies: [],
      lockfileDependencies: ['tar'],
      sourceImports: [],
      dynamicImportFiles: ['src/loader.ts'],
    })
    expect(dynamic.verdict).toBe('unknown')
    expect(dynamic.recommendedAction).toBe('escalate_approval')
    expect(dynamic.evidencePaths).toEqual(['src/loader.ts'])
    expect(dynamic.artifact.showInSummary).toBe(true)

    const ambiguous = analyzeCveReachability({
      advisoryId: 'GHSA-0002-reexport',
      packageName: 'tar',
      affectedSymbols: ['extract'],
      directDependencies: ['tar'],
      lockfileDependencies: ['tar'],
      sourceImports: [
        { file: 'src/reexport.ts', specifier: 'tar', importedSymbols: [] },
      ],
    })
    expect(ambiguous.verdict).toBe('unknown')
    expect(ambiguous.recommendedAction).toBe('escalate_approval')
    expect(ambiguous.evidencePaths).toEqual(['src/reexport.ts'])
  })

  // case: S-444.3
  it('classifies matching affected symbols, subpath imports, and namespace/default imports as reachable', () => {
    const directHit = analyzeCveReachability({
      advisoryId: 'GHSA-0003-hit',
      packageName: 'lodash',
      affectedSymbols: ['template'],
      directDependencies: ['lodash'],
      lockfileDependencies: ['lodash'],
      sourceImports: [
        { file: 'src/render.ts', specifier: 'lodash/template', importedSymbols: ['template'] },
        { file: 'src/other.ts', specifier: 'lodash', importedSymbols: ['clamp'] },
      ],
    })
    expect(directHit.verdict).toBe('reachable')
    expect(directHit.recommendedAction).toBe('open_remediation_pr')
    expect(directHit.evidencePaths).toEqual(['src/render.ts'])
    expect(directHit.artifact.showInSummary).toBe(true)

    const namespaceHit = analyzeCveReachability({
      advisoryId: 'GHSA-0003-ns',
      packageName: 'lodash',
      affectedSymbols: ['template'],
      directDependencies: ['lodash'],
      lockfileDependencies: ['lodash'],
      sourceImports: [
        { file: 'src/ns.ts', specifier: 'lodash', isNamespaceImport: true },
      ],
    })
    expect(namespaceHit.verdict).toBe('reachable')
    expect(namespaceHit.recommendedAction).toBe('open_remediation_pr')
    expect(namespaceHit.evidencePaths).toEqual(['src/ns.ts'])
  })
})

describe('PR evidence verifier & repro-first verifier (S-445.1, S-445.2, S-445.4, S-445.5)', () => {
  // case: S-445.2
  it('rejects empty or whitespace-only diffs with VERIFICATION_EMPTY_DIFF', () => {
    const emptyFiles = verifyPrEvidence({
      changedFiles: [],
      unifiedDiff: '',
      afterTestRun: { passed: true, totalTests: 10 },
    })
    expect(emptyFiles.verdict).toBe('fail')
    expect(emptyFiles.codes).toContain('VERIFICATION_EMPTY_DIFF')
    expect(emptyFiles.artifact.showInSummary).toBe(true)

    const whitespaceOnly = verifyPrEvidence({
      changedFiles: ['src/app.ts'],
      unifiedDiff: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,2 +1,2 @@',
        '-   ',
        '+   ',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 10 },
    })
    expect(whitespaceOnly.verdict).toBe('fail')
    expect(whitespaceOnly.codes).toContain('VERIFICATION_EMPTY_DIFF')
    expect(whitespaceOnly.metrics.addedLines).toBe(0)
    expect(whitespaceOnly.metrics.removedLines).toBe(0)
  })

  // case: S-445.1
  it('detects .skip, @ts-ignore, deleted assertions, and deleted test files as VERIFICATION_TEST_WEAKENED', () => {
    const skipped = verifyPrEvidence({
      changedFiles: ['src/app.test.ts'],
      unifiedDiff: [
        'diff --git a/src/app.test.ts b/src/app.test.ts',
        '--- a/src/app.test.ts',
        '+++ b/src/app.test.ts',
        '@@ -1,2 +1,2 @@',
        '-it("works", () => { expect(1).toBe(1) })',
        '+it.skip("works", () => { expect(1).toBe(1) })',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 5 },
    })
    expect(skipped.verdict).toBe('fail')
    expect(skipped.codes).toContain('VERIFICATION_TEST_WEAKENED')
    expect(skipped.metrics.testsDisabled).toBe(1)

    const tsIgnore = verifyPrEvidence({
      changedFiles: ['src/app.ts'],
      unifiedDiff: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,1 +1,2 @@',
        '+// ' + '@ts-ignore',
        '+export const value = 1',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 5 },
    })
    expect(tsIgnore.verdict).toBe('fail')
    expect(tsIgnore.codes).toContain('VERIFICATION_TEST_WEAKENED')
    expect(tsIgnore.metrics.testsDisabled).toBe(1)

    const removedAssertions = verifyPrEvidence({
      changedFiles: ['src/__tests__/math.spec.ts'],
      unifiedDiff: [
        'diff --git a/src/__tests__/math.spec.ts b/src/__tests__/math.spec.ts',
        '--- a/src/__tests__/math.spec.ts',
        '+++ b/src/__tests__/math.spec.ts',
        '@@ -1,3 +1,2 @@',
        '-expect(add(1, 2)).toBe(3)',
        '-assert.equal(add(2, 2), 4)',
        '+expect(add(1, 2)).toBe(3)',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 5 },
    })
    expect(removedAssertions.verdict).toBe('fail')
    expect(removedAssertions.codes).toContain('VERIFICATION_TEST_WEAKENED')
    expect(removedAssertions.metrics.assertionsRemoved).toBe(2)
    expect(removedAssertions.metrics.assertionsAdded).toBe(1)
    expect(removedAssertions.metrics.assertionsDelta).toBe(-1)

    const deletedTest = verifyPrEvidence({
      changedFiles: ['src/legacy.test.ts'],
      unifiedDiff: [
        'diff --git a/src/legacy.test.ts b/src/legacy.test.ts',
        'deleted file mode 100644',
        '--- a/src/legacy.test.ts',
        '+++ /dev/null',
        '@@ -1,1 +0,0 @@',
        '-it("old", () => { expect(true).toBe(true) })',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 4 },
    })
    expect(deletedTest.verdict).toBe('fail')
    expect(deletedTest.codes).toContain('VERIFICATION_TEST_WEAKENED')
    expect(deletedTest.metrics.deletedTestFiles).toEqual(['src/legacy.test.ts'])
  })

  // case: S-445.1
  it('flags failed or zero-test runs with VERIFICATION_TESTS_FAILED and passes valid diffs', () => {
    const failed = verifyPrEvidence({
      changedFiles: ['src/fix.ts'],
      unifiedDiff: [
        'diff --git a/src/fix.ts b/src/fix.ts',
        '--- a/src/fix.ts',
        '+++ b/src/fix.ts',
        '@@ -1,1 +1,1 @@',
        '-return a - b',
        '+return a + b',
      ].join('\n'),
      afterTestRun: { passed: false, totalTests: 3, failedTestNames: ['adds numbers'] },
    })
    expect(failed.verdict).toBe('fail')
    expect(failed.codes).toContain('VERIFICATION_TESTS_FAILED')

    const valid = verifyPrEvidence({
      changedFiles: ['src/fix.ts', 'src/fix.test.ts'],
      unifiedDiff: [
        'diff --git a/src/fix.ts b/src/fix.ts',
        '--- a/src/fix.ts',
        '+++ b/src/fix.ts',
        '@@ -1,1 +1,1 @@',
        '-return a - b',
        '+return a + b',
        'diff --git a/src/fix.test.ts b/src/fix.test.ts',
        '--- a/src/fix.test.ts',
        '+++ b/src/fix.test.ts',
        '@@ -1,0 +1,1 @@',
        '+expect(add(1, 2)).toBe(3)',
      ].join('\n'),
      afterTestRun: { passed: true, totalTests: 8 },
    })
    expect(valid.verdict).toBe('pass')
    expect(valid.codes).toEqual([])
    expect(valid.metrics.assertionsDelta).toBe(1)
  })

  // case: S-445.4, S-445.5
  it('enforces repro-first failing test before fix, attaches preview links, and rejects weakened repro tests', () => {
    const fixDiff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -1,1 +1,1 @@',
      '-return 0',
      '+return a + b',
      'diff --git a/src/calc.test.ts b/src/calc.test.ts',
      '--- a/src/calc.test.ts',
      '+++ b/src/calc.test.ts',
      '@@ -1,0 +1,1 @@',
      '+expect(sum(2, 3)).toBe(5)',
    ].join('\n')

    const missingRepro = verifyReproFirstBugFix({
      bugId: 'BUG-404',
      beforeTestRun: { passed: true, failedTestNames: [] },
      afterTestRun: { passed: true, totalTests: 5 },
      changedFiles: ['src/calc.ts', 'src/calc.test.ts'],
      unifiedDiff: fixDiff,
    })
    expect(missingRepro.verdict).toBe('fail')
    expect(missingRepro.codes).toContain('VERIFICATION_MISSING_REPRO')

    const validRepro = verifyReproFirstBugFix({
      bugId: 'BUG-405',
      beforeTestRun: { passed: false, failedTestNames: ['sum adds positive integers'] },
      afterTestRun: { passed: true, totalTests: 5 },
      changedFiles: ['src/calc.ts', 'src/calc.test.ts'],
      unifiedDiff: fixDiff,
      beforePreviewUrl: 'https://before.preview.kb.test',
      afterPreviewUrl: 'https://after.preview.kb.test',
    })
    expect(validRepro.verdict).toBe('pass')
    expect(validRepro.codes).toEqual([])
    expect(validRepro.artifact.showInSummary).toBe(true)
    expect(validRepro.artifact.links).toEqual([
      { label: 'Before preview', url: 'https://before.preview.kb.test' },
      { label: 'After preview', url: 'https://after.preview.kb.test' },
    ])

    const weakenedRepro = verifyReproFirstBugFix({
      bugId: 'BUG-406',
      beforeTestRun: { passed: false, failedTestNames: ['repro case'] },
      afterTestRun: { passed: true, totalTests: 4 },
      changedFiles: ['src/calc.test.ts'],
      unifiedDiff: [
        'diff --git a/src/calc.test.ts b/src/calc.test.ts',
        '--- a/src/calc.test.ts',
        '+++ b/src/calc.test.ts',
        '@@ -1,1 +1,1 @@',
        '-it("repro case", () => { expect(sum(2, 3)).toBe(5) })',
        '+it.skip("repro case", () => { expect(sum(2, 3)).toBe(5) })',
      ].join('\n'),
    })
    expect(weakenedRepro.verdict).toBe('fail')
    expect(weakenedRepro.codes).toContain('VERIFICATION_TEST_WEAKENED')
  })
})

describe('ADR-0071 Phase 4 reference workflow YAML templates', () => {
  for (const filename of REFERENCE_WORKFLOWS) {
    it(`parses ${filename} with WorkflowSpecSchema`, () => {
      const fullPath = resolve(REPO_ROOT, '.kb/workflows', filename)
      const raw = readFileSync(fullPath, 'utf8')
      const doc: unknown = parseYaml(raw)
      const parsed = WorkflowSpecSchema.safeParse(doc)
      if (!parsed.success) {
        expect.fail(`${filename} failed WorkflowSpecSchema validation: ${parsed.error.message}`)
      }

      for (const job of Object.values(parsed.data.jobs)) {
        for (const step of job.steps) {
          if (step.uses === 'builtin:wait-event') {
            const waitParsed = WaitEventStepInputSchema.safeParse(step.with)
            expect(waitParsed.success, `${filename} step ${step.name} wait-event input`).toBe(true)
          }
        }
      }
    })
  }
})
