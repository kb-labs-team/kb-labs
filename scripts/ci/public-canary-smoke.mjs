#!/usr/bin/env node
/**
 * Manual pre-tag public-registry & live-LLM canary smoke test.
 *
 * Installs KB Labs cleanly from a public npm registry into an isolated HOME /
 * XDG_DATA_HOME / KB_PLATFORM_ROOT with ambient .npmrc stripped, registers a
 * clean foreign TS/JS git repository, checks launcher + CLI health, and
 * optionally runs live-LLM S-014 (commit dry-run) and S-016 (mind index + ask)
 * when --run-live-llm and OPENAI_API_KEY are provided.
 *
 * Zero external dependencies (pure Node ESM).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'kb.public-canary-smoke/v1';
export const DEFAULT_PLATFORM_VERSION = 'latest';
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
export const INSTALL_SCRIPT_URL =
  'https://raw.githubusercontent.com/kb-labs-team/kb-labs/master/tools/kb-create/install.sh';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
];

function validateRegistryUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --registry-url: ${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('--registry-url must not contain credentials');
  }
  if (parsed.hostname.toLowerCase() === 'verdaccio') {
    throw new Error('--registry-url must not target Verdaccio');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `--registry-url must use https:// (or http:// on loopback), got: ${parsed.protocol}//${parsed.hostname}`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

function validatePlatformVersion(raw) {
  const value = String(raw ?? '').trim();
  if (!value || !VERSION_RE.test(value)) {
    throw new Error(`Invalid --platform-version: ${raw}`);
  }
  return value;
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return value;
}

/**
 * Parse and validate CLI arguments.
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  const options = {
    platformVersion: DEFAULT_PLATFORM_VERSION,
    registryUrl: DEFAULT_REGISTRY_URL,
    runLiveLlm: false,
    workDir: null,
    summaryOut: null,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform-version') {
      options.platformVersion = validatePlatformVersion(takeValue(argv, i, arg));
      i += 1;
    } else if (arg.startsWith('--platform-version=')) {
      options.platformVersion = validatePlatformVersion(arg.slice('--platform-version='.length));
    } else if (arg === '--registry-url') {
      options.registryUrl = validateRegistryUrl(takeValue(argv, i, arg));
      i += 1;
    } else if (arg.startsWith('--registry-url=')) {
      options.registryUrl = validateRegistryUrl(arg.slice('--registry-url='.length));
    } else if (arg === '--run-live-llm') {
      options.runLiveLlm = true;
    } else if (arg === '--work-dir') {
      const value = takeValue(argv, i, arg).trim();
      if (!value) {
        throw new Error('Flag --work-dir requires a non-empty path');
      }
      options.workDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--work-dir=')) {
      const value = arg.slice('--work-dir='.length).trim();
      if (!value) {
        throw new Error('Flag --work-dir requires a non-empty path');
      }
      options.workDir = path.resolve(value);
    } else if (arg === '--summary-out') {
      const value = takeValue(argv, i, arg).trim();
      if (!value) {
        throw new Error('Flag --summary-out requires a non-empty path');
      }
      options.summaryOut = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--summary-out=')) {
      const value = arg.slice('--summary-out='.length).trim();
      if (!value) {
        throw new Error('Flag --summary-out requires a non-empty path');
      }
      options.summaryOut = path.resolve(value);
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

/**
 * Build an isolated subprocess environment that strips ambient .npmrc,
 * registry overrides, Verdaccio/mock-LLM variables, and unrelated credentials.
 *
 * @param {object} params
 * @param {string} params.workDir
 * @param {string} params.registryUrl
 * @param {NodeJS.ProcessEnv} [params.baseEnv]
 * @param {boolean} [params.includeOpenAiKey]
 */
