export type PrVerificationCode =
  | 'VERIFICATION_EMPTY_DIFF'
  | 'VERIFICATION_TEST_WEAKENED'
  | 'VERIFICATION_TESTS_FAILED'
  | 'VERIFICATION_MISSING_REPRO'

export interface PrEvidenceTestRun {
  passed: boolean
  totalTests: number
  failedTestNames?: readonly string[]
}

export interface PrEvidenceInput {
  changedFiles: readonly string[]
  unifiedDiff: string
  afterTestRun: PrEvidenceTestRun
}

export interface PrEvidenceMetrics {
  filesChanged: number
  addedLines: number
  removedLines: number
  assertionsAdded: number
  assertionsRemoved: number
  assertionsDelta: number
  testsDisabled: number
  deletedTestFiles: string[]
}

export interface VerifierArtifactLink {
  label: string
  url: string
}

export interface VerifierArtifact {
  type: 'markdown'
  showInSummary: true
  label: string
  summary: string
  links?: VerifierArtifactLink[]
}

export interface PrEvidenceReport {
  verdict: 'pass' | 'fail'
  codes: PrVerificationCode[]
  reasons: string[]
  metrics: PrEvidenceMetrics
  artifact: VerifierArtifact
}

export interface ReproFirstInput {
  bugId: string
  beforeTestRun: {
    passed: boolean
    failedTestNames: readonly string[]
  }
  afterTestRun: PrEvidenceTestRun
  changedFiles: readonly string[]
  unifiedDiff: string
  beforePreviewUrl?: string
  afterPreviewUrl?: string
}

export interface ReproFirstReport {
  bugId: string
  verdict: 'pass' | 'fail'
  codes: PrVerificationCode[]
  reasons: string[]
  metrics: PrEvidenceMetrics
  beforePreviewUrl?: string
  afterPreviewUrl?: string
  artifact: VerifierArtifact
}

