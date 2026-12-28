#!/usr/bin/env node
/**
 * Ring 0 Black-Box Acceptance Gate.
 *
 * Runs against a clean isolated HOME, an empty pnpm store, and zero KB_CREATE_*
 * environment overrides (explicitly scrubbing every KB_CREATE_* key).
 *
 * Covers:
 * - CLI lifecycle: install.sh -> first login -> marketplace install -> local link
 *   -> bare `kb-create update` from N-1 -> offline `rollback` (< 10_000 ms SLA)
 *   -> `update`
 * - Clean published Compose boot & first-login health check using a strictly
 *   digest-pinned `image@sha256:...` manifest.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { validatePinnedComposeYaml } from './ghcr-digest-guard.mjs';

export const RING0_SCHEMA = 'kb.ring0-report/1';
export const ROLLBACK_SLA_MS = 10_000;

export const REQUIRED_CLI_STEPS = Object.freeze([
  'install',
  'first_login',
  'marketplace_install',
  'local_link',
  'update_from_previous',
  'offline_rollback',
  'update_again',
]);

export const COMPOSE_STEPS = Object.freeze([
  'compose_validate_pinned',
  'compose_boot',
  'compose_first_login_health',
  'compose_teardown',
]);

const VALID_MODES = new Set(['full', 'cli', 'compose']);

/**
 * Copies baseEnv, scrubs EVERY KB_CREATE_* variable (case-insensitive), and
 * isolates HOME, XDG directories, and pnpm store.
 */
export function buildCleanEnv(baseEnv = process.env, { homeDir, pnpmStoreDir, pathPrefix = '' } = {}) {
  if (!homeDir || !pnpmStoreDir) {
    throw new Error('buildCleanEnv requires both homeDir and pnpmStoreDir');
  }
  const env = {};
  const scrubbedKeys = [];
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (/^KB_CREATE_/i.test(key)) {
      scrubbedKeys.push(key);
      continue;
    }
    if (value !== undefined) {
      env[key] = value;
    }
  }
  const localBin = join(homeDir, '.local', 'bin');
  const existingPath = env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  env.HOME = homeDir;
  env.XDG_CONFIG_HOME = join(homeDir, '.config');
  env.XDG_DATA_HOME = join(homeDir, '.local', 'share');
  env.XDG_CACHE_HOME = join(homeDir, '.cache');
  env.XDG_STATE_HOME = join(homeDir, '.local', 'state');
  env.PNPM_HOME = join(homeDir, '.local', 'share', 'pnpm');
  env.PNPM_STORE_DIR = pnpmStoreDir;
  env.npm_config_store_dir = pnpmStoreDir;
  env.NO_COLOR = '1';
  env.PATH = [localBin, pathPrefix, existingPath].filter(Boolean).join(':');
  return { env, scrubbedKeys };
}

export function assertScrubbedEnv(env) {
  const leaks = Object.keys(env ?? {}).filter((key) => /^KB_CREATE_/i.test(key));
  if (leaks.length > 0) {
    throw new Error(`Ring 0 clean environment leaked KB_CREATE_* variable(s): ${leaks.join(', ')}`);
  }
}

function defaultRunCommand(_step, cmd, args, opts = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      resolvePromise({ exitCode: 127, stdout, stderr: `${stderr}\n${error.message}`.trim() });
    });
    child.on('close', (code) => {
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function defaultCheckHttpHealth(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {
      // leave raw text
    }
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: error instanceof Error ? error.message : String(error) };
  }
}

function composeArgs(projectName, baseComposeFile, pinnedComposeFile, tail) {
  const args = ['compose', '-p', projectName];
  if (baseComposeFile) args.push('-f', baseComposeFile);
  if (pinnedComposeFile) args.push('-f', pinnedComposeFile);
  args.push(...tail);
  return args;
}

/**
 * Executes (or dry-run validates) the Ring 0 black-box acceptance gate.
 * Always returns a truthful `kb.ring0-report/1` object; never sets `passed: true`
 * on dry-run or after any failed step or rollback SLA breach.
 */