export function buildIsolatedEnv({
  workDir,
  registryUrl = DEFAULT_REGISTRY_URL,
  baseEnv = process.env,
  includeOpenAiKey = false,
}) {
  const normalizedRegistry = validateRegistryUrl(registryUrl);
  const homeDir = path.join(workDir, 'home');
  const xdgDataHome = path.join(workDir, 'xdg-data');
  const xdgConfigHome = path.join(workDir, 'xdg-config');
  const xdgCacheHome = path.join(workDir, 'xdg-cache');
  const localBin = path.join(homeDir, '.local', 'bin');
  const nodeBin = path.dirname(process.execPath);

  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    // Drop ambient npm / registry / mock-llm / journey / Verdaccio overrides.
    if (lower.startsWith('npm_config_')) continue;
    if (lower.startsWith('kb_journey_')) continue;
    if (lower.startsWith('kb_mock_llm') || lower === 'mock_llm') continue;
    if (lower.includes('verdaccio')) continue;
    if (key === 'OPENAI_API_KEY') continue;
    if (key === 'NPM_TOKEN' || key === 'NODE_AUTH_TOKEN') continue;
    if (key === 'KB_PLATFORM_ROOT' || key === 'KB_HOME') continue;
    env[key] = value;
  }

  const existingPath = baseEnv.PATH ?? '';
  const pathParts = [localBin, nodeBin, ...existingPath.split(path.delimiter)].filter(Boolean);
  env.PATH = [...new Set(pathParts)].join(path.delimiter);

  env.HOME = homeDir;
  env.XDG_DATA_HOME = xdgDataHome;
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_CACHE_HOME = xdgCacheHome;
  // Do NOT export KB_PLATFORM_ROOT here: the kb-create managed `kb` shim
  // defaults KB_PLATFORM_ROOT to `<platformRoot>/current`, whereas exporting
  // `<platformRoot>` overrides the shim and breaks `kb version` and config loading.

  env.NPM_CONFIG_USERCONFIG = '/dev/null';
  env.npm_config_userconfig = '/dev/null';
  env.NPM_CONFIG_GLOBALCONFIG = '/dev/null';
  env.npm_config_globalconfig = '/dev/null';
  env.NPM_CONFIG_REGISTRY = normalizedRegistry;
  env.npm_config_registry = normalizedRegistry;
  env.COREPACK_ENABLE_STRICT = '0';

  if (includeOpenAiKey && baseEnv.OPENAI_API_KEY) {
    env.OPENAI_API_KEY = baseEnv.OPENAI_API_KEY;
  }

  return env;
}