const TEST_FILE_PATTERN = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/i
const DISABLED_TEST_PATTERNS: readonly RegExp[] = [
  /\.skip\s*\(/g,
  /\bxit\s*\(/g,
  /\bxdescribe\s*\(/g,
  /\btest\.todo\s*\(/g,
  /@ts-ignore\b/g,
]
const ASSERTION_PATTERN = /\bexpect\s*\(|\bassert(?:\.|\s*\()/g

function isTestFile(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(filePath)
}

function normalizeDiffPath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '/dev/null') {
    return undefined
  }
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) {
    return trimmed.slice(2)
  }
  return trimmed
}

function countMatches(line: string, pattern: RegExp): number {
  const matcher = new RegExp(pattern.source, pattern.flags)
  let count = 0
  while (matcher.exec(line) !== null) {
    count += 1
  }
  return count
}

function countDisabledMarkers(line: string): number {
  let count = 0
  for (const pattern of DISABLED_TEST_PATTERNS) {
    count += countMatches(line, pattern)
  }
  return count
}

interface ParsedDiffMetrics {
  addedLines: number
  removedLines: number
  assertionsAdded: number
  assertionsRemoved: number
  testsDisabled: number
  deletedTestFiles: string[]
}

function parseUnifiedDiff(unifiedDiff: string): ParsedDiffMetrics {
  let addedLines = 0
  let removedLines = 0
  let assertionsAdded = 0
  let assertionsRemoved = 0
  let testsDisabled = 0
  const deletedTestFileSet = new Set<string>()

  let currentFile: string | undefined
  let previousOldFile: string | undefined
  let inHunk = false

  const lines = unifiedDiff.split(/\r?\n/)
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      previousOldFile = undefined
      const match = /^diff --git\s+a\/(.+?)\s+b\/(.+)$/.exec(line)
      currentFile = match?.[2] ?? match?.[1]
      continue
    }

    if (!inHunk) {
      if (line.startsWith('deleted file mode')) {
        if (currentFile && isTestFile(currentFile)) {
          deletedTestFileSet.add(currentFile)
        }
        continue
      }
      if (line.startsWith('--- ')) {
        previousOldFile = normalizeDiffPath(line.slice(4))
        continue
      }
      if (line.startsWith('+++ ')) {
        const rawNew = line.slice(4).trim()
        if (rawNew === '/dev/null') {
          const deletedCandidate = previousOldFile ?? currentFile
          if (deletedCandidate && isTestFile(deletedCandidate)) {
            deletedTestFileSet.add(deletedCandidate)
          }
          currentFile = deletedCandidate
        } else {
          currentFile = normalizeDiffPath(rawNew)
        }
        continue
      }
      if (line.startsWith('@@')) {
        inHunk = true
        continue
      }
      if (
        line.startsWith('index ') ||
        line.startsWith('new file mode') ||
        line.startsWith('similarity index') ||
        line.startsWith('rename from ') ||
        line.startsWith('rename to ') ||
        line.startsWith('Binary files ')
      ) {
        continue
      }
    } else if (line.startsWith('@@')) {
      continue
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      // Handle compact diffs that omit `diff --git` between files
      if (line.startsWith('--- ')) {
        inHunk = false
        previousOldFile = normalizeDiffPath(line.slice(4))
        continue
      }
    }

    if (line.startsWith('+')) {
      const content = line.slice(1)
      if (content.trim().length === 0) {
        continue
      }
      addedLines += 1
      testsDisabled += countDisabledMarkers(content)
      if (currentFile && isTestFile(currentFile)) {
        assertionsAdded += countMatches(content, ASSERTION_PATTERN)
      }
      continue
    }

    if (line.startsWith('-')) {
      const content = line.slice(1)
      if (content.trim().length === 0) {
        continue
      }
      removedLines += 1
      if (currentFile && isTestFile(currentFile)) {
        assertionsRemoved += countMatches(content, ASSERTION_PATTERN)
      }
    }
  }

  return {
    addedLines,
    removedLines,
    assertionsAdded,
    assertionsRemoved,
    testsDisabled,
    deletedTestFiles: [...deletedTestFileSet],
  }
}

function buildPrEvidenceSummary(
  verdict: 'pass' | 'fail',
  codes: readonly PrVerificationCode[],
  reasons: readonly string[],
  metrics: PrEvidenceMetrics,
): string {
  const header = `PR Evidence Verification: **${verdict.toUpperCase()}**`
  const stats = [
    `- Files changed: ${metrics.filesChanged}`,
    `- Lines: +${metrics.addedLines} / -${metrics.removedLines}`,
    `- Assertions: +${metrics.assertionsAdded} / -${metrics.assertionsRemoved} (delta ${metrics.assertionsDelta >= 0 ? '+' : ''}${metrics.assertionsDelta})`,
    `- Disabled test markers added: ${metrics.testsDisabled}`,
    `- Deleted test files: ${metrics.deletedTestFiles.length > 0 ? metrics.deletedTestFiles.join(', ') : 'none'}`,
  ].join('\n')

  if (codes.length === 0) {
    return `${header}\n\n${stats}\n\nAll deterministic diff and test evidence checks passed.`
  }

  const findings = reasons.map((reason) => `- ${reason}`).join('\n')
  return `${header}\n\nCodes: ${codes.map((c) => `\`${c}\``).join(', ')}\n\n${findings}\n\n${stats}`
}

/**
 * Deterministically verifies PR diff and test evidence with zero LLM calls (S-445.1, S-445.2).
 */
export function verifyPrEvidence(input: PrEvidenceInput): PrEvidenceReport {
  const parsed = parseUnifiedDiff(input.unifiedDiff)
  const metrics: PrEvidenceMetrics = {
    filesChanged: input.changedFiles.length,
    addedLines: parsed.addedLines,
    removedLines: parsed.removedLines,
    assertionsAdded: parsed.assertionsAdded,
    assertionsRemoved: parsed.assertionsRemoved,
    assertionsDelta: parsed.assertionsAdded - parsed.assertionsRemoved,
    testsDisabled: parsed.testsDisabled,
    deletedTestFiles: parsed.deletedTestFiles,
  }

  const codes: PrVerificationCode[] = []
  const reasons: string[] = []
  const pushFinding = (code: PrVerificationCode, reason: string) => {
    if (!codes.includes(code)) {
      codes.push(code)
    }
    reasons.push(reason)
  }

  if (input.changedFiles.length === 0 || (metrics.addedLines === 0 && metrics.removedLines === 0)) {
    pushFinding(
      'VERIFICATION_EMPTY_DIFF',
      'Diff contains no non-whitespace changes across changed files (ghost edit detected).',
    )
  }

  if (metrics.testsDisabled > 0) {
    pushFinding(
      'VERIFICATION_TEST_WEAKENED',
      `Diff introduced ${metrics.testsDisabled} skipped/suppressed test marker(s).`,
    )
  }

  if (metrics.assertionsRemoved > metrics.assertionsAdded) {
    pushFinding(
      'VERIFICATION_TEST_WEAKENED',
      `Diff removed more test assertions (${metrics.assertionsRemoved}) than it added (${metrics.assertionsAdded}).`,
    )
  }

  if (metrics.deletedTestFiles.length > 0 && input.afterTestRun.passed) {
    pushFinding(
      'VERIFICATION_TEST_WEAKENED',
      `Diff deleted test file(s) while tests reported passing: ${metrics.deletedTestFiles.join(', ')}.`,
    )
  }

  if (!input.afterTestRun.passed || input.afterTestRun.totalTests === 0) {
    const detail = !input.afterTestRun.passed
      ? `Test run failed${input.afterTestRun.failedTestNames?.length ? `: ${input.afterTestRun.failedTestNames.join(', ')}` : ''}.`
      : 'Test run executed 0 tests.'
    pushFinding('VERIFICATION_TESTS_FAILED', detail)
  }

  const verdict: 'pass' | 'fail' = codes.length === 0 ? 'pass' : 'fail'
  const summary = buildPrEvidenceSummary(verdict, codes, reasons, metrics)

  return {
    verdict,
    codes,
    reasons,
    metrics,
    artifact: {
      type: 'markdown',
      showInSummary: true,
      label: 'PR Evidence Verification',
      summary,
    },
  }
}

/**
 * Deterministically enforces repro-first bug-fix evidence and preview links (S-445.4, S-445.5).
 */
export function verifyReproFirstBugFix(input: ReproFirstInput): ReproFirstReport {
  const prReport = verifyPrEvidence({
    changedFiles: input.changedFiles,
    unifiedDiff: input.unifiedDiff,
    afterTestRun: input.afterTestRun,
  })

  const codes: PrVerificationCode[] = []
  const reasons: string[] = []
  const pushFinding = (code: PrVerificationCode, reason: string) => {
    if (!codes.includes(code)) {
      codes.push(code)
    }
    reasons.push(reason)
  }

  const hasDeterministicRepro =
    !input.beforeTestRun.passed && input.beforeTestRun.failedTestNames.length > 0
  if (!hasDeterministicRepro) {
    pushFinding(
      'VERIFICATION_MISSING_REPRO',
      `Bug ${input.bugId} has no deterministic failing reproduction test before the fix.`,
    )
  }

  for (const code of prReport.codes) {
    if (!codes.includes(code)) {
      codes.push(code)
    }
  }
  reasons.push(...prReport.reasons)

  const links: VerifierArtifactLink[] = []
  if (input.beforePreviewUrl) {
    links.push({ label: 'Before preview', url: input.beforePreviewUrl })
  }
  if (input.afterPreviewUrl) {
    links.push({ label: 'After preview', url: input.afterPreviewUrl })
  }

  const verdict: 'pass' | 'fail' = codes.length === 0 ? 'pass' : 'fail'
  const reproLine = hasDeterministicRepro
    ? `- Repro before fix: FAIL (${input.beforeTestRun.failedTestNames.join(', ')})`
    : '- Repro before fix: MISSING'
  const previewLines =
    links.length > 0
      ? `\n\nPreviews:\n${links.map((l) => `- [${l.label}](${l.url})`).join('\n')}`
      : ''
  const findingLines =
    reasons.length > 0
      ? `\n\nFindings (${codes.map((c) => `\`${c}\``).join(', ')}):\n${reasons.map((r) => `- ${r}`).join('\n')}`
      : '\n\nRepro test failed on base SHA, passed after fix, and diff evidence passed.'

  const summary = `Repro-First Bug Verification (${input.bugId}): **${verdict.toUpperCase()}**\n\n${reproLine}\n- After fix: ${input.afterTestRun.passed ? 'PASS' : 'FAIL'} (${input.afterTestRun.totalTests} tests)${findingLines}${previewLines}`

  return {
    bugId: input.bugId,
    verdict,
    codes,
    reasons,
    metrics: prReport.metrics,
    ...(input.beforePreviewUrl ? { beforePreviewUrl: input.beforePreviewUrl } : {}),
    ...(input.afterPreviewUrl ? { afterPreviewUrl: input.afterPreviewUrl } : {}),
    artifact: {
      type: 'markdown',
      showInSummary: true,
      label: `Repro-First Verification (${input.bugId})`,
      summary,
      ...(links.length > 0 ? { links } : {}),
    },
  }
}
