import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  checkClaudeSettingsJson,
  checkForbiddenPath,
  inspectClaudePreToolUse,
  sanitizeSecrets,
  scanTextForSecrets,
} from './secret-guard.mjs';
import { sanitizeSecrets as workflowSanitizeSecrets } from '../../.kb/workflows/scripts/lib/kb.mjs';

const SCRIPT_PATH = resolve(fileURLToPath(new URL('./secret-guard.mjs', import.meta.url)));

// Construct secret-shaped strings dynamically so static secret scanners never flag this test file.
const FAKE_GHO = ['gho', 'A'.repeat(36)].join('_');
const FAKE_GH_PAT = ['github', 'pat', 'B'.repeat(22) + '_' + 'C'.repeat(20)].join('_');
const FAKE_OPENAI_PROJ = ['sk', 'proj', 'Z'.repeat(38)].join('-');
const FAKE_ANTHROPIC = ['sk', 'ant', 'api03', 'Y'.repeat(32)].join('-');
const FAKE_AWS = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const FAKE_AGE = ['AGE', 'SECRET', 'KEY', '1' + 'q'.repeat(58)].join('-');
const FAKE_KB = ['kb', 'app', 'k9m2p5q8r1s4t7u0v3w6x9y2'].join('_');
const FAKE_KBL_PAT = ['kbl', 'pat', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('_');
const FAKE_KBL_HOST = ['kbl', 'host', 'm1n2o3p4q5r6s7t8u9v0w1x2'].join('_');
const FAKE_KBRT = ['kbrt', 'z1y2x3w4v5u6t7s8r9q0p1o2'].join('_');
const FAKE_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');
const FAKE_PEM_HEADER = ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const FAKE_PEM_FOOTER = ['-----END', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const FAKE_DB_PASS = 'RealSup3rS3cr3tDbPass!';
const FAKE_DB_URL = `postgres://appuser:${FAKE_DB_PASS}@db.internal:5432/kblabs`;
const FAKE_ASSIGN_VAL = 'AbCdEf1234567890XyZ';

function initTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-secret-guard-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'initial\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir });
  return dir;
}

function runGuard(args, { cwd, input } = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd,
    input,
    encoding: 'utf8',
  });
}

// case: S-390.1
test('sanitizeSecrets and scanTextForSecrets detect and redact provider and non-provider secrets', () => {
  const samples = [
    ['github-token', FAKE_GHO],
    ['github-token', FAKE_GH_PAT],
    ['openai-api-key', FAKE_OPENAI_PROJ],
    ['anthropic-api-key', FAKE_ANTHROPIC],
    ['aws-access-key', FAKE_AWS],
    ['sops-age-secret-key', FAKE_AGE],
    ['kb-labs-token', FAKE_KB],
    ['kb-labs-token', FAKE_KBL_PAT],
    ['kb-labs-token', FAKE_KBL_HOST],
    ['kb-labs-token', FAKE_KBRT],
    ['jwt-token', FAKE_JWT],
    ['pem-private-key-header', `${FAKE_PEM_HEADER}\nabc\n${FAKE_PEM_FOOTER}`],
    ['credentialed-url', FAKE_DB_URL],
    ['generic-assignment', `GITHUB_WORKFLOW_TOKEN="${FAKE_ASSIGN_VAL}"`],
  ];

  for (const [expectedRule, secretText] of samples) {
    const sanitized = sanitizeSecrets(secretText);
    assert.ok(sanitized.includes('[REDACTED'), `Expected redaction for ${expectedRule}`);
    if (expectedRule !== 'pem-private-key-header') {
      assert.ok(!sanitized.includes(secretText), `Raw value leaked after sanitization for ${expectedRule}`);
    } else {
      assert.ok(!sanitized.includes(FAKE_PEM_HEADER), 'PEM header leaked after sanitization');
    }

    const findings = scanTextForSecrets(secretText, { filePath: 'src/config.ts' });
    assert.ok(findings.length > 0, `Expected finding for ${expectedRule}`);
    assert.equal(findings[0].ruleId, expectedRule);
    assert.ok(!findings[0].redactedSnippet.includes(FAKE_DB_PASS), 'DB password leaked in snippet');
    assert.ok(!findings[0].redactedSnippet.includes(FAKE_ASSIGN_VAL), 'Assigned secret leaked in snippet');
  }

  // Benign placeholders must pass without findings.
  assert.deepEqual(scanTextForSecrets('postgres://postgres:postgres@localhost:5432/db', { filePath: 'docs/setup.md' }), []);
  assert.deepEqual(scanTextForSecrets('postgres://user:password@localhost:5432/db', { filePath: 'docs/setup.md' }), []);
  assert.deepEqual(scanTextForSecrets('OPENAI_API_KEY="your_openai_api_key_here"', { filePath: '.env.example' }), []);
  assert.deepEqual(scanTextForSecrets(`const x = "${FAKE_GHO}"; // gitleaks:allow`, { filePath: 'src/test.ts' }), []);
});

