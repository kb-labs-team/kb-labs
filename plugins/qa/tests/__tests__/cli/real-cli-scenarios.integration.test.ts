import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../../../..');
const CLI_BIN = join(WORKSPACE_ROOT, 'cli', 'bin', 'dist', 'bin.js');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

interface CliExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

function runWorkspaceQaCli(cwd: string, kbHome: string, args: string[]): CliExecResult {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      KB_PLATFORM_ROOT: WORKSPACE_ROOT,
      KB_HOME: kbHome,
      KB_PROJECT_ROOT: cwd,
      NO_COLOR: '1',
    },
  });

  let parsed: Record<string, unknown> | null = null;
  const trimmed = (res.stdout ?? '').trim();
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      const lines = trimmed.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i]!.trim().startsWith('{')) {
          try {
            parsed = JSON.parse(lines.slice(i).join('\n')) as Record<string, unknown>;
            break;
          } catch {
            // keep scanning
          }
        }
      }
    }
  }

  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    json: parsed,
  };
}

function unwrapData<T = Record<string, unknown>>(res: CliExecResult): T {
  const payload = res.json;
  if (!payload) {
    throw new Error(`Expected JSON stdout from CLI, got status=${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  if ('data' in payload && payload.data && typeof payload.data === 'object') {
    return payload.data as T;
  }
  return payload as unknown as T;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Real Workspace CLI End-to-End QA Scenarios (zero mocks)', () => {
  // case: S-468.1
  // case: S-468.5
  it('executes real kb qa CLI on 0-case and populated Git repositories with password/credentials filenames, inline pipes, unmapped commands, and quarantined suites', () => {
      const repo = makeTempDir('qa-real-cli-repo-');
      const kbHome = makeTempDir('qa-real-cli-home-');

      git(repo, ['init']);
      git(repo, ['config', 'user.email', 'qa-test@kb-labs.local']);
      git(repo, ['config', 'user.name', 'QA Scenario Runner']);

      mkdirSync(join(repo, '.kb'), { recursive: true });
      writeFileSync(
        join(repo, '.kb', 'kb.config.jsonc'),
        JSON.stringify(
          {
            plugins: {
              qa: {
                casesPath: 'docs/qa/scenarios',
                gates: {
                  requireCaseForNewSurfaces: true,
                  requireFailureProofForNewE2e: true,
                  autoAllowTestAdditions: true,
                },
              },
            },
          },
          null,
          2,
        ),
      );
      mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });

      // 1. Empty repository (0 cases) returns empty case list cleanly
      const emptyList = runWorkspaceQaCli(repo, kbHome, ['qa', 'cases', 'list', '--json']);
      expect(emptyList.status).toBe(0);
      expect(unwrapData(emptyList)).toMatchObject({
        schema: 'kb.qa-case-list/v1',
        cases: [],
        diagnostics: [],
      });

      // 2. Seed password/credentials scenario filenames, inline pipes, outside-release, historical, plugin manifest, and quarantined claim
      mkdirSync(join(repo, 'plugins', 'auth', 'src'), { recursive: true });
      writeFileSync(
        join(repo, 'plugins', 'auth', 'package.json'),
        JSON.stringify({ name: '@acme/auth', description: 'Auth plugin' }),
      );
      writeFileSync(
        join(repo, 'plugins', 'auth', 'src', 'manifest.ts'),
        `export const manifest = { id: '@acme/auth', cli: { commands: [{ path: 'auth password change' }, { path: 'auth token revoke' }] } };\n`,
      );

      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-101-change-own-password.md'),
        [
          '---',
          'id: S-101',
          'title: Change own password safely',
          'persona: developer',
          'area: auth',
          'priority: P0',
          'status: active',
          'release: true',
          'modes: [local, secured]',
          'surfaces: [cli]',
          'covers:',
          '  - plugin:@acme/auth',
          '  - cli:kb auth password change',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-101.1 | Run `kb auth password change | head -n 1` | Output prints `updated \\| active` |',
          '',
        ].join('\n'),
      );

      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-102-credentials-rotation.md'),
        [
          '---',
          'id: S-102',
          'title: Rotate stored credentials',
          'persona: admin',
          'area: auth',
          'priority: P1',
          'status: active',
          'release: false',
          'scope: post-r1',
          'modes: [secured]',
          'surfaces: [cli]',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-102.1 | Rotate credentials | Old token invalidated |',
          '',
        ].join('\n'),
      );

      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-103-legacy-auth.md'),
        [
          '---',
          'id: S-103',
          'title: Legacy auth flow',
          'persona: developer',
          'area: auth',
          'priority: P2',
          'status: historical',
          'superseded_by: S-101',
          'release: false',
          'modes: [local]',
          'surfaces: [cli]',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-103.1 | Old command | Replaced by S-101 |',
          '',
        ].join('\n'),
      );

      mkdirSync(join(repo, 'tools', 'kb-journey', 'suites', 'installer'), { recursive: true });
      writeFileSync(
        join(repo, 'tools', 'kb-journey', 'suites', 'installer', 'p0_core_suite.go'),
        `package installer\nfunc reg(s *Suite) { s.Step("fake", []string{"S-101.1"}, nil) }\n`,
      );

      mkdirSync(join(repo, 'e2e', 'auth'), { recursive: true });
      writeFileSync(
        join(repo, 'e2e', 'auth', 'password.spec.ts'),
        `import { test } from '@playwright/test';\ntest('rotates password @S-101.1', async () => {});\n`,
      );

      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'seed scenarios and surfaces']);

      // 3. Verify strictPermissions fs-shim reads S-101-change-own-password.md & S-102-credentials-rotation.md and preserves inline pipes
      const briefRes = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'brief',
        'show',
        '--paths',
        'plugins/auth',
        '--json',
      ]);
      expect(briefRes.status, briefRes.stderr || briefRes.stdout).toBe(0);
      const brief = unwrapData<{
        schema: string;
        cases: Array<{ id: string; steps: Array<{ id: string; action: string; expected: string }> }>;
        unmappedSurfaces: Array<{ id: string }>;
      }>(briefRes);
      expect(brief.schema).toBe('kb.qa-brief/v1');
      const s101 = brief.cases.find((c) => c.id === 'S-101');
      expect(s101).toBeDefined();
      expect(s101?.steps[0]?.action).toContain('| head -n 1');
      expect(s101?.steps[0]?.expected).toContain('| active');
      expect(brief.unmappedSurfaces.map((s) => s.id)).toContain('cli:kb auth token revoke');

      // 4. Inventory reports Release 1 local + secured policy
      const invRes = runWorkspaceQaCli(repo, kbHome, ['qa', 'cases', 'inventory', 'show', '--json']);
      expect(invRes.status, invRes.stderr || invRes.stdout).toBe(0);
      const inv = unwrapData<{
        schema: string;
        policy: { release1: { requiredModes: string[] } };
        totals: { cases: number };
      }>(invRes);
      expect(inv.schema).toBe('kb.qa-case-evidence-inventory/v2');
      expect(inv.policy.release1.requiredModes).toEqual(['local', 'secured']);
      expect(inv.totals.cases).toBe(3); // 100% catalog reconciliation across S-101, S-102, S-103
  }, 60_000);

  // case: S-468.2
  // case: S-468.3
  it('enforces Git base->head protection (monotonic additions pass, unapproved expectation edits fail with QA_REVIEW_REQUIRED), creates idempotent proposals, and rejects deleted/forbidden CLI commands', () => {
      const repo = makeTempDir('qa-real-cli-protect-');
      const kbHome = makeTempDir('qa-real-cli-protect-home-');

      git(repo, ['init']);
      git(repo, ['config', 'user.email', 'qa-test@kb-labs.local']);
      git(repo, ['config', 'user.name', 'QA Scenario Runner']);

      mkdirSync(join(repo, '.kb'), { recursive: true });
      writeFileSync(
        join(repo, '.kb', 'kb.config.jsonc'),
        JSON.stringify(
          {
            plugins: {
              qa: {
                casesPath: 'docs/qa/scenarios',
                gates: {
                  requireCaseForNewSurfaces: true,
                  requireFailureProofForNewE2e: false,
                  autoAllowTestAdditions: true,
                },
              },
            },
          },
          null,
          2,
        ),
      );

      mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });
      mkdirSync(join(repo, 'plugins', 'billing', 'src'), { recursive: true });
      mkdirSync(join(repo, 'e2e', 'billing'), { recursive: true });

      writeFileSync(
        join(repo, 'plugins', 'billing', 'package.json'),
        JSON.stringify({ name: '@acme/billing' }),
      );
      writeFileSync(
        join(repo, 'plugins', 'billing', 'src', 'manifest.ts'),
        `export const manifest = { id: '@acme/billing', cli: { commands: [{ path: 'billing invoice show' }] } };\n`,
      );
      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-200-billing.md'),
        [
          '---',
          'id: S-200',
          'title: Show billing invoice',
          'persona: admin',
          'area: billing',
          'priority: P0',
          'status: active',
          'release: true',
          'modes: [local, secured]',
          'surfaces: [cli]',
          'covers:',
          '  - plugin:@acme/billing',
          '  - cli:kb billing invoice show',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-200.1 | Run `kb billing invoice show` | Displays exact invoice total |',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'e2e', 'billing', 'invoice.spec.ts'),
        `import { test, expect } from '@playwright/test';\ntest('shows invoice @S-200.1', async ({ request }) => { expect(request).toBeDefined(); });\n`,
      );
      writeFileSync(
        join(repo, 'e2e', 'billing', 'invoice-secured.spec.ts'),
        `import { test, expect } from '@playwright/test';\ntest('shows invoice in secured mode @S-200.1', async ({ request }) => { expect(request).toBeDefined(); });\n`,
      );

      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'clean baseline']);
      const baseSha = git(repo, ['rev-parse', 'HEAD']);

      // 1. Clean baseline passes static protection, while explicitly reporting readiness.ready === false (0 verified obligations without runs)
      const cleanVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(cleanVerify.status, cleanVerify.stderr || cleanVerify.stdout).toBe(0);
      expect(unwrapData(cleanVerify)).toMatchObject({
        schema: 'kb.qa-verify/v1',
        ok: true,
        readiness: {
          ready: false,
          totalObligations: 3,
          verifiedObligations: 0,
        },
      });

      // 1b. Release readiness verification (--require-evidence) fails closed with QA_EVIDENCE_INCOMPLETE when 0 runs exist
      const noRunsReadyVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--require-evidence',
        '--json',
      ]);
      expect(noRunsReadyVerify.status).not.toBe(0);
      expect(noRunsReadyVerify.stdout + noRunsReadyVerify.stderr).toContain('QA_EVIDENCE_INCOMPLETE');

      // 1c. Invalid --base or --head revision fails closed with QA_GATE_FAILED (never falls back to current obligations)
      const invalidBaseVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        'deadbeef99999999999999999999999999999999',
        '--json',
      ]);
      expect(invalidBaseVerify.status).not.toBe(0);
      expect(invalidBaseVerify.stdout + invalidBaseVerify.stderr).toContain('QA_GATE_FAILED');

      const invalidHeadVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--head',
        'deadbeef99999999999999999999999999999999',
        '--json',
      ]);
      expect(invalidHeadVerify.status).not.toBe(0);
      expect(invalidHeadVerify.stdout + invalidHeadVerify.stderr).toContain('QA_GATE_FAILED');

      // 1d. Candidate-bound release evidence matrix: candidate-less v3, legacy v2, missing secured-linux, mismatched candidate, failing run, and full PASS
      mkdirSync(join(repo, '.kb', 'qa', 'runs'), { recursive: true });
      // Candidate-less v3 and legacy v2 artifacts must NEVER yield readiness.ready === true
      writeFileSync(
        join(repo, '.kb', 'qa', 'runs', 'candidateless-local-linux.json'),
        JSON.stringify({
          schema: 'kb.qa-case-run/v3',
          runId: 'candidateless-1',
          mode: 'local',
          profile: { os: 'linux-x64', runtime: 'node-24', surface: 'cli' },
          claims: [{ claimId: 'S-200.1', kind: 'e2e', status: 'PASS' }],
        }),
      );
      writeFileSync(
        join(repo, '.kb', 'qa', 'runs', 'legacy-v2-secured.json'),
        JSON.stringify({
          schema: 'kb.qa-case-run/v2',
          runId: 'legacy-v2-1',
          mode: 'secured',
          candidateId: 'sha256:cand-v1',
          profile: { os: 'linux-x64', runtime: 'node-24', surface: 'cli' },
          claims: [{ claimId: 'S-200.1', kind: 'e2e', status: 'PASS' }],
        }),
      );
      const candidatelessVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--require-evidence',
        '--json',
      ]);
      expect(candidatelessVerify.status).not.toBe(0);
      expect(candidatelessVerify.stdout + candidatelessVerify.stderr).toContain('QA_EVIDENCE_INCOMPLETE');
      rmSync(join(repo, '.kb', 'qa', 'runs', 'candidateless-local-linux.json'), { force: true });
      rmSync(join(repo, '.kb', 'qa', 'runs', 'legacy-v2-secured.json'), { force: true });
      const writeCaseRun = (
        fileName: string,
        mode: 'local' | 'secured',
        os: string,
        candidateId: string,
        status: 'PASS' | 'FAIL',
      ) => {
        writeFileSync(
          join(repo, '.kb', 'qa', 'runs', fileName),
          JSON.stringify({
            schema: 'kb.qa-case-run/v3',
            runId: fileName.replace(/\.json$/, ''),
            mode,
            candidateId,
            profile: { os, runtime: 'node-24', surface: 'cli' },
            claims: [{ claimId: 'S-200.1', kind: 'e2e', status }],
          }),
        );
      };

      // Local Linux + macOS only (secured-linux missing) -> QA_EVIDENCE_INCOMPLETE
      writeCaseRun('local-linux.json', 'local', 'linux-x64', 'sha256:cand-v1', 'PASS');
      writeCaseRun('local-macos.json', 'local', 'darwin-arm64', 'sha256:cand-v1', 'PASS');
      const missingSecuredVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--require-evidence',
        '--candidate',
        'sha256:cand-v1',
        '--json',
      ]);
      expect(missingSecuredVerify.status).not.toBe(0);
      expect(missingSecuredVerify.stdout + missingSecuredVerify.stderr).toContain('QA_EVIDENCE_INCOMPLETE');
      expect(missingSecuredVerify.stdout + missingSecuredVerify.stderr).toContain('secured-linux');

      // Mismatched candidate on secured-linux -> QA_EVIDENCE_INCOMPLETE
      writeCaseRun('secured-linux.json', 'secured', 'linux-x64', 'sha256:cand-STALE', 'PASS');
      const mismatchedCandidateVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--require-evidence',
        '--candidate',
        'sha256:cand-v1',
        '--json',
      ]);
      expect(mismatchedCandidateVerify.status).not.toBe(0);
      expect(mismatchedCandidateVerify.stdout + mismatchedCandidateVerify.stderr).toContain('QA_EVIDENCE_INCOMPLETE');

      // Failing run on secured-linux -> fails even without --require-evidence with QA_GATE_FAILED
      writeCaseRun('secured-linux.json', 'secured', 'linux-x64', 'sha256:cand-v1', 'FAIL');
      const failedRunVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(failedRunVerify.status).not.toBe(0);
      expect(failedRunVerify.stdout + failedRunVerify.stderr).toContain('QA_GATE_FAILED');

      // Complete candidate-bound PASS across local-linux, local-macos, and secured-linux -> readiness.ready === true!
      writeCaseRun('secured-linux.json', 'secured', 'linux-x64', 'sha256:cand-v1', 'PASS');
      const completeReadyVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--require-evidence',
        '--candidate',
        'sha256:cand-v1',
        '--json',
      ]);
      expect(completeReadyVerify.status, completeReadyVerify.stderr || completeReadyVerify.stdout).toBe(0);
      expect(unwrapData(completeReadyVerify)).toMatchObject({
        ok: true,
        readiness: {
          ready: true,
          totalObligations: 3,
          verifiedObligations: 3,
          observedCandidates: ['sha256:cand-v1'],
        },
      });
      rmSync(join(repo, '.kb', 'qa', 'runs'), { recursive: true, force: true });

      // 1e. Deleting one of two trusted E2E claim files protecting S-200.1 fails closed with QA_REVIEW_REQUIRED (P0.2)
      rmSync(join(repo, 'e2e', 'billing', 'invoice-secured.spec.ts'));
      const droppedVerifierVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(droppedVerifierVerify.status).not.toBe(0);
      expect(droppedVerifierVerify.stdout + droppedVerifierVerify.stderr).toContain('QA_REVIEW_REQUIRED');
      // Restore second trusted verifier
      writeFileSync(
        join(repo, 'e2e', 'billing', 'invoice-secured.spec.ts'),
        `import { test, expect } from '@playwright/test';\ntest('shows invoice in secured mode @S-200.1', async ({ request }) => { expect(request).toBeDefined(); });\n`,
      );

      // 1f. Introducing a new unmapped public CLI command fails closed with QA_GATE_FAILED (P0.3)
      writeFileSync(
        join(repo, 'plugins', 'billing', 'src', 'manifest.ts'),
        `export const manifest = { id: '@acme/billing', cli: { commands: [{ path: 'billing invoice show' }, { path: 'billing refund issue' }] } };\n`,
      );
      const unmappedSurfaceVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(unmappedSurfaceVerify.status).not.toBe(0);
      expect(unmappedSurfaceVerify.stdout + unmappedSurfaceVerify.stderr).toContain('QA_GATE_FAILED');
      expect(unmappedSurfaceVerify.stdout + unmappedSurfaceVerify.stderr).toContain('cli:kb billing refund issue');
      // Restore manifest before monotonic addition check
      writeFileSync(
        join(repo, 'plugins', 'billing', 'src', 'manifest.ts'),
        `export const manifest = { id: '@acme/billing', cli: { commands: [{ path: 'billing invoice show' }] } };\n`,
      );

      // 2. Monotonic test + step addition passes automatically without human bottleneck
      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-200-billing.md'),
        [
          '---',
          'id: S-200',
          'title: Show billing invoice',
          'persona: admin',
          'area: billing',
          'priority: P0',
          'status: active',
          'release: true',
          'modes: [local, secured]',
          'surfaces: [cli]',
          'covers:',
          '  - plugin:@acme/billing',
          '  - cli:kb billing invoice show',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-200.1 | Run `kb billing invoice show` | Displays exact invoice total |',
          '| S-200.2 | Pass unknown invoice ID | Fails with 404 NOT_FOUND |',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'e2e', 'billing', 'invoice.spec.ts'),
        [
          `import { test } from '@playwright/test';`,
          `test('shows invoice @S-200.1', async () => {});`,
          `test('rejects unknown invoice @S-200.2', async () => {});`,
          '',
        ].join('\n'),
      );

      const addedVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(addedVerify.status, addedVerify.stderr || addedVerify.stdout).toBe(0);
      expect(unwrapData(addedVerify)).toMatchObject({
        ok: true,
        protection: {
          monotonicAddition: true,
        },
      });

      // 3. Unapproved expectation change on S-200.1 fails closed with QA_REVIEW_REQUIRED
      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-200-billing.md'),
        [
          '---',
          'id: S-200',
          'title: Show billing invoice',
          'persona: admin',
          'area: billing',
          'priority: P0',
          'status: active',
          'release: true',
          'modes: [local, secured]',
          'surfaces: [cli]',
          'covers:',
          '  - plugin:@acme/billing',
          '  - cli:kb billing invoice show',
          '---',
          '',
          '## Steps',
          '| # | Action | Expected |',
          '|---|---|---|',
          '| S-200.1 | Run `kb billing invoice show` | Displays approximate estimate or skips |',
          '',
        ].join('\n'),
      );

      const weakenedVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--json',
      ]);
      expect(weakenedVerify.status).not.toBe(0);
      expect(weakenedVerify.stdout + weakenedVerify.stderr).toContain('QA_REVIEW_REQUIRED');

      // 3b. Explicit --head <baseSha> materializes the Git commit independently (ignoring dirty weakened working tree AND dirty baseline files)
      mkdirSync(join(repo, 'plugins', 'qa', 'src', 'core', 'cases'), { recursive: true });
      writeFileSync(
        join(repo, 'plugins', 'qa', 'src', 'core', 'cases', 'release-claim-baseline.json'),
        JSON.stringify({ entries: ['S-999.9'] }), // stale baseline in dirty working tree would fail if leaked into --head!
      );
      const explicitHeadVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--base',
        baseSha,
        '--head',
        baseSha,
        '--json',
      ]);
      expect(explicitHeadVerify.status, explicitHeadVerify.stderr || explicitHeadVerify.stdout).toBe(0);
      expect(unwrapData(explicitHeadVerify)).toMatchObject({
        ok: true,
        baseSha,
        headSha: baseSha,
      });
      rmSync(join(repo, 'plugins', 'qa'), { recursive: true, force: true });

      // 4. Agent opens an idempotent review proposal via CLI and lists it
      const prop1 = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'proposal',
        'create',
        '--case',
        'S-200',
        '--reason',
        'Split draft invoice estimate into separate step',
        '--json',
      ]);
      expect(prop1.status, prop1.stderr || prop1.stdout).toBe(0);
      const created1 = unwrapData<{ id: string; status: string }>(prop1);
      expect(created1.status).toBe('pending');

      const prop2 = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'proposal',
        'create',
        '--case',
        'S-200',
        '--reason',
        'Split draft invoice estimate into separate step',
        '--json',
      ]);
      expect(prop2.status).toBe(0);
      const created2 = unwrapData<{ id: string }>(prop2);
      expect(created2.id).toBe(created1.id);

      const listPending = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'proposal',
        'list',
        '--status',
        'pending',
        '--json',
      ]);
      expect(listPending.status).toBe(0);
      const listed = unwrapData<{ pendingCount: number; items: Array<{ id: string }> }>(listPending);
      expect(listed.pendingCount).toBe(1);
      expect(listed.items[0]?.id).toBe(created1.id);

      // 5. Legacy `kb qa run` and forbidden `kb qa proposal decide` CLI commands do not exist (assert exact unknown-command failure, not accidental crash)
      const deletedQaRun = runWorkspaceQaCli(repo, kbHome, ['qa', 'run', '--json']);
      expect(deletedQaRun.status).not.toBe(0);
      expect(deletedQaRun.stdout + deletedQaRun.stderr).toMatch(/unknown|not found|invalid command|available commands/i);

      const forbiddenCliDecide = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'proposal',
        'decide',
        '--id',
        created1.id,
        '--action',
        'accept',
        '--json',
      ]);
      expect(forbiddenCliDecide.status).not.toBe(0);
      expect(forbiddenCliDecide.stdout + forbiddenCliDecide.stderr).toMatch(/unknown|not found|invalid command|available commands/i);

      // 6. Quarantined-only release claim (p0_core_suite.go without trusted E2E/Journey claim) fails closed with QA_EVIDENCE_INCOMPLETE
      rmSync(join(repo, 'e2e', 'billing'), { recursive: true, force: true });
      mkdirSync(join(repo, 'tools', 'kb-journey', 'suites', 'installer'), { recursive: true });
      writeFileSync(
        join(repo, 'tools', 'kb-journey', 'suites', 'installer', 'p0_core_suite.go'),
        `package installer\nfunc reg(s *Suite) { s.Step("fake", []string{"S-200.1"}, nil) }\n`,
      );
      const quarantinedOnlyVerify = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'verify',
        'run',
        '--json',
      ]);
      expect(quarantinedOnlyVerify.status).not.toBe(0);
      expect(quarantinedOnlyVerify.stdout + quarantinedOnlyVerify.stderr).toContain('QA_EVIDENCE_INCOMPLETE');
  }, 90_000);

  // case: S-315.2
  // case: S-468.1
  it('verifies kb.qa-case-run/v3 SHA-256 artifact digests via real CLI, fails closed on tampered logs, and ingests flaky shards', () => {
      const repo = makeTempDir('qa-real-cli-evidence-');
      const kbHome = makeTempDir('qa-real-cli-evidence-home-');

      mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });
      mkdirSync(join(repo, 'tools', 'kb-journey', 'suites', 'smoke'), { recursive: true });
      mkdirSync(join(repo, 'runs'), { recursive: true });

      writeFileSync(
        join(repo, 'docs', 'qa', 'scenarios', 'S-310-smoke.md'),
        [
          '---',
          'id: S-310',
          'title: Smoke journey',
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
          '| S-310.1 | Execute smoke journey | Exits 0 with v3 evidence |',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'tools', 'kb-journey', 'suites', 'smoke', 'smoke_suite.go'),
        'package smoke\nfunc register(s *Suite) { s.Step("smoke", []string{"S-310.1"}, nil) }\n',
      );

      const cfgBody = '{"mode":"local","secret":"[REDACTED]"}\n';
      const logBody = 'journey step S-310.1 passed cleanly\n';
      writeFileSync(join(repo, 'runs', 'config.json'), cfgBody);
      writeFileSync(join(repo, 'runs', 'step.log'), logBody);

      writeFileSync(
        join(repo, 'plan.json'),
        JSON.stringify({
          schema: 'kb.qa-evidence-plan/v1',
          mode: 'local',
          candidateId: 'cand-1',
          profile: { os: 'darwin-arm64', runtime: 'node-24', surface: 'cli' },
        }),
      );
      writeFileSync(
        join(repo, 'runs', 'run.json'),
        JSON.stringify({
          schema: 'kb.qa-case-run/v3',
          runId: 'run-smoke-1',
          mode: 'local',
          candidateId: 'cand-1',
          profile: { os: 'darwin-arm64', runtime: 'node-24', surface: 'cli' },
          claims: [
            {
              claimId: 'S-310.1',
              kind: 'journey',
              status: 'PASS',
              configRef: 'config.json',
              configDigest: createHash('sha256').update(cfgBody).digest('hex'),
              logRef: 'step.log',
              logDigest: createHash('sha256').update(logBody).digest('hex'),
            },
          ],
        }),
      );

      const validCov = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'coverage',
        'show',
        '--evidence',
        '--evidence-plan',
        'plan.json',
        '--run',
        'runs/run.json',
        '--level',
        'release',
        '--mode',
        'local',
        '--json',
      ]);
      expect(validCov.status, validCov.stderr || validCov.stdout).toBe(0);
      expect(unwrapData(validCov)).toMatchObject({
        schema: 'kb.qa-case-coverage/v2',
        releasePassed: true,
        evidencePassed: true,
      });

      // Tamper with step.log after digesting -> must fail closed!
      writeFileSync(join(repo, 'runs', 'step.log'), 'tampered log content\n');
      const tamperedCov = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'coverage',
        'show',
        '--evidence',
        '--evidence-plan',
        'plan.json',
        '--run',
        'runs/run.json',
        '--level',
        'release',
        '--mode',
        'local',
        '--json',
      ]);
      expect(tamperedCov.status).not.toBe(0);
      expect(tamperedCov.stdout + tamperedCov.stderr).toContain('evidence=INCOMPLETE');

      // Real flaky shard ingestion across 2 runs (passing -> failing/flaky transition) and agent listing
      const shardsPassDir = makeTempDir('qa-flaky-shards-pass-');
      mkdirSync(join(shardsPassDir, 'flaky-report-studio-0'), { recursive: true });
      writeFileSync(
        join(shardsPassDir, 'flaky-report-studio-0', 'flaky-report.json'),
        JSON.stringify([
          {
            suite: 'studio',
            spec: 'qa.spec.ts',
            testId: 'QA-1',
            title: 'opens QA overview',
            outcome: 'passed',
            attempts: [{ status: 'passed', retry: 0, durationMs: 520 }],
          },
        ]),
      );
      const ingestPassRes = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'e2e',
        'flaky',
        'update',
        '--ingest',
        shardsPassDir,
        '--json',
      ]);
      expect(ingestPassRes.status, ingestPassRes.stderr || ingestPassRes.stdout).toBe(0);

      const shardsDir = makeTempDir('qa-flaky-shards-');
      mkdirSync(join(shardsDir, 'flaky-report-studio-1'), { recursive: true });
      writeFileSync(
        join(shardsDir, 'flaky-report-studio-1', 'flaky-report.json'),
        JSON.stringify([
          {
            suite: 'studio',
            spec: 'qa.spec.ts',
            testId: 'QA-1',
            title: 'opens QA overview',
            outcome: 'failed',
            attempts: [
              {
                status: 'failed',
                retry: 0,
                durationMs: 4200,
                errorCategory: 'infra-timeout',
                errorMessage: 'SECRET_STACK_DETAIL_DO_NOT_LEAK_IN_OVERVIEW',
              },
            ],
          },
        ]),
      );

      const ingestRes = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'e2e',
        'flaky',
        'update',
        '--ingest',
        shardsDir,
        '--json',
      ]);
      expect(ingestRes.status, ingestRes.stderr || ingestRes.stdout).toBe(0);

      const listFlaky = runWorkspaceQaCli(repo, kbHome, [
        'qa',
        'e2e',
        'flaky',
        'list',
        '--agent',
        '--json',
      ]);
      expect(listFlaky.status, listFlaky.stderr || listFlaky.stdout).toBe(0);
      expect(listFlaky.stdout).toContain('studio/qa.spec.ts#QA-1');
      expect(listFlaky.stdout).not.toContain('SECRET_STACK_DETAIL_DO_NOT_LEAK_IN_OVERVIEW');
  }, 60_000);
});
