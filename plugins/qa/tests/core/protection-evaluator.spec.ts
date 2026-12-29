import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QA_ERROR_CODES, defaultQAConfig } from '../../src/contracts/index.js';
import {
  buildProtectedObligations,
  evaluateQAVerification,
  materializeGitRevisionForQA,
  resolveEffectiveQAConfig,
} from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('protection-evaluator & materializeGitRevisionForQA', () => {
  // case: S-468.2
  it('extracts long PAX >100-char scenario paths from Git archives and rejects invalid revision syntax', () => {
    const repo = mkdtempSync(join(tmpdir(), 'qa-prot-git-'));
    tempDirs.push(repo);
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'qa@kb-labs.local'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'QA Spec'], { cwd: repo, stdio: 'ignore' });

    mkdirSync(join(repo, 'docs/qa/scenarios'), { recursive: true });
    const longFileName =
      'S-401-very-long-password-and-credentials-scenario-filename-exceeding-one-hundred-ustar-characters-limit.md';
    writeFileSync(
      join(repo, 'docs/qa/scenarios', longFileName),
      [
        '---',
        'id: S-401',
        'title: Long PAX scenario',
        'persona: developer',
        'area: auth',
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
        '| S-401.1 | Verify PAX extraction | Scenario loads cleanly |',
      ].join('\n'),
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'long pax path'], { cwd: repo, stdio: 'ignore' });

    expect(materializeGitRevisionForQA(repo, '--malicious-flag').ok).toBe(false);
    expect(materializeGitRevisionForQA(repo, 'nonexistent-branch').ok).toBe(false);

    const head = materializeGitRevisionForQA(repo, 'HEAD');
    expect(head.ok).toBe(true);
    expect(head.cases.map((c) => c.id)).toEqual(['S-401']);

    const { config, policyDigest } = resolveEffectiveQAConfig(repo, defaultQAConfig);
    const obligations = buildProtectedObligations(head.cases, head.claims, config);
    expect(obligations).toHaveLength(1);

    const badPlanReport = evaluateQAVerification({
      cwd: repo,
      baseSha: null,
      headSha: head.sha,
      currentCases: head.cases,
      currentClaims: head.claims,
      catalogDiagnostics: [],
      claimDiagnostics: [],
      releaseClaimDiagnostics: [],
      config,
      policyDigest,
      catalogDigest: head.catalogDigest!,
      unmappedSurfaces: [],
      evidencePlanProfiles: ['unknown-profile'],
    });
    expect(badPlanReport.ok).toBe(false);
    expect(badPlanReport.errorCode).toBe(QA_ERROR_CODES.POLICY_INVALID);
  });
});