// case: S-390.1
test('checkForbiddenPath and checkClaudeSettingsJson enforce path and settings policies', () => {
  assert.ok(checkForbiddenPath('.env'));
  assert.ok(checkForbiddenPath('services/gateway/.env.production'));
  assert.ok(checkForbiddenPath('.kb/run-artifacts/architect-review-174.md'));
  assert.ok(checkForbiddenPath('.kb/ai-review/review.json'));
  assert.ok(checkForbiddenPath('.kb/qa/snapshots/snap.json'));
  assert.ok(checkForbiddenPath(['.kb', 'v2', ['secret', 'state.json'].join('-')].join('/')));
  assert.ok(checkForbiddenPath('.claude/settings.local.json'));
  assert.ok(checkForbiddenPath('PLAN.md'));
  assert.ok(checkForbiddenPath('deploy/id_ed25519'));
  assert.ok(checkForbiddenPath('certs/server.pem'));

  assert.equal(checkForbiddenPath('.env.example'), null);
  assert.equal(checkForbiddenPath('.env.sample'), null);
  assert.equal(checkForbiddenPath('.env.template'), null);
  assert.equal(checkForbiddenPath('.env.test'), null);
  assert.equal(checkForbiddenPath('deploy/id_ed25519.pub'), null);
  assert.equal(checkForbiddenPath('e2e/oidc-idp/certs/ca.pem'), null);
  assert.equal(checkForbiddenPath('e2e/delivery/keys/id_ed25519'), null);

  const badSettings = JSON.stringify({ env: { GITHUB_WORKFLOW_TOKEN: FAKE_GHO } });
  const badFindings = checkClaudeSettingsJson(badSettings);
  assert.equal(badFindings.length, 1);
  assert.equal(badFindings[0].ruleId, 'claude-settings-env');
  assert.ok(!badFindings[0].redactedSnippet.includes(FAKE_GHO));

  assert.deepEqual(checkClaudeSettingsJson(JSON.stringify({ env: { GITHUB_WORKFLOW_TOKEN: '' } })), []);
});

