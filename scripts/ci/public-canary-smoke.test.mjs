import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PLATFORM_VERSION,
  DEFAULT_REGISTRY_URL,
  SCHEMA,
  buildIsolatedEnv,
  createForeignRepo,
  formatSummary,
  parseArgs,
} from './public-canary-smoke.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./public-canary-smoke.mjs', import.meta.url));

test('parseArgs returns defaults and parses valid overrides', () => {
  const defaults = parseArgs([]);
  assert.deepEqual(defaults, {
    platformVersion: DEFAULT_PLATFORM_VERSION,
    registryUrl: DEFAULT_REGISTRY_URL,
    runLiveLlm: false,
    workDir: null,
    summaryOut: null,
    dryRun: false,
  });

  const parsed = parseArgs([
    '--platform-version',
    '2.1.0',
    '--registry-url',
    'https://registry.npmjs.org/',
    '--run-live-llm',
    '--work-dir',
    '/tmp/canary-work',
    '--summary-out',
    '/tmp/canary-summary.json',
    '--dry-run',
  ]);
  assert.equal(parsed.platformVersion, '2.1.0');
  assert.equal(parsed.registryUrl, 'https://registry.npmjs.org');
  assert.equal(parsed.runLiveLlm, true);
  assert.equal(parsed.workDir, path.resolve('/tmp/canary-work'));
  assert.equal(parsed.summaryOut, path.resolve('/tmp/canary-summary.json'));
  assert.equal(parsed.dryRun, true);
});

test('parseArgs rejects invalid registry URLs, Verdaccio, credentials, and bad flags', () => {
  assert.throws(() => parseArgs(['--registry-url', 'not-a-url']), /Invalid --registry-url/);
  assert.throws(() => parseArgs(['--registry-url', 'http://registry.example.com']), /https:\/\//);
  assert.throws(() => parseArgs(['--registry-url', 'http://verdaccio:4873']), /Verdaccio/);
  assert.throws(
    () => parseArgs(['--registry-url', 'https://user:pass@registry.npmjs.org']),
    /credentials/,
  );
  assert.throws(() => parseArgs(['--platform-version', 'bad version!']), /Invalid --platform-version/);
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);
  // Loopback HTTP is permitted for local test fixtures.
  assert.equal(
    parseArgs(['--registry-url', 'http://127.0.0.1:8080']).registryUrl,
    'http://127.0.0.1:8080',
  );
});

test('buildIsolatedEnv strips ambient .npmrc and sets isolated paths and registry', () => {
  const workDir = '/tmp/kb-canary-iso';
  const env = buildIsolatedEnv({
    workDir,
    registryUrl: 'https://registry.npmjs.org',
    baseEnv: {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/real',
      NPM_CONFIG_USERCONFIG: '/Users/real/.npmrc',
      npm_config_userconfig: '/Users/real/.npmrc',
      NPM_CONFIG_GLOBALCONFIG: '/etc/npmrc',
      npm_config_registry: 'http://verdaccio:4873',
      NPM_TOKEN: 'secret-npm-token',
      OPENAI_API_KEY: 'sk-test-secret-1234567890abcdef',
      KB_PLATFORM_ROOT: '/opt/existing-kb',
      KB_JOURNEY_ONLY: 'service-local',
      VERDACCIO_URL: 'http://verdaccio:4873',
      MOCK_LLM: '1',
      CUSTOM_SAFE_VAR: 'keep-me',
    },
    includeOpenAiKey: false,
  });

  assert.equal(env.NPM_CONFIG_USERCONFIG, '/dev/null');
  assert.equal(env.npm_config_userconfig, '/dev/null');
  assert.equal(env.NPM_CONFIG_GLOBALCONFIG, '/dev/null');
  assert.equal(env.npm_config_globalconfig, '/dev/null');
  assert.equal(env.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org');
  assert.equal(env.npm_config_registry, 'https://registry.npmjs.org');
  assert.equal(env.COREPACK_ENABLE_STRICT, '0');
  assert.equal(env.HOME, path.join(workDir, 'home'));
  assert.equal(env.XDG_DATA_HOME, path.join(workDir, 'xdg-data'));
  assert.equal(env.KB_PLATFORM_ROOT, path.join(workDir, 'platform'));
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NPM_TOKEN, undefined);
  assert.equal(env.KB_JOURNEY_ONLY, undefined);
  assert.equal(env.VERDACCIO_URL, undefined);
  assert.equal(env.MOCK_LLM, undefined);
  assert.equal(env.CUSTOM_SAFE_VAR, 'keep-me');

  const withKey = buildIsolatedEnv({
    workDir,
    registryUrl: 'https://registry.npmjs.org',
    baseEnv: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-live-secret-1234567890abcdef' },
    includeOpenAiKey: true,
  });
  assert.equal(withKey.OPENAI_API_KEY, 'sk-live-secret-1234567890abcdef');
});

