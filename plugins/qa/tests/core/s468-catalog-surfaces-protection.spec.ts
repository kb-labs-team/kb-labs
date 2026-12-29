import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { InMemoryDocumentDatabase, mockCache } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { QA_COLLECTIONS, QA_ERROR_CODES, defaultQAConfig, type QAApprovalReceipt } from '../../src/contracts/index.js';
import {
  aggregateQARuns,
  buildQAAgentBrief,
  buildQAOverviewResponse,
  computeCaseChangeDigest,
  discoverProductSurfaces,
  evaluateQAVerification,
  getOrBuildQAIndexSnapshot,
  parseQACatalog,
  resolveClaimTrust,
  resolveEffectiveQAConfig,
} from '../../src/core/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa-s468-core-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('S-468.1 & S-468.2 — QA catalog pipes, quarantined claims, unmapped surfaces, protection, and runs states', () => {
  // case: S-468.1
  it('parses 100% of real workspace scenario Markdown files preserving inline pipes (S-041.6) and password/credentials filenames (S-101, S-216, S-217)', () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..', '..');
    const scenariosDir = join(repoRoot, 'docs', 'qa', 'scenarios');
    const mdFiles = readdirSync(scenariosDir).filter((f) => f.endsWith('.md'));
    const parsed = parseQACatalog(scenariosDir);

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.cases.length).toBe(mdFiles.length);

    const s101 = parsed.cases.find((c) => c.id === 'S-101');
    const s216 = parsed.cases.find((c) => c.id === 'S-216');
    const s217 = parsed.cases.find((c) => c.id === 'S-217');
    expect(s101).toBeDefined();
    expect(s216).toBeDefined();
    expect(s217).toBeDefined();

    const s041 = parsed.cases.find((c) => c.id === 'S-041');
    const step6 = s041?.steps.find((s) => s.id === 'S-041.6');
    expect(step6?.expected).toContain('|');

    const s468 = parsed.cases.find((c) => c.id === 'S-468');
    expect(s468?.scope).toBe('r1');
    expect(s468?.covers).toContain('plugin:@kb-labs/qa');
    expect(s468?.covers).toContain('cli:kb qa brief show');
  });

  // case: S-468.1
  // case: S-468.2
  it('enforces token-bounded surface discovery across plugins/adapters/cli/http, invalidates cache on PASS->FAIL outcome shift, and marks missing custom casesPath incomplete', async () => {
    const repo = createTempRepo();
    mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });
    mkdirSync(join(repo, 'plugins', 'alpha', 'src'), { recursive: true });
    mkdirSync(join(repo, 'adapters', 'redis'), { recursive: true });
    mkdirSync(join(repo, 'e2e', 'alpha'), { recursive: true });

    writeFileSync(
      join(repo, 'adapters', 'redis', 'package.json'),
      JSON.stringify({ name: '@acme/adapters-redis', description: 'Redis cache adapter' }),
    );
    writeFileSync(
      join(repo, 'plugins', 'alpha', 'package.json'),
      JSON.stringify({ name: '@acme/alpha', description: 'Alpha plugin' }),
    );
    writeFileSync(
      join(repo, 'plugins', 'alpha', 'src', 'manifest.ts'),
      `export const manifest = {
        id: '@acme/alpha',
        cli: { commands: [{ path: 'alpha show' }, { path: 'alpha show-admin' }] },
        rest: { routes: [{ method: 'GET', path: '/items' }, { method: 'POST', path: '/items-admin' }] }
      };`,
    );
    writeFileSync(
      join(repo, 'e2e', 'alpha', 'show.spec.ts'),
      `import { test } from '@playwright/test';\ntest('alpha show @S-010.1', async () => {});\n`,
    );
    writeFileSync(
      join(repo, 'docs', 'qa', 'scenarios', 'S-010.md'),
      [
        '---',
        'id: S-010',
        'title: Alpha show',
        'persona: developer',
        'area: plugins',
        'priority: P0',
        'status: active',
        'release: true',
        'modes: [local]',
        'surfaces: [cli, api]',
        'covers:',
        '  - plugin:@acme/alpha',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-010.1 | Run `kb alpha show` and `GET /v1/plugins/@acme/alpha/items` | Returns alpha items |',
      ].join('\n'),
    );

    const cache = mockCache();
    const passStatuses = new Map<string, Map<string, 'PASS' | 'FAIL'>>([
      ['local-linux', new Map([['S-010.1', 'PASS']])],
      ['local-macos', new Map([['S-010.1', 'PASS']])],
    ]);
    const snapPass = await getOrBuildQAIndexSnapshot({
      cwd: repo,
      cache,
      stepStatusesByProfile: passStatuses,
    });
    expect(buildQAOverviewResponse(snapPass, [], 0).verdict).toBe('ready');

    // Token-bounded discovery: `kb alpha show` MUST NOT falsely mark `kb alpha show-admin` as covered!
    const unmappedIds = snapPass.unmappedSurfaces.map((s) => s.id);
    expect(unmappedIds).toContain('cli:kb alpha show-admin');
    expect(unmappedIds).toContain('adapter:@acme/adapters-redis');
    expect(unmappedIds).not.toContain('cli:kb alpha show');

    // Outcome shift PASS -> FAIL with identical map sizes MUST bust the cached snapshot and flip verdict to blocked!
    const failStatuses = new Map<string, Map<string, 'PASS' | 'FAIL'>>([
      ['local-linux', new Map([['S-010.1', 'PASS']])],
      ['local-macos', new Map([['S-010.1', 'FAIL']])],
    ]);
    const snapFail = await getOrBuildQAIndexSnapshot({
      cwd: repo,
      cache,
      stepStatusesByProfile: failStatuses,
    });
    expect(buildQAOverviewResponse(snapFail, [], 0).verdict).toBe('blocked');
    expect(snapFail.caseItems[0]?.verification).toBe('failed');

    // Missing custom casesPath fails closed with completeness: 'incomplete' (never masquerades as intentional empty repo)
    const missingCustomSnap = await getOrBuildQAIndexSnapshot({
      cwd: repo,
      cache,
      runtimeConfig: { ...defaultQAConfig, casesPath: 'docs/qa/nonexistent-folder' },
    });
    expect(missingCustomSnap.completeness).toBe('incomplete');
    expect(buildQAOverviewResponse(missingCustomSnap, [], 0).verdict).toBe('incomplete');
  });

  // case: S-468.1
  it('quarantines p0_core_suite.go as untrusted, reconciles 100% of catalog cases, and discovers unmapped public surfaces', async () => {
    const repo = createTempRepo();
    mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });
    mkdirSync(join(repo, 'plugins', 'alpha', 'src'), { recursive: true });
    mkdirSync(join(repo, 'tools', 'kb-journey', 'suites', 'installer'), { recursive: true });

    writeFileSync(
      join(repo, 'plugins', 'alpha', 'package.json'),
      JSON.stringify({ name: '@acme/alpha', description: 'Alpha plugin' }),
    );
    writeFileSync(
      join(repo, 'plugins', 'alpha', 'src', 'manifest.ts'),
      `export const manifest = { id: '@acme/alpha', cli: { commands: [{ path: 'alpha show' }, { path: 'alpha secret export' }] } };`,
    );

    writeFileSync(
      join(repo, 'docs', 'qa', 'scenarios', 'S-010.md'),
      [
        '---',
        'id: S-010',
        'title: Alpha show command',
        'persona: developer',
        'area: plugins',
        'priority: P0',
        'status: active',
        'release: true',
        'modes: [local, secured]',
        'surfaces: [cli]',
        'covers:',
        '  - plugin:@acme/alpha',
        '  - cli:kb alpha show',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-010.1 | Run `kb alpha show | head -n 1` | Output prints `alpha \\| ready` |',
      ].join('\n'),
    );

    writeFileSync(
      join(repo, 'docs', 'qa', 'scenarios', 'S-011.md'),
      [
        '---',
        'id: S-011',
        'title: Archived legacy alpha case',
        'persona: developer',
        'area: plugins',
        'priority: P2',
        'status: historical',
        'superseded_by: S-010',
        'release: false',
        'modes: [local]',
        'surfaces: [cli]',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-011.1 | Legacy | Replaced |',
      ].join('\n'),
    );

    // Quarantined journey claim in p0_core_suite.go must NOT satisfy trusted release readiness
    writeFileSync(
      join(repo, 'tools', 'kb-journey', 'suites', 'installer', 'p0_core_suite.go'),
      `package installer\nfunc register(suite *Suite) { suite.Step("fake", []string{"S-010.1"}, nil) }\n`,
    );

    const cache = mockCache();
    const snapshot = await getOrBuildQAIndexSnapshot({ cwd: repo, cache });
    const overview = buildQAOverviewResponse(snapshot, [], 0);

    expect(
      overview.counts.inReleaseCases +
        overview.counts.outsideReleaseCases +
        overview.counts.archivedCases,
    ).toBe(overview.counts.totalCases);
    expect(overview.counts.totalCases).toBe(2);
    expect(overview.counts.quarantinedClaims).toBe(1);
    expect(resolveClaimTrust({ source: 'tools/kb-journey/suites/installer/p0_core_suite.go' })).toBe('untrusted');
    expect(snapshot.cases.find((c) => c.id === 'S-010')?.steps[0]?.expected).toBe('Output prints `alpha | ready`');
    expect(snapshot.caseItems.find((c) => c.id === 'S-010')?.verification).toBe('no-run');
    expect(overview.verdict).toBe('blocked');

    const surfaces = discoverProductSurfaces(repo, snapshot.cases, snapshot.claims);
    const unmappedIds = surfaces.filter((s) => s.coveredByCaseIds.length === 0).map((s) => s.id);
    expect(unmappedIds).toContain('cli:kb alpha secret export');
    expect(unmappedIds).not.toContain('cli:kb alpha show');

    const brief = buildQAAgentBrief(snapshot, { paths: ['plugins/alpha'] });
    expect(brief.cases.map((c) => c.id)).toContain('S-010');
    expect(brief.unmappedSurfaces.map((s) => s.id)).toContain('cli:kb alpha secret export');
  });

  // case: S-468.5
  it('returns neutral empty verdict (never green 0/0) when a repository has zero product cases', async () => {
    const emptyRepo = createTempRepo();
    const snapshot = await getOrBuildQAIndexSnapshot({ cwd: emptyRepo, cache: mockCache() });
    const overview = buildQAOverviewResponse(snapshot, [], 0);

    expect(overview.counts.totalCases).toBe(0);
    expect(overview.verdict).toBe('empty');
  });

  // case: S-468.2
  it('enforces asymmetric identity-aware set inclusion (base <= current), blocks unapproved edits, unlocks on matching receipt, and invalidates stale receipts', () => {
    const repo = createTempRepo();
    const { config, policyDigest } = resolveEffectiveQAConfig(repo, defaultQAConfig);

    const baseCase = {
      id: 'S-100',
      title: 'Base release guarantee',
      persona: 'developer',
      area: 'qa',
      priority: 'P0' as const,
      status: 'active' as const,
      release: true,
      modes: ['local' as const, 'secured' as const],
      surfaces: ['cli' as const],
      file: 'docs/qa/scenarios/S-100.md',
      steps: [
        { id: 'S-100.1', action: 'Run verify', expected: 'Exits 0 cleanly', line: 10 },
      ],
    };
    const baseClaims = [
      { id: 'S-100.1', stepId: 'S-100.1', kind: 'e2e' as const, source: 'e2e/qa/verify.spec.ts', line: 4 },
    ];

    // 1. Pure test/step addition passes automatically without human review
    const strengthenedCases = [
      {
        ...baseCase,
        steps: [
          ...baseCase.steps,
          { id: 'S-100.2', action: 'Run negative check', expected: 'Exits 1 with QA_GATE_FAILED', line: 11 },
        ],
      },
    ];
    const strengthenedClaims = [
      ...baseClaims,
      { id: 'S-100.2', stepId: 'S-100.2', kind: 'e2e' as const, source: 'e2e/qa/verify.spec.ts', line: 12 },
    ];

    const addedReport = evaluateQAVerification({
      cwd: repo,
      baseSha: 'base111',
      headSha: 'head222',
      baseCases: [baseCase],
      baseClaims,
      currentCases: strengthenedCases,
      currentClaims: strengthenedClaims,
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: 'cat1',
      unmappedSurfaces: [],
    });
    expect(addedReport.ok).toBe(true);
    expect(addedReport.protection.monotonicAddition).toBe(true);
    expect(addedReport.protection.addedObligations).toBe(1);

    // 2. Weakening expectation without approval fails with QA_REVIEW_REQUIRED (even if total count grows!)
    const editedCase = {
      ...baseCase,
      steps: [
        { id: 'S-100.1', action: 'Run verify', expected: 'Exits 0 or skips silently', line: 10 },
        { id: 'S-100.2', action: 'Extra check', expected: 'Passes', line: 11 },
      ],
    };
    const blockedReport = evaluateQAVerification({
      cwd: repo,
      baseSha: 'base111',
      headSha: 'head333',
      baseCases: [baseCase],
      baseClaims,
      currentCases: [editedCase],
      currentClaims: strengthenedClaims,
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: 'cat2',
      unmappedSurfaces: [],
    });
    expect(blockedReport.ok).toBe(false);
    expect(blockedReport.errorCode).toBe(QA_ERROR_CODES.REVIEW_REQUIRED);

    // 3. Matching human approval receipt unlocks the exact approved digest (bound to both Markdown expectations and trusted claim owners)
    const validReceipt: QAApprovalReceipt = {
      schema: 'kb.qa-approval/v1',
      proposalId: 'prop_1',
      repositoryId: 'repo_1',
      projectId: 'prj_1',
      caseId: 'S-100',
      changeDigest: computeCaseChangeDigest(editedCase, strengthenedClaims, repo),
      policyDigest,
      selectedOption: 'update_expectation',
      decidedByPrincipalId: 'user:founder',
      decidedByUserId: 'founder',
      decidedAt: '2026-12-29T18:00:00.000Z',
      receiptDigest: 'abc',
    };
    const unlockedReport = evaluateQAVerification({
      cwd: repo,
      baseSha: 'base111',
      headSha: 'head333',
      baseCases: [baseCase],
      baseClaims,
      currentCases: [editedCase],
      currentClaims: strengthenedClaims,
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: 'cat2',
      unmappedSurfaces: [],
      approvalReceipts: [validReceipt],
    });
    expect(unlockedReport.ok).toBe(true);
    expect(unlockedReport.protection.approvedByReceipts).toEqual(['prop_1']);

    // 3b. Removing a trusted claim owner after receipt issuance invalidates the receipt with QA_APPROVAL_STALE (cannot reuse earlier expectation receipt to drop tests!)
    const ownerRemovedAfterReceiptReport = evaluateQAVerification({
      cwd: repo,
      baseSha: 'base111',
      headSha: 'head334',
      baseCases: [baseCase],
      baseClaims,
      currentCases: [editedCase],
      currentClaims: [
        // S-100.1 lost its trusted e2e/qa/verify.spec.ts claim!
        { id: 'S-100.2', stepId: 'S-100.2', kind: 'e2e' as const, source: 'e2e/qa/verify.spec.ts', line: 12 },
      ],
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: 'cat2',
      unmappedSurfaces: [],
      approvalReceipts: [validReceipt],
    });
    expect(ownerRemovedAfterReceiptReport.ok).toBe(false);
    expect(ownerRemovedAfterReceiptReport.errorCode).toBe(QA_ERROR_CODES.APPROVAL_STALE);

    // 4. Subsequent edit after approval invalidates stale receipt with QA_APPROVAL_STALE
    const postApprovalDriftCase = {
      ...editedCase,
      steps: [
        { id: 'S-100.1', action: 'Run verify', expected: 'Sneaky extra relaxation after approval', line: 10 },
      ],
    };
    const staleReport = evaluateQAVerification({
      cwd: repo,
      baseSha: 'base111',
      headSha: 'head444',
      baseCases: [baseCase],
      baseClaims,
      currentCases: [postApprovalDriftCase],
      currentClaims: baseClaims,
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: 'cat3',
      unmappedSurfaces: [],
      approvalReceipts: [validReceipt],
    });
    expect(staleReport.ok).toBe(false);
    expect(staleReport.errorCode).toBe(QA_ERROR_CODES.APPROVAL_STALE);
  });

  // case: S-468.2
  it('distinguishes empty (0 runs, comparedAt: null), insufficientHistory (1 run), and compared (>=2 runs) without Invalid Date', async () => {
    const repo = createTempRepo();
    const db = new InMemoryDocumentDatabase();

    const empty = await aggregateQARuns({ cwd: repo, projectId: 'prj_test', db });
    expect(empty.response.comparisonState).toBe('empty');
    expect(empty.response.comparedAt).toBeNull();
    expect(empty.response.hasRegressions).toBe(false);

    await db.insertOne(QA_COLLECTIONS.RUNS, {
      projectId: 'prj_test',
      runId: 'run-1',
      runner: 'kb-journey',
      profileId: 'local-linux',
      mode: 'local',
      commitSha: '1111111',
      branch: 'main',
      verifiedCount: 10,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 1200,
      finishedAt: '2026-12-29T17:00:00.000Z',
      status: 'passed',
      failures: [],
    });

    const single = await aggregateQARuns({ cwd: repo, projectId: 'prj_test', db });
    expect(single.response.comparisonState).toBe('insufficientHistory');
    expect(single.response.comparedAt).toBe('2026-12-29T17:00:00.000Z');
    expect(single.response.previousComparedAt).toBeNull();

    await db.insertOne(QA_COLLECTIONS.RUNS, {
      projectId: 'prj_test',
      runId: 'run-2',
      runner: 'kb-journey',
      profileId: 'secured-linux',
      mode: 'secured',
      commitSha: '2222222',
      branch: 'main',
      verifiedCount: 9,
      failedCount: 1,
      skippedCount: 0,
      durationMs: 1500,
      finishedAt: '2026-12-29T18:00:00.000Z',
      status: 'failed',
      failures: [
        {
          id: 'run-2:S-100.1',
          runId: 'run-2',
          caseId: 'S-100',
          stepId: 'S-100.1',
          title: 'Step S-100.1 failed',
          specPath: 'e2e/qa.spec.ts',
          profileId: 'secured-linux',
          reason: 'failed',
          lastSeenAt: '2026-12-29T18:00:00.000Z',
        },
      ],
    });

    const compared = await aggregateQARuns({ cwd: repo, projectId: 'prj_test', db });
    expect(compared.response.comparisonState).toBe('compared');
    expect(compared.response.comparedAt).toBe('2026-12-29T18:00:00.000Z');
    expect(compared.response.previousComparedAt).toBe('2026-12-29T17:00:00.000Z');
    expect(compared.response.hasRegressions).toBe(true);
    expect(JSON.stringify(compared.response)).not.toContain('Invalid Date');
  });
});