export async function runRing0Gate({
  mode = 'full',
  channel = 'stable',
  targetVersion,
  previousVersion = null,
  installScript = 'tools/kb-create/install.sh',
  marketplacePlugin = '@kb-labs/commit',
  localPluginDir = null,
  baseComposeFile = null,
  composeFile = null,
  composeYaml = null,
  composeProject = null,
  healthUrl = 'http://127.0.0.1:4000/health',
  rollbackSlaMs = ROLLBACK_SLA_MS,
  baseEnv = process.env,
  dryRun = false,
  runCommand = defaultRunCommand,
  checkHttpHealth = defaultCheckHttpHealth,
  now = () => performance.now(),
  validateCompose = validatePinnedComposeYaml,
} = {}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid Ring 0 mode: ${JSON.stringify(mode)} (expected full, cli, or compose)`);
  }
  if (!targetVersion || typeof targetVersion !== 'string') {
    throw new Error('Ring 0 gate requires targetVersion');
  }
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Invalid Ring 0 channel: ${JSON.stringify(channel)}`);
  }

  const startedAt = new Date().toISOString();
  const totalStart = now();
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-ring0-'));
  const homeDir = join(tempRoot, 'home');
  const pnpmStoreDir = join(tempRoot, 'pnpm-store');
  const pluginDir = localPluginDir ?? join(tempRoot, 'local-plugin');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(pnpmStoreDir, { recursive: true });
  if (!localPluginDir) {
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/ring0-local-fixture', version: '0.0.0' }),
    );
  }

  const { env, scrubbedKeys } = buildCleanEnv(baseEnv, { homeDir, pnpmStoreDir });
  assertScrubbedEnv(env);

  const projectName = composeProject ?? `kb-ring0-${Date.now()}`;
  const runCli = mode === 'full' || mode === 'cli';
  const runCompose = mode === 'full' || mode === 'compose';
  const steps = [];
  let failedStep = null;
  let failureMessage = null;
  let rollbackElapsedMs = null;
  let rollbackWithinSla = null;
  let activeComposeFile = composeFile;

  const recordStep = (step, status, elapsedMs, details = {}) => {
    steps.push({ step, status, elapsedMs: Math.max(0, Math.round(elapsedMs)), ...details });
  };

  try {
    if (dryRun) {
      if (runCompose) {
        const yamlText = composeYaml ?? (composeFile ? readFileSync(resolve(composeFile), 'utf8') : null);
        if (!yamlText) {
          throw new Error('Dry-run compose validation requires composeFile or composeYaml');
        }
        const t0 = now();
        const validated = validateCompose(yamlText);
        recordStep('compose_validate_pinned', 'passed', now() - t0, { services: validated.services });
      }
      if (runCli) {
        for (const step of REQUIRED_CLI_STEPS) {
          recordStep(step, 'planned', 0);
        }
      }
      if (runCompose) {
        for (const step of COMPOSE_STEPS) {
          if (step === 'compose_validate_pinned') continue;
          recordStep(step, 'planned', 0);
        }
      }
      return {
        schema: RING0_SCHEMA,
        status: 'dry-run',
        passed: false,
        mode,
        channel,
        targetVersion,
        previousVersion,
        scrubbedEnvKeys: scrubbedKeys.sort(),
        rollbackElapsedMs: null,
        rollbackSlaMs,
        rollbackWithinSla: null,
        steps,
        failedStep: null,
        error: null,
        startedAt,
        finishedAt: new Date().toISOString(),
        totalElapsedMs: Math.max(0, Math.round(now() - totalStart)),
      };
    }

    const execChecked = async (step, cmd, args, extraEnv = null) => {
      const stepEnv = extraEnv ? { ...env, ...extraEnv } : env;
      assertScrubbedEnv(stepEnv);
      const t0 = now();
      const res = await runCommand(step, cmd, args, { cwd: homeDir, env: stepEnv });
      const elapsed = now() - t0;
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout || `exit code ${res.exitCode}`).trim();
        recordStep(step, 'failed', elapsed, { exitCode: res.exitCode, error: detail });
        failedStep = step;
        failureMessage = `${step} failed (exit ${res.exitCode}): ${detail}`;
        return { ok: false, elapsed, res };
      }
      return { ok: true, elapsed, res };
    };

    if (runCli) {
      const installArgs = [installScript, '--channel', channel];
      if (previousVersion) {
        installArgs.push('--version', previousVersion.startsWith('v') ? previousVersion : `v${previousVersion}-binaries`);
      }
      const cliPlan = [
        { step: 'install', cmd: 'sh', args: installArgs },
        { step: 'first_login', cmd: 'kb', args: ['auth', 'status'] },
        { step: 'marketplace_install', cmd: 'kb', args: ['marketplace', 'install', marketplacePlugin] },
        { step: 'local_link', cmd: 'kb', args: ['marketplace', 'link', pluginDir] },
        // Bare `kb-create update` — explicitly zero flags and zero KB_CREATE_* overrides.
        { step: 'update_from_previous', cmd: 'kb-create', args: ['update'] },
        { step: 'offline_rollback', cmd: 'kb-create', args: ['rollback'], extraEnv: { KB_OFFLINE: '1' } },
        { step: 'update_again', cmd: 'kb-create', args: ['update'] },
      ];

      for (const entry of cliPlan) {
        const outcome = await execChecked(entry.step, entry.cmd, entry.args, entry.extraEnv ?? null);
        if (!outcome.ok) break;
        if (entry.step === 'offline_rollback') {
          rollbackElapsedMs = Math.max(0, Math.round(outcome.elapsed));
          rollbackWithinSla = rollbackElapsedMs < rollbackSlaMs;
          if (!rollbackWithinSla) {
            const msg = `RING0_ROLLBACK_SLA_EXCEEDED: offline rollback took ${rollbackElapsedMs}ms (limit < ${rollbackSlaMs}ms)`;
            recordStep(entry.step, 'failed', outcome.elapsed, { exitCode: 0, error: msg });
            failedStep = entry.step;
            failureMessage = msg;
            break;
          }
        }
        recordStep(entry.step, 'passed', outcome.elapsed, { exitCode: 0 });
      }
    }

    if (runCompose && !failedStep) {
      let composeBooted = false;
      try {
        const tValidate = now();
        let yamlText = composeYaml;
        if (!yamlText && activeComposeFile) {
          yamlText = readFileSync(resolve(activeComposeFile), 'utf8');
        }
        if (!yamlText) {
          throw new Error('Ring 0 compose check requires composeFile or composeYaml');
        }
        const validated = validateCompose(yamlText);
        if (!activeComposeFile) {
          activeComposeFile = join(tempRoot, 'docker-compose.pinned.yml');
          writeFileSync(activeComposeFile, yamlText, 'utf8');
        }
        recordStep('compose_validate_pinned', 'passed', now() - tValidate, {
          services: validated.services,
        });

        const bootRes = await execChecked(
          'compose_boot',
          'docker',
          composeArgs(projectName, baseComposeFile, activeComposeFile, ['up', '-d', '--wait']),
        );
        if (bootRes.ok) {
          composeBooted = true;
          recordStep('compose_boot', 'passed', bootRes.elapsed, { exitCode: 0 });

          const tHealth = now();
          const health = await checkHttpHealth(healthUrl);
          const healthElapsed = now() - tHealth;
          if (!health.ok) {
            const msg = `First-login health check failed at ${healthUrl} (status=${health.status})`;
            recordStep('compose_first_login_health', 'failed', healthElapsed, {
              status: health.status,
              error: msg,
            });
            failedStep = 'compose_first_login_health';
            failureMessage = msg;
          } else {
            recordStep('compose_first_login_health', 'passed', healthElapsed, {
              status: health.status,
            });
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!failedStep) {
          failedStep = 'compose_validate_pinned';
          failureMessage = msg;
          recordStep('compose_validate_pinned', 'failed', 0, { error: msg });
        }
      } finally {
        if (composeBooted) {
          const tDown = now();
          const downRes = await runCommand(
            'compose_teardown',
            'docker',
            composeArgs(projectName, baseComposeFile, activeComposeFile, ['down', '-v', '--remove-orphans']),
            { cwd: homeDir, env },
          );
          recordStep('compose_teardown', downRes.exitCode === 0 ? 'passed' : 'failed', now() - tDown, {
            exitCode: downRes.exitCode,
          });
        }
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const passed = failedStep === null;
  return {
    schema: RING0_SCHEMA,
    status: passed ? 'passed' : 'failed',
    passed,
    mode,
    channel,
    targetVersion,
    previousVersion,
    scrubbedEnvKeys: scrubbedKeys.sort(),
    rollbackElapsedMs,
    rollbackSlaMs,
    rollbackWithinSla,
    steps,
    failedStep,
    error: failureMessage,
    startedAt,
    finishedAt: new Date().toISOString(),
    totalElapsedMs: Math.max(0, Math.round(now() - totalStart)),
  };
}

function parseArgs(argv) {
  const valueFlags = new Map([
    ['--mode', 'mode'],
    ['--channel', 'channel'],
    ['--version', 'targetVersion'],
    ['--previous-version', 'previousVersion'],
    ['--install-script', 'installScript'],
    ['--marketplace-plugin', 'marketplacePlugin'],
    ['--local-plugin-dir', 'localPluginDir'],
    ['--base-compose-file', 'baseComposeFile'],
    ['--compose-file', 'composeFile'],
    ['--compose-project', 'composeProject'],
    ['--health-url', 'healthUrl'],
    ['--report', 'report'],
  ]);
  const options = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    const key = valueFlags.get(token);
    if (!key) {
      throw new Error(`Unknown argument: ${token}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${token}`);
    }
    if (Object.hasOwn(options, key)) {
      throw new Error(`Duplicate argument: ${token}`);
    }
    options[key] = value;
    i += 1;
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const { report: reportPath, ...gateOptions } = options;
  const report = await runRing0Gate(gateOptions);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (reportPath) {
    const resolved = resolve(reportPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, serialized, 'utf8');
  }
  process.stdout.write(serialized);
  if (report.status === 'failed') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