test('createForeignRepo creates a clean git repo with zero .kb/ and zero devkit.yaml', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-canary-repo-test-'));
  try {
    const repoDir = path.join(tempRoot, 'fixture');
    createForeignRepo(repoDir);

    assert.equal(fs.existsSync(path.join(repoDir, '.git')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'package.json')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'src', 'index.ts')), true);
    assert.equal(fs.existsSync(path.join(repoDir, '.kb')), false);
    assert.equal(fs.existsSync(path.join(repoDir, 'devkit.yaml')), false);

    const log = spawnSync('git', ['log', '-1', '--format=%s'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    assert.equal(log.status, 0);
    assert.match(log.stdout.trim(), /initial foreign fixture/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('formatSummary redacts OPENAI_API_KEY and secret-like fields/values', () => {
  const secretKey = 'sk-proj-superSecretKeyValue123456789';
  const summary = formatSummary({
    registryUrl: 'https://registry.npmjs.org',
    platformVersion: 'latest',
    dryRun: false,
    liveLlm: {
      requested: true,
      executed: true,
      reason: `used key ${secretKey}`,
      apiKey: secretKey,
    },
    checks: [
      {
        name: 's014-commit-dry-run-live-llm',
        ok: false,
        durationMs: 1200,
        error: `request failed with Authorization: Bearer topSecretBearerToken and ${secretKey}`,
      },
    ],
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: '2026-12-20T00:00:02.000Z',
    durationMs: 2000,
    secrets: [secretKey],
  });

  const serialized = JSON.stringify(summary);
  assert.equal(summary.schema, SCHEMA);
  assert.equal(summary.ok, false);
  assert.equal(serialized.includes(secretKey), false);
  assert.equal(serialized.includes('topSecretBearerToken'), false);
  assert.equal(summary.liveLlm.apiKey, '[REDACTED]');
  assert.match(summary.checks[0].error, /\[REDACTED\]/);
});

test('CLI --dry-run exits 0 and emits valid structured summary JSON', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-canary-dryrun-'));
  const summaryPath = path.join(tempRoot, 'summary.json');
  const workDir = path.join(tempRoot, 'work');
  try {
    const res = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        '--platform-version',
        'latest',
        '--registry-url',
        'https://registry.npmjs.org',
        '--work-dir',
        workDir,
        '--summary-out',
        summaryPath,
        '--dry-run',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, OPENAI_API_KEY: 'sk-should-never-appear-1234567890' },
      },
    );

    assert.equal(res.status, 0, res.stderr || res.stdout);
    const stdoutSummary = JSON.parse(res.stdout);
    const fileSummary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));

    assert.deepEqual(stdoutSummary, fileSummary);
    assert.equal(fileSummary.schema, SCHEMA);
    assert.equal(fileSummary.ok, true);
    assert.equal(fileSummary.dryRun, true);
    assert.equal(fileSummary.registryUrl, 'https://registry.npmjs.org');
    assert.equal(fileSummary.platformVersion, 'latest');
    assert.equal(Array.isArray(fileSummary.checks), true);
    assert.equal(fileSummary.checks.some((c) => c.name === 'create-foreign-repo' && c.ok), true);
    assert.equal(fs.existsSync(path.join(workDir, 'foreign-repo', '.kb')), false);
    assert.equal(fs.existsSync(path.join(workDir, 'foreign-repo', 'devkit.yaml')), false);
    assert.equal(res.stdout.includes('sk-should-never-appear-1234567890'), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