function ensureCleanGit(repoDir, env) {
  const runGit = (args) => {
    const res = spawnSync('git', args, {
      cwd: repoDir,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
    }
    return res.stdout;
  };

  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.name', 'KB Canary']);
  runGit(['config', 'user.email', 'canary@kb-labs.local']);
  runGit(['add', '.']);
  runGit(['commit', '-m', 'chore: initial foreign fixture']);
}

/**
 * Create a clean foreign TS/JS git repository fixture with zero .kb/ and zero devkit.yaml.
 *
 * @param {string} targetDir
 * @param {NodeJS.ProcessEnv} [env]
 */
export function createForeignRepo(targetDir, env = process.env) {
  fs.mkdirSync(path.join(targetDir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(targetDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'foreign-canary-fixture',
        version: '0.1.0',
        private: true,
        type: 'module',
        main: './src/index.ts',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(targetDir, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(targetDir, 'src', 'index.ts'),
    [
      'export interface GreetingOptions {',
      '  name: string;',
      '}',
      '',
      '/** Format a simple greeting for canary repository verification. */',
      'export function greet(options: GreetingOptions): string {',
      '  const target = options.name.trim() || "world";',
      '  return `Hello, ${target}!`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  ensureCleanGit(targetDir, env);
  return targetDir;
}

function redactString(value, secrets) {
  let text = String(value);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  return text;
}

function redactValue(value, secrets) {
  if (typeof value === 'string') {
    return redactString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(api[_-]?key|openai[_-]?api[_-]?key|authorization|token|password|secret)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, secrets);
      }
    }
    return out;
  }
  return value;
}

/**
 * Format and redact a structured canary summary object.
 *
 * @param {object} params
 * @param {string} params.registryUrl
 * @param {string} params.platformVersion
 * @param {boolean} params.dryRun
 * @param {object} params.liveLlm
 * @param {Array<object>} params.checks
 * @param {string} params.startedAt
 * @param {string} params.finishedAt
 * @param {number} params.durationMs
 * @param {string[]} [params.secrets]
 */
export function formatSummary({
  registryUrl,
  platformVersion,
  dryRun = false,
  liveLlm,
  checks = [],
  startedAt,
  finishedAt,
  durationMs,
  secrets = [],
}) {
  const activeSecrets = secrets.filter((s) => typeof s === 'string' && s.length > 0);
  const redactedChecks = redactValue(checks, activeSecrets);
  const ok = redactedChecks.every((check) => check.ok === true || check.skipped === true);
  const summary = {
    schema: SCHEMA,
    ok,
    dryRun: Boolean(dryRun),
    registryUrl: redactString(registryUrl, activeSecrets),
    platformVersion: redactString(platformVersion, activeSecrets),
    liveLlm: redactValue(liveLlm, activeSecrets),
    startedAt,
    finishedAt,
    durationMs,
    checks: redactedChecks,
  };
  return redactValue(summary, activeSecrets);
}

function runCommand(name, command, args, { cwd, env, timeoutMs = 10 * 60 * 1000, secrets = [], input = undefined }) {
  const t0 = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const durationMs = Date.now() - t0;
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const ok = res.status === 0 && !res.error;
  const check = {
    name,
    ok,
    exitCode: res.status ?? -1,
    durationMs,
  };
  if (!ok) {
    const detail = res.error?.message || stderr.trim() || stdout.trim() || 'command failed';
    check.error = redactString(detail.slice(0, 800), secrets);
  }
  return { check, stdout, stderr };
}

function parseJsonSafe(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(text.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractCommitPlanData(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.data && typeof payload.data === 'object' ? payload.data : payload;
}

function writeSummaryFile(summaryPath, summary) {
  if (!summaryPath) return;
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}

function buildInstallArgs({ platformRoot, registryUrl, platformVersion }) {
  const args = [
    'install',
    '--platform-root',
    platformRoot,
    '--registry',
    registryUrl,
    '--service-profile',
    'default',
    '--json',
  ];
  if (platformVersion === 'latest') {
    args.push('--platform-channel', 'stable');
  } else {
    args.push('--platform-version', platformVersion);
  }
  return args;
}

async function runCanary(options) {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const hasOpenAiKey = Boolean(process.env.OPENAI_API_KEY?.trim());
  const secrets = hasOpenAiKey ? [process.env.OPENAI_API_KEY.trim()] : [];
  const shouldRunLiveLlm = options.runLiveLlm && hasOpenAiKey;

  const createdTemp = !options.workDir;
  const workDir = options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'kb-public-canary-'));
  fs.mkdirSync(workDir, { recursive: true });

  const env = buildIsolatedEnv({
    workDir,
    registryUrl: options.registryUrl,
    baseEnv: process.env,
    includeOpenAiKey: shouldRunLiveLlm,
  });

  const platformRoot = path.join(workDir, 'platform');
  for (const dir of [env.HOME, env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, platformRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const repoDir = path.join(workDir, 'foreign-repo');
  const checks = [];
  const liveLlm = {
    requested: options.runLiveLlm,
    executed: false,
    reason: options.runLiveLlm
      ? hasOpenAiKey
        ? options.dryRun
          ? 'dry-run mode'
          : 'scheduled'
        : 'OPENAI_API_KEY is not set'
      : 'not requested',
  };

  let hostInstallAttempted = false;
  const kbCreateBin = path.join(env.HOME, '.local', 'bin', 'kb-create');
  const kbBin = path.join(env.HOME, '.local', 'bin', 'kb');

  try {
    const fixtureStart = Date.now();
    createForeignRepo(repoDir, env);
    checks.push({
      name: 'create-foreign-repo',
      ok: true,
      durationMs: Date.now() - fixtureStart,
    });

    if (options.dryRun) {
      checks.push({ name: 'install-launcher', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({ name: 'kb-create-install', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({ name: 'kb-create-status', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({ name: 'kb-create-doctor', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({ name: 'kb-version', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({ name: 'kb-project-add', ok: true, skipped: true, reason: 'dry-run', durationMs: 0 });
      checks.push({
        name: 's014-commit-dry-run-live-llm',
        ok: true,
        skipped: true,
        reason: options.runLiveLlm ? 'dry-run' : 'live-llm not requested',
        durationMs: 0,
      });
      checks.push({
        name: 's016-mind-live-llm',
        ok: true,
        skipped: true,
        reason: options.runLiveLlm ? 'dry-run' : 'live-llm not requested',
        durationMs: 0,
      });
    } else {
      // 1. Install kb-create launcher via official install.sh.
      const installShPath = path.join(workDir, 'install.sh');
      const dlRes = runCommand(
        'download-install-sh',
        'curl',
        ['-fsSL', INSTALL_SCRIPT_URL, '-o', installShPath],
        { cwd: workDir, env, timeoutMs: 2 * 60 * 1000, secrets },
      );
      checks.push(dlRes.check);
      if (!dlRes.check.ok) {
        throw new Error(`Failed to download install.sh: ${dlRes.check.error}`);
      }

      const launcherRes = runCommand(
        'install-launcher',
        'sh',
        [installShPath, '--channel', 'stable'],
        { cwd: workDir, env, timeoutMs: 5 * 60 * 1000, secrets },
      );
      checks.push(launcherRes.check);
      if (!launcherRes.check.ok) {
        throw new Error(`Failed to install kb-create launcher: ${launcherRes.check.error}`);
      }

      // 2. Clean install against configured public registry.
      hostInstallAttempted = true;
      const installArgs = buildInstallArgs({
        platformRoot,
        registryUrl: options.registryUrl,
        platformVersion: options.platformVersion,
      });
      const installRes = runCommand('kb-create-install', kbCreateBin, installArgs, {
        cwd: workDir,
        env,
        timeoutMs: 20 * 60 * 1000,
        secrets,
      });
      checks.push(installRes.check);
      if (!installRes.check.ok) {
        throw new Error(`kb-create install failed: ${installRes.check.error}`);
      }

      // If the installer provisioned a secured first administrator and
      // disclosed its one-time password, sign in via stdin without exposing
      // the credential in argv, logs, or the summary.
      const installPayload = parseJsonSafe(installRes.stdout);
      const firstAdmin = installPayload?.firstAdmin;
      if (firstAdmin?.state === 'disclosed' && firstAdmin.email && firstAdmin.password) {
        const adminPassword = String(firstAdmin.password);
        secrets.push(adminPassword);
        const gatewayUrl =
          installPayload?.receipt?.plan?.request?.gatewayUrl || 'http://127.0.0.1:4000';
        const loginRes = runCommand(
          'kb-auth-login',
          kbBin,
          ['auth', 'login', '--gateway-url', gatewayUrl, '--email', firstAdmin.email, '--password-stdin', '--json'],
          { cwd: workDir, env, timeoutMs: 60 * 1000, secrets, input: `${adminPassword}\n` },
        );
        checks.push(loginRes.check);
      }

      // 3. Health and CLI checks.
      const statusRes = runCommand(
        'kb-create-status',
        kbCreateBin,
        ['status', '--platform-root', platformRoot, '--json'],
        { cwd: workDir, env, timeoutMs: 2 * 60 * 1000, secrets },
      );
      checks.push(statusRes.check);

      const doctorRes = runCommand(
        'kb-create-doctor',
        kbCreateBin,
        ['doctor', '--platform-root', platformRoot, '--json'],
        { cwd: workDir, env, timeoutMs: 2 * 60 * 1000, secrets },
      );
      checks.push(doctorRes.check);

      const versionRes = runCommand('kb-version', kbBin, ['version', '--json'], {
        cwd: workDir,
        env,
        timeoutMs: 60 * 1000,
        secrets,
      });
      checks.push(versionRes.check);

      const projectAddRes = runCommand('kb-project-add', kbBin, ['project', 'add', repoDir, '--json'], {
        cwd: workDir,
        env,
        timeoutMs: 60 * 1000,
        secrets,
      });
      checks.push(projectAddRes.check);

      // 4. Optional live-LLM S-014 and S-016 checks (never with mock-llm).
      if (shouldRunLiveLlm) {
        liveLlm.executed = true;
        liveLlm.reason = 'executed';

        // Stage a small change without committing for S-014.1 dry-run.
        const indexPath = path.join(repoDir, 'src', 'index.ts');
        fs.appendFileSync(indexPath, '\nexport const canaryStamp = "s014";\n', 'utf8');
        spawnSync('git', ['add', 'src/index.ts'], { cwd: repoDir, env, encoding: 'utf8' });

        const s014 = runCommand(
          's014-commit-dry-run-live-llm',
          kbBin,
          ['commit', 'commit', '--dry-run', '--json'],
          { cwd: repoDir, env, timeoutMs: 5 * 60 * 1000, secrets },
        );
        if (s014.check.ok) {
          const parsed = parseJsonSafe(s014.stdout);
          const data = extractCommitPlanData(parsed);
          const llmUsed = data?.plan?.metadata?.llmUsed === true;
          const notApplied = data?.applied === false;
          if (!llmUsed || !notApplied) {
            s014.check.ok = false;
            s014.check.error = `Expected plan.metadata.llmUsed=true and applied=false, got llmUsed=${String(data?.plan?.metadata?.llmUsed)}, applied=${String(data?.applied)}`;
          }
        }
        checks.push(s014.check);

        // Reset staged change so S-016 indexes clean fixture state.
        spawnSync('git', ['checkout', '--', 'src/index.ts'], { cwd: repoDir, env, encoding: 'utf8' });

        const s016Index = runCommand('s016-mind-index-update', kbBin, ['mind', 'index', 'update'], {
          cwd: repoDir,
          env,
          timeoutMs: 5 * 60 * 1000,
          secrets,
        });
        checks.push(s016Index.check);

        if (s016Index.check.ok) {
          const s016Ask = runCommand(
            's016-mind-live-llm',
            kbBin,
            ['mind', 'ask', '--text', 'explain what this project exports', '--agent'],
            { cwd: repoDir, env, timeoutMs: 5 * 60 * 1000, secrets },
          );
          if (s016Ask.check.ok) {
            const parsed = parseJsonSafe(s016Ask.stdout);
            const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
            const hasAnswer = typeof data?.answer === 'string' && data.answer.trim().length > 0;
            const hasSources = Array.isArray(data?.sources) && data.sources.length > 0;
            if (!hasAnswer || !hasSources) {
              s016Ask.check.ok = false;
              s016Ask.check.error = `Expected non-empty answer and sources, got hasAnswer=${String(hasAnswer)}, hasSources=${String(hasSources)}`;
            }
          }
          checks.push(s016Ask.check);
        } else {
          checks.push({
            name: 's016-mind-live-llm',
            ok: false,
            error: 'skipped because s016-mind-index-update failed',
            durationMs: 0,
          });
        }
      } else {
        const reason = options.runLiveLlm ? 'OPENAI_API_KEY is not set' : 'live-llm not requested';
        checks.push({
          name: 's014-commit-dry-run-live-llm',
          ok: true,
          skipped: true,
          reason,
          durationMs: 0,
        });
        checks.push({
          name: 's016-mind-live-llm',
          ok: true,
          skipped: true,
          reason,
          durationMs: 0,
        });
      }
    }
  } catch (err) {
    const message = redactString(err instanceof Error ? err.message : String(err), secrets);
    if (!checks.some((c) => !c.ok)) {
      checks.push({ name: 'canary-runner', ok: false, error: message, durationMs: 0 });
    }
  } finally {
    if (hostInstallAttempted && !options.dryRun && fs.existsSync(kbCreateBin)) {
      const stopRes = runCommand(
        'kb-create-stop',
        kbCreateBin,
        ['stop', '--platform-root', platformRoot],
        { cwd: workDir, env, timeoutMs: 2 * 60 * 1000, secrets },
      );
      checks.push(stopRes.check);
    }
    if (createdTemp && options.dryRun) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  const finishedMs = Date.now();
  const summary = formatSummary({
    registryUrl: options.registryUrl,
    platformVersion: options.platformVersion,
    dryRun: options.dryRun,
    liveLlm,
    checks,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    secrets,
  });

  writeSummaryFile(options.summaryOut, summary);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.ok ? 0 : 1;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  const code = await runCanary(options);
  process.exit(code);
}