// case: S-390.1
test('--staged and --pre-push block forbidden files, settings env secrets, and added tokens without leaking values', () => {
  const dir = initTempRepo();
  try {
    // 1. Forbidden .env file
    writeFileSync(join(dir, '.env'), 'FOO=bar\n');
    execFileSync('git', ['add', '.env'], { cwd: dir });
    let res = runGuard(['--staged', '--cwd', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /forbidden-path/);
    execFileSync('git', ['reset', '-q', 'HEAD', '--', '.env'], { cwd: dir });

    // 2. Forbidden .kb/run-artifacts report
    mkdirSync(join(dir, '.kb', 'run-artifacts'), { recursive: true });
    writeFileSync(join(dir, '.kb', 'run-artifacts', 'architect-review-174.md'), `token ${FAKE_GHO}\n`);
    execFileSync('git', ['add', '-f', '.kb/run-artifacts/architect-review-174.md'], { cwd: dir });
    res = runGuard(['--staged', '--cwd', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /forbidden-path/);
    assert.ok(!res.stderr.includes(FAKE_GHO));
    execFileSync('git', ['reset', '-q', 'HEAD', '--', '.kb/run-artifacts/architect-review-174.md'], { cwd: dir });

    // 3. Non-empty .claude/settings.json env value
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ env: { GITHUB_WORKFLOW_TOKEN: FAKE_GHO } }, null, 2),
    );
    execFileSync('git', ['add', '.claude/settings.json'], { cwd: dir });
    res = runGuard(['--staged', '--cwd', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /claude-settings-env/);
    assert.ok(!res.stderr.includes(FAKE_GHO));
    execFileSync('git', ['reset', '-q', 'HEAD', '--', '.claude/settings.json'], { cwd: dir });

    // 4. Added secret token caught on --staged
    writeFileSync(join(dir, 'app.ts'), `export const key = "${FAKE_OPENAI_PROJ}";\n`);
    execFileSync('git', ['add', 'app.ts'], { cwd: dir });
    res = runGuard(['--staged', '--cwd', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /openai-api-key/);
    assert.ok(!res.stderr.includes(FAKE_OPENAI_PROJ));
    assert.ok(!res.stdout.includes(FAKE_OPENAI_PROJ));

    // 5. Same secret committed bypassing pre-commit must be caught by --pre-push
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['commit', '--no-verify', '-m', 'chore: leak fixture'], { cwd: dir });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    res = runGuard(['--pre-push', '--cwd', dir], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /openai-api-key/);
    assert.ok(!res.stderr.includes(FAKE_OPENAI_PROJ));

    // 6. Clean .env.example passes --staged
    execFileSync('git', ['reset', '--hard', baseSha], { cwd: dir });
    writeFileSync(join(dir, '.env.example'), 'OPENAI_API_KEY="your_openai_api_key_here"\n');
    execFileSync('git', ['add', '.env.example'], { cwd: dir });
    res = runGuard(['--staged', '--cwd', dir]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-390.2
test('inspectClaudePreToolUse and --check-claude-hook block hook bypasses and secret-bearing gh calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-claude-hook-'));
  try {
    const bodyWithSecret = join(dir, 'body.md');
    writeFileSync(bodyWithSecret, `Found token: ${FAKE_GHO}\n`);
    const cleanBody = join(dir, 'clean.md');
    writeFileSync(cleanBody, 'Everything looks clean.\n');

    const deniedCommands = [
      'git commit --no-verify -m "wip"',
      'git commit -n -m "wip"',
      'git commit -anm "wip"',
      'git merge --no-verify feature',
      'git merge -n feature',
      'git push origin main --no-verify',
      'git -c core.hooksPath=/tmp commit -m "wip"',
      'git config core.hooksPath /dev/null',
      'KB_SKIP_SECRET_GUARD=1 git commit -m "wip"',
      'cd /tmp && git commit --no-verify -m "wip"',
      '/usr/bin/git commit -n -m "wip"',
      `gh pr comment 12 --body "token ${FAKE_OPENAI_PROJ}"`,
      `gh pr comment 12 --body-file ${bodyWithSecret}`,
      `gh pr comment 12 --body-file - <<'EOF'\n${FAKE_GHO}\nEOF`,
      `printf '%s' "${FAKE_OPENAI_PROJ}" | gh pr comment 12 --body-file -`,
      `gh api repos/org/repo/issues/1/comments -X POST -f body=@${bodyWithSecret}`,
    ];

    for (const command of deniedCommands) {
      const verdict = inspectClaudePreToolUse({ tool_name: 'Bash', tool_input: { command } }, { cwd: dir });
      assert.equal(verdict.denied, true, `Expected deny for: ${command}`);
      assert.ok(!verdict.reason.includes(FAKE_GHO), 'Raw GitHub token leaked in hook reason');
      assert.ok(!verdict.reason.includes(FAKE_OPENAI_PROJ), 'Raw OpenAI token leaked in hook reason');
    }

    const allowedCommands = [
      'git log -n 5 --oneline',
      'git clean -n -d',
      'git push -n origin codex/test',
      'git commit -m "docs: mention -n and --no-verify safely"',
      'git config --get core.hooksPath',
      'git config --local core.hooksPath .githooks',
      `gh pr comment 12 --body-file ${cleanBody}`,
      'gh pr comment 12 --body "clean LGTM"',
      'gh pr view 12 --json number,title',
    ];

    for (const command of allowedCommands) {
      const verdict = inspectClaudePreToolUse({ tool_name: 'Bash', tool_input: { command } }, { cwd: dir });
      assert.equal(verdict.denied, false, `Unexpected deny for: ${command} (${verdict.reason ?? ''})`);
    }

    // Verify CLI JSON protocol for Claude Code PreToolUse hook.
    const hookRes = runGuard(['--check-claude-hook'], {
      cwd: dir,
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m "x"' } }),
    });
    assert.equal(hookRes.status, 0);
    const parsed = JSON.parse(hookRes.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-390.4
test('workflow helpers delegate secret redaction and avoid force-adding PLAN.md', () => {
  assert.equal(workflowSanitizeSecrets(FAKE_OPENAI_PROJ), '[REDACTED]');
  assert.equal(workflowSanitizeSecrets(FAKE_AGE), '[REDACTED]');
  assert.equal(workflowSanitizeSecrets(FAKE_KB), '[REDACTED]');

  const workflowDir = resolve(fileURLToPath(new URL('../../.kb/workflows/scripts', import.meta.url)));
  const openDraftPr = readFileSync(join(workflowDir, 'open-draft-pr.mjs'), 'utf8');
  assert.ok(!openDraftPr.includes("['add', '-f', 'PLAN.md']"), 'open-draft-pr.mjs must not force-add PLAN.md');
  assert.match(openDraftPr, /sanitizeSecrets\(/);

  const commitPush = readFileSync(join(workflowDir, 'commit-push.mjs'), 'utf8');
  assert.match(commitPush, /scripts\/security\/secret-guard\.mjs/);
  assert.match(commitPush, /\.kb\/run-artifacts/);

  const prepareTask = readFileSync(join(workflowDir, 'prepare-task.mjs'), 'utf8');
  assert.match(prepareTask, /sanitizeSecrets\(/);
});

// case: S-390.1
test('--pre-push scans every commit so add-then-delete leaks are still blocked without gitleaks', () => {
  const dir = initTempRepo();
  try {
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // Commit 1 adds a forbidden .env file and a secret token.
    writeFileSync(join(dir, '.env'), 'FOO=bar\n');
    writeFileSync(join(dir, 'leak.ts'), `export const k = "${FAKE_OPENAI_PROJ}";\n`);
    execFileSync('git', ['add', '.env', 'leak.ts'], { cwd: dir });
    execFileSync('git', ['commit', '--no-verify', '-m', 'chore: add secret'], { cwd: dir });

    // Commit 2 removes both so the net diff base..head is empty.
    rmSync(join(dir, '.env'));
    rmSync(join(dir, 'leak.ts'));
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '--no-verify', '-m', 'chore: remove secret'], { cwd: dir });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    const res = spawnSync(process.execPath, [SCRIPT_PATH, '--pre-push', '--cwd', dir], {
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
      encoding: 'utf8',
      env: { ...process.env, PATH: '/usr/bin:/bin' },
    });
    assert.equal(res.status, 1, `Expected --pre-push to block add-then-delete history; stderr=${res.stderr}`);
    assert.match(res.stderr, /forbidden-path/);
    assert.match(res.stderr, /openai-api-key/);
    assert.ok(!res.stderr.includes(FAKE_OPENAI_PROJ), 'Raw secret leaked in stderr');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-390.2
test('Claude Code settings PreToolUse hook catches compound git commands', () => {
  const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const settings = JSON.parse(readFileSync(join(repoRoot, '.claude', 'settings.json'), 'utf8'));
  const preToolUse = settings.hooks?.PreToolUse ?? [];
  const guardEntry = preToolUse.find(
    (entry) => entry.matcher === 'Bash' && !entry.if && entry.hooks?.some((h) => h.command?.includes('secret-guard.mjs')),
  );
  assert.ok(guardEntry, 'Expected unconditional Bash PreToolUse hook running secret-guard.mjs');
  const hookCommand = guardEntry.hooks[0].command;

  const payload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'cd /tmp && git commit --no-verify -m "x"' },
  });
  const res = spawnSync('bash', ['-c', hookCommand], {
    cwd: repoRoot,
    input: payload,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
});

// case: S-390.1
test('--pre-push skips unrelated upstream commits on rebased force-push', () => {
  const dir = initTempRepo();
  try {
    // Branch off initial commit before upstream master adds a fixture token.
    execFileSync('git', ['checkout', '-b', 'feature'], { cwd: dir });
    writeFileSync(join(dir, 'old.ts'), 'export const old = 1;\n');
    execFileSync('git', ['add', 'old.ts'], { cwd: dir });
    execFileSync('git', ['commit', '--no-verify', '-m', 'feat: old branch'], { cwd: dir });
    const oldRemoteSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // Upstream master receives a commit containing a secret-shaped fixture.
    execFileSync('git', ['checkout', 'main'], { cwd: dir });
    writeFileSync(join(dir, 'upstream.ts'), `export const k = "${FAKE_OPENAI_PROJ}";\n`);
    execFileSync('git', ['add', 'upstream.ts'], { cwd: dir });
    execFileSync('git', ['commit', '--no-verify', '-m', 'chore: upstream commit'], { cwd: dir });

    // Rebase feature onto main (no new secrets introduced by feature).
    execFileSync('git', ['checkout', 'feature'], { cwd: dir });
    execFileSync('git', ['rebase', 'main'], { cwd: dir });
    const rebasedHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    const res = spawnSync(process.execPath, [SCRIPT_PATH, '--pre-push', '--cwd', dir], {
      input: `refs/heads/feature ${rebasedHeadSha} refs/heads/feature ${oldRemoteSha}\n`,
      encoding: 'utf8',
      env: { ...process.env, PATH: '/usr/bin:/bin' },
    });
    assert.equal(res.status, 0, `Expected rebased force-push to ignore upstream commit; stderr=${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
