#!/usr/bin/env node
/**
 * Ring 0 Black-Box Acceptance Gate.
 *
 * Runs against a clean isolated HOME, an empty pnpm store, and zero KB_CREATE_*
 * environment overrides (explicitly scrubbing every KB_CREATE_* key).
 *
 * Covers:
 * - CLI lifecycle: install.sh -> noninteractive `kb-create apply --platform-version <prev>`
 *   -> verify N-1 version -> write real `binary-source` beside saved release index
 *   (when candidateSourceUrl is set) -> real login + verify `{ ok: true, data: { authenticated: true } }`
 *   -> marketplace install -> external local link -> bare `kb-create update` -> verify target version
 *   -> offline isolation probe (confirming real network error code + loopback-only under `unshare -rn`)
 *   -> offline `rollback --yes --json` (< 10_000 ms SLA) -> verify N-1 version
 *   -> bare `kb-create update` -> verify target version.
 * - Clean published Compose boot & first-login authenticated check combining base
 *   Compose file + strictly digest-pinned override + temporary Gateway bootstrap
 *   admin override (`GATEWAY_BOOTSTRAP_ADMIN_EMAIL` / `GATEWAY_BOOTSTRAP_ADMIN_PASSWORD`),
 *   deleted in `finally`, with guaranteed teardown on partial startup failures.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { validatePinnedComposeYaml } from './ghcr-digest-guard.mjs';

export const RING0_SCHEMA = 'kb.ring0-report/1';
export const ROLLBACK_SLA_MS = 10_000;
export const DEFAULT_BASE_COMPOSE = 'infra/docker-compose.backend.yml';
export const RING0_ADMIN_EMAIL = 'ring0-admin@kblabs.local';

export const REQUIRED_CLI_STEPS = Object.freeze([
  'install',
  'apply_previous',
  'verify_previous_version',
  'first_login',
  'verify_auth_status',
  'marketplace_install',
  'local_link',
  'update_from_previous',
  'verify_target_version',
  'offline_rollback_probe',
  'offline_rollback',
  'verify_rolled_back_version',
  'update_again',
  'verify_updated_again_version',
]);

export const COMPOSE_STEPS = Object.freeze([
  'compose_validate_pinned',
  'compose_validate_effective_config',
  'compose_boot',
  'compose_first_login_auth',
  'compose_teardown',
]);

const VALID_MODES = new Set(['full', 'cli', 'compose']);
const REAL_OFFLINE_ERROR_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EADDRNOTAVAIL',
  'ERR_NETWORK_UNREACHABLE',
]);

function stripLeadingV(version) {
  return String(version ?? '').trim().replace(/^v/, '').replace(/-binaries$/, '');
}

/**
 * Strips credentials, path secrets, query parameters, and fragments — emits
 * strictly `origin` (e.g. `https://releases.example.com`), never raw URL secrets.
 */
export function sanitizeSourceOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Generates isolated per-run random secrets for Compose verification.
 * Secrets are passed directly to child env / ephemeral override and NEVER logged.
 */
export function buildComposeEnv(cleanEnv, targetVersion) {
  return {
    ...cleanEnv,
    BASE_IMAGE_TAG: targetVersion,
    GATEWAY_JWT_SECRET: randomBytes(32).toString('hex'),
    GATEWAY_INTERNAL_SECRET: randomBytes(32).toString('hex'),
    GATEWAY_BOOTSTRAP_ADMIN_EMAIL: RING0_ADMIN_EMAIL,
    GATEWAY_BOOTSTRAP_ADMIN_PASSWORD: `kb-${randomBytes(18).toString('base64url')}`,
  };
}

function renderBootstrapAuthComposeOverride(adminEmail, adminPassword) {
  return [
    '# Ephemeral Ring 0 bootstrap admin override (deleted in finally).',
    'services:',
    '  kb-gateway:',
    '    environment:',
    `      - GATEWAY_BOOTSTRAP_ADMIN_EMAIL=${adminEmail}`,
    `      - GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=${adminPassword}`,
    '',
  ].join('\n');
}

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

export function buildOfflineEnv(cleanEnv) {
  const env = { ...cleanEnv };
  for (const key of Object.keys(env)) {
    if (/^(http|https|all|no)_proxy$/i.test(key)) {
      delete env[key];
    }
  }
  env.HTTP_PROXY = 'http://127.0.0.1:1';
  env.HTTPS_PROXY = 'http://127.0.0.1:1';
  env.ALL_PROXY = 'http://127.0.0.1:1';
  env.NO_PROXY = '';
  env.npm_config_offline = 'true';
  return env;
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

async function defaultCheckFirstLoginAuth({ gatewayUrl, adminEmail = RING0_ADMIN_EMAIL, adminPassword }) {
  const base = gatewayUrl.replace(/\/+$/, '');
  try {
    const healthRes = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
    if (!healthRes.ok) {
      return { ok: false, authenticated: false, status: healthRes.status, error: `health returned ${healthRes.status}` };
    }
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!loginRes.ok) {
      return { ok: false, authenticated: false, status: loginRes.status, error: `login returned ${loginRes.status}` };
    }
    const loginBody = await loginRes.json().catch(() => ({}));
    const token = loginBody?.token ?? loginBody?.accessToken ?? null;
    const cookie = loginRes.headers.get('set-cookie') ?? '';
    const meHeaders = { Accept: 'application/json' };
    if (token) meHeaders.Authorization = `Bearer ${token}`;
    if (cookie) meHeaders.Cookie = cookie.split(';')[0];
    const meRes = await fetch(`${base}/api/auth/me`, {
      headers: meHeaders,
      signal: AbortSignal.timeout(10_000),
    });
    if (!meRes.ok) {
      return { ok: false, authenticated: false, status: meRes.status, error: `authenticated /api/auth/me returned ${meRes.status}` };
    }
    return { ok: true, authenticated: true, status: meRes.status };
  } catch (error) {
    return {
      ok: false,
      authenticated: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseInstalledVersion(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const candidate = parsed?.installedVersion ?? parsed?.version ?? parsed?.receipt?.plan?.serviceGraph?.platformVersion;
    if (typeof candidate === 'string' && candidate.trim()) {
      return stripLeadingV(candidate);
    }
  } catch {
    // Plain version string fallback
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * Strictly parses the real `kb auth status --json` envelope:
 * `{ ok: true, data: { authenticated: true, user|email|id: ... } }`.
 */
export function parseAuthStatusEnvelope(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { authenticated: false, identity: null };
  try {
    const parsed = JSON.parse(trimmed);
    const ok = parsed?.ok === true;
    const authenticated = parsed?.data?.authenticated === true;
    const identity = parsed?.data?.email ?? parsed?.data?.user?.email ?? parsed?.data?.user?.id ?? parsed?.data?.id ?? null;
    return { authenticated: ok && authenticated, identity };
  } catch {
    return { authenticated: false, identity: null };
  }
}

function parseOfflineProbeResult(stdout, { requireLoopbackOnly = false } = {}) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return { offlineVerified: false, reason: 'offline probe produced no JSON diagnostics' };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { offlineVerified: false, reason: `offline probe returned non-JSON output: ${trimmed.slice(0, 120)}` };
  }
  if (parsed.externalReached === true) {
    return { offlineVerified: false, reason: 'outbound network probe unexpectedly succeeded inside offline context' };
  }
  if (requireLoopbackOnly && parsed.loopbackOnly !== true) {
    return { offlineVerified: false, reason: 'network namespace check failed: non-loopback interface detected' };
  }
  if (!parsed.externalErrorCode || !REAL_OFFLINE_ERROR_CODES.has(parsed.externalErrorCode)) {
    return {
      offlineVerified: false,
      reason: `unexpected offline probe error code: ${parsed.externalErrorCode ?? '<missing>'}`,
    };
  }
  return {
    offlineVerified: true,
    loopbackOnly: Boolean(parsed.loopbackOnly),
    externalErrorCode: parsed.externalErrorCode,
  };
}

function composeArgs(projectName, files, tail) {
  const args = ['compose', '-p', projectName];
  for (const file of files) {
    if (file) args.push('-f', file);
  }
  args.push(...tail);
  return args;
}

const OFFLINE_PROBE_SCRIPT = [
  'const os = require("node:os");',
  'const net = require("node:net");',
  'const ifaces = Object.values(os.networkInterfaces()).flat().filter(Boolean);',
  'const loopbackOnly = ifaces.every((i) => i.internal === true);',
  'const sock = net.createConnection({ host: "1.1.1.1", port: 443 });',
  'const timer = setTimeout(() => { sock.destroy(); console.log(JSON.stringify({ loopbackOnly, externalReached: false, externalErrorCode: "ETIMEDOUT" })); process.exit(2); }, 1500);',
  'sock.on("connect", () => { clearTimeout(timer); sock.destroy(); console.log(JSON.stringify({ loopbackOnly, externalReached: true, externalErrorCode: null })); process.exit(0); });',
  'sock.on("error", (err) => { clearTimeout(timer); console.log(JSON.stringify({ loopbackOnly, externalReached: false, externalErrorCode: err.code || err.name || "UNKNOWN" })); process.exit(0); });',
].join(' ');

/**
 * Executes (or dry-run validates) the Ring 0 black-box acceptance gate.
 * Resolves all caller-supplied paths to absolute paths before switching child
 * cwd to isolated temp HOME. Never emits raw candidateSourceUrl secrets.
 */
export async function runRing0Gate({
  mode = 'full',
  channel = 'stable',
  targetVersion,
  previousVersion = null,
  candidateId = null,
  indexDigest = null,
  candidateSourceUrl = null,
  installScript = 'tools/kb-create/install.sh',
  marketplacePlugin = '@kb-labs/commit',
  localPluginDir = null,
  baseComposeFile = DEFAULT_BASE_COMPOSE,
  composeFile = null,
  composeYaml = null,
  composeProject = null,
  healthUrl = 'http://127.0.0.1:4000',
  rollbackSlaMs = ROLLBACK_SLA_MS,
  useNetworkNamespace = null,
  baseEnv = process.env,
  callerCwd = process.cwd(),
  dryRun = false,
  runCommand = defaultRunCommand,
  checkFirstLoginAuth = defaultCheckFirstLoginAuth,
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

  const runCli = mode === 'full' || mode === 'cli';
  const runCompose = mode === 'full' || mode === 'compose';
  const normalizedTarget = stripLeadingV(targetVersion);
  const normalizedPrevious = previousVersion ? stripLeadingV(previousVersion) : null;
  const sanitizedOrigin = sanitizeSourceOrigin(candidateSourceUrl);

  if (runCli && !normalizedPrevious) {
    throw new Error('Ring 0 CLI mode requires previousVersion (N-1) to verify update and rollback transitions');
  }

  // Resolve ALL input paths to absolute paths BEFORE switching child cwd to temp HOME.
  const absInstallScript = resolve(callerCwd, installScript);
  const absLocalPluginDir = localPluginDir ? resolve(callerCwd, localPluginDir) : null;
  const absBaseComposeFile = baseComposeFile ? resolve(callerCwd, baseComposeFile) : null;
  const absComposeFileInput = composeFile ? resolve(callerCwd, composeFile) : null;

  const startedAt = new Date().toISOString();
  const totalStart = now();
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-ring0-'));
  const homeDir = join(tempRoot, 'home');
  const pnpmStoreDir = join(tempRoot, 'pnpm-store');
  const pluginDir = absLocalPluginDir ?? join(tempRoot, 'local-plugin');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(pnpmStoreDir, { recursive: true });
  if (!absLocalPluginDir) {
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/ring0-local-fixture', version: '0.0.0' }),
    );
  }

  const { env, scrubbedKeys } = buildCleanEnv(baseEnv, { homeDir, pnpmStoreDir });
  assertScrubbedEnv(env);

  const projectName = composeProject ?? `kb-ring0-${Date.now()}`;
  const steps = [];
  let failedStep = null;
  let failureMessage = null;
  let rollbackElapsedMs = null;
  let rollbackWithinSla = null;
  let activeComposeFile = absComposeFileInput;
  const gatewayBaseUrl = healthUrl.replace(/\/health\/?$/, '');

  const recordStep = (step, status, elapsedMs, details = {}) => {
    steps.push({ step, status, elapsedMs: Math.max(0, Math.round(elapsedMs)), ...details });
  };

  try {
    if (dryRun) {
      if (runCompose) {
        const yamlText = composeYaml ?? (absComposeFileInput ? readFileSync(absComposeFileInput, 'utf8') : null);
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
        targetVersion: normalizedTarget,
        previousVersion: normalizedPrevious,
        ...(candidateId ? { candidateId } : {}),
        ...(indexDigest ? { indexDigest } : {}),
        candidateSourceOrigin: sanitizedOrigin,
        scrubbedEnvKeys: scrubbedKeys.sort(),
        rollbackElapsedMs: null,
        rollbackSlaMs,
        rollbackWithinSla: null,
        resolvedPaths: {
          installScript: absInstallScript,
          localPluginDir: pluginDir,
          baseComposeFile: absBaseComposeFile,
          composeFile: activeComposeFile,
        },
        steps,
        failedStep: null,
        error: null,
        startedAt,
        finishedAt: new Date().toISOString(),
        totalElapsedMs: Math.max(0, Math.round(now() - totalStart)),
      };
    }

    const execChecked = async (step, cmd, args, stepEnvOverride = null) => {
      const stepEnv = stepEnvOverride ?? env;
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
      const previousTag = `v${normalizedPrevious}-binaries`;
      const useUnshare = useNetworkNamespace === null
        ? process.platform === 'linux' && existsSync('/usr/bin/unshare')
        : Boolean(useNetworkNamespace);
      const wrapOffline = (cmd, args) => (useUnshare ? ['unshare', ['-rn', cmd, ...args]] : [cmd, args]);

      const beforeSteps = [
        { step: 'install', cmd: 'sh', args: [absInstallScript, '--channel', channel, '--version', previousTag] },
        { step: 'apply_previous', cmd: 'kb-create', args: ['apply', '--platform-version', normalizedPrevious] },
        { step: 'verify_previous_version', cmd: 'kb-create', args: ['status', '--json'], expectVersion: normalizedPrevious },
      ];

      for (const entry of beforeSteps) {
        const outcome = await execChecked(entry.step, entry.cmd, entry.args, env);
        if (!outcome.ok) break;
        if (entry.expectVersion) {
          const observed = parseInstalledVersion(outcome.res.stdout);
          if (observed !== entry.expectVersion) {
            const msg = `RING0_VERSION_MISMATCH at ${entry.step}: expected=${entry.expectVersion}, observed=${observed ?? '<missing>'}`;
            recordStep(entry.step, 'failed', outcome.elapsed, {
              exitCode: 0,
              expectedVersion: entry.expectVersion,
              observedVersion: observed,
              error: msg,
            });
            failedStep = entry.step;
            failureMessage = msg;
            break;
          }
          recordStep(entry.step, 'passed', outcome.elapsed, {
            exitCode: 0,
            expectedVersion: entry.expectVersion,
            observedVersion: observed,
          });
          continue;
        }
        recordStep(entry.step, 'passed', outcome.elapsed, { exitCode: 0 });
      }

      // Write real `binary-source` file beside the saved release index (matches
      // selectBinarySource in tools/kb-create/v2/cmd/kb-create-v2/resolve_command.go)
      // AFTER installing N-1 so bare `kb-create update` resolves the staged candidate.
      if (!failedStep && candidateSourceUrl) {
        const binarySourceDir = join(homeDir, '.local', 'share', 'kb-create');
        mkdirSync(binarySourceDir, { recursive: true });
        writeFileSync(join(binarySourceDir, 'binary-source'), `${candidateSourceUrl.trim()}\n`, { mode: 0o600 });
      }

      if (!failedStep) {
        const [probeCmd, probeArgs] = wrapOffline(process.execPath, ['-e', OFFLINE_PROBE_SCRIPT]);
        const [rollbackCmd, rollbackArgs] = wrapOffline('kb-create', ['rollback', '--yes', '--json']);

        const remainingPlan = [
          // Execute genuine login followed by strict `{ ok: true, data: { authenticated: true } }` check.
          { step: 'first_login', cmd: 'kb', args: ['auth', 'login', '--email', RING0_ADMIN_EMAIL] },
          { step: 'verify_auth_status', cmd: 'kb', args: ['auth', 'status', '--json'], expectAuthEnvelope: true },
          { step: 'marketplace_install', cmd: 'kb', args: ['marketplace', 'install', marketplacePlugin] },
          { step: 'local_link', cmd: 'kb', args: ['marketplace', 'link', pluginDir, '--external'] },
          // Bare `kb-create update` — zero override flags and zero KB_CREATE_* env vars.
          { step: 'update_from_previous', cmd: 'kb-create', args: ['update'] },
          { step: 'verify_target_version', cmd: 'kb-create', args: ['status', '--json'], expectVersion: normalizedTarget },
          { step: 'offline_rollback_probe', cmd: probeCmd, args: probeArgs, offline: true, isOfflineProbe: true },
          { step: 'offline_rollback', cmd: rollbackCmd, args: rollbackArgs, offline: true },
          { step: 'verify_rolled_back_version', cmd: 'kb-create', args: ['status', '--json'], expectVersion: normalizedPrevious },
          { step: 'update_again', cmd: 'kb-create', args: ['update'] },
          { step: 'verify_updated_again_version', cmd: 'kb-create', args: ['status', '--json'], expectVersion: normalizedTarget },
        ];

        for (const entry of remainingPlan) {
          const stepEnv = entry.offline ? buildOfflineEnv(env) : env;
          if (entry.isOfflineProbe) {
            assertScrubbedEnv(stepEnv);
            const t0 = now();
            const probeRes = await runCommand(entry.step, entry.cmd, entry.args, { cwd: homeDir, env: stepEnv });
            const elapsed = now() - t0;
            if (probeRes.exitCode !== 0) {
              const detail = (probeRes.stderr || probeRes.stdout || `exit code ${probeRes.exitCode}`).trim();
              const msg = `RING0_OFFLINE_NOT_ISOLATED: offline probe wrapper failed (exit ${probeRes.exitCode}): ${detail}`;
              recordStep(entry.step, 'failed', elapsed, { exitCode: probeRes.exitCode, offlineVerified: false, error: msg });
              failedStep = entry.step;
              failureMessage = msg;
              break;
            }
            const parsedProbe = parseOfflineProbeResult(probeRes.stdout, { requireLoopbackOnly: useUnshare });
            if (!parsedProbe.offlineVerified) {
              const msg = `RING0_OFFLINE_NOT_ISOLATED: ${parsedProbe.reason}`;
              recordStep(entry.step, 'failed', elapsed, { exitCode: 0, offlineVerified: false, error: msg });
              failedStep = entry.step;
              failureMessage = msg;
              break;
            }
            recordStep(entry.step, 'passed', elapsed, {
              exitCode: 0,
              offlineVerified: true,
              loopbackOnly: parsedProbe.loopbackOnly,
              externalErrorCode: parsedProbe.externalErrorCode,
            });
            continue;
          }

          const outcome = await execChecked(entry.step, entry.cmd, entry.args, stepEnv);
          if (!outcome.ok) break;

          if (entry.expectAuthEnvelope) {
            const auth = parseAuthStatusEnvelope(outcome.res.stdout);
            if (!auth.authenticated) {
              const msg = 'RING0_AUTH_FAILED: verify_auth_status did not return { ok: true, data: { authenticated: true } }';
              recordStep(entry.step, 'failed', outcome.elapsed, { exitCode: 0, authenticated: false, error: msg });
              failedStep = entry.step;
              failureMessage = msg;
              break;
            }
            recordStep(entry.step, 'passed', outcome.elapsed, { exitCode: 0, authenticated: true });
            continue;
          }

          if (entry.expectVersion) {
            const observed = parseInstalledVersion(outcome.res.stdout);
            if (observed !== entry.expectVersion) {
              const msg = `RING0_VERSION_MISMATCH at ${entry.step}: expected=${entry.expectVersion}, observed=${observed ?? '<missing>'}`;
              recordStep(entry.step, 'failed', outcome.elapsed, {
                exitCode: 0,
                expectedVersion: entry.expectVersion,
                observedVersion: observed,
                error: msg,
              });
              failedStep = entry.step;
              failureMessage = msg;
              break;
            }
            recordStep(entry.step, 'passed', outcome.elapsed, {
              exitCode: 0,
              expectedVersion: entry.expectVersion,
              observedVersion: observed,
            });
            continue;
          }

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
    }

    if (runCompose && !failedStep) {
      let composeAttempted = false;
      const composeEnv = buildComposeEnv(env, normalizedTarget);
      const authOverrideFile = join(tempRoot, 'docker-compose.ring0-auth.yml');
      writeFileSync(
        authOverrideFile,
        renderBootstrapAuthComposeOverride(
          composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL,
          composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
        ),
        { mode: 0o600 },
      );
      let composeFiles = [];

      try {
        const tValidate = now();
        let yamlText = composeYaml;
        if (!yamlText && activeComposeFile) {
          yamlText = readFileSync(activeComposeFile, 'utf8');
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

        const effectiveBase = absBaseComposeFile && existsSync(absBaseComposeFile) ? absBaseComposeFile : null;
        if (!effectiveBase) {
          throw new Error(`Ring 0 compose check requires base Compose file at ${absBaseComposeFile ?? '<unset>'}`);
        }
        composeFiles = [effectiveBase, activeComposeFile, authOverrideFile];

        const cfgRes = await execChecked(
          'compose_validate_effective_config',
          'docker',
          composeArgs(projectName, composeFiles, ['config', '--quiet']),
          composeEnv,
        );
        if (!cfgRes.ok) {
          return {
            schema: RING0_SCHEMA,
            status: 'failed',
            passed: false,
            mode,
            channel,
            targetVersion: normalizedTarget,
            previousVersion: normalizedPrevious,
            ...(candidateId ? { candidateId } : {}),
            ...(indexDigest ? { indexDigest } : {}),
            candidateSourceOrigin: sanitizedOrigin,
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
        recordStep('compose_validate_effective_config', 'passed', cfgRes.elapsed, { exitCode: 0 });

        composeAttempted = true;
        const bootRes = await execChecked(
          'compose_boot',
          'docker',
          composeArgs(projectName, composeFiles, ['up', '-d', '--wait']),
          composeEnv,
        );
        if (bootRes.ok) {
          recordStep('compose_boot', 'passed', bootRes.elapsed, { exitCode: 0 });

          const tAuth = now();
          const authCheck = await checkFirstLoginAuth({
            gatewayUrl: gatewayBaseUrl,
            adminEmail: composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL,
            adminPassword: composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
          });
          const authElapsed = now() - tAuth;
          if (!authCheck.ok || authCheck.authenticated !== true) {
            const msg = `First-login authenticated check failed at ${gatewayBaseUrl} (httpStatus=${authCheck.status}): ${authCheck.error ?? 'authenticated !== true'}`;
            recordStep('compose_first_login_auth', 'failed', authElapsed, {
              httpStatus: authCheck.status,
              authenticated: Boolean(authCheck.authenticated),
              error: msg,
            });
            failedStep = 'compose_first_login_auth';
            failureMessage = msg;
          } else {
            recordStep('compose_first_login_auth', 'passed', authElapsed, {
              httpStatus: authCheck.status,
              authenticated: true,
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
        if (composeAttempted) {
          const tDown = now();
          const downRes = await runCommand(
            'compose_teardown',
            'docker',
            composeArgs(projectName, composeFiles, ['down', '-v', '--remove-orphans']),
            { cwd: homeDir, env: composeEnv },
          );
          if (downRes.exitCode !== 0) {
            const detail = (downRes.stderr || downRes.stdout || `exit code ${downRes.exitCode}`).trim();
            recordStep('compose_teardown', 'failed', now() - tDown, {
              exitCode: downRes.exitCode,
              error: detail,
            });
            if (!failedStep) {
              failedStep = 'compose_teardown';
              failureMessage = `compose_teardown failed (exit ${downRes.exitCode}): ${detail}`;
            } else {
              failureMessage = `${failureMessage}; compose_teardown also failed (exit ${downRes.exitCode}): ${detail}`;
            }
          } else {
            recordStep('compose_teardown', 'passed', now() - tDown, { exitCode: 0 });
          }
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
    targetVersion: normalizedTarget,
    previousVersion: normalizedPrevious,
    ...(candidateId ? { candidateId } : {}),
    ...(indexDigest ? { indexDigest } : {}),
    candidateSourceOrigin: sanitizedOrigin,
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
    ['--candidate-id', 'candidateId'],
    ['--index-digest', 'indexDigest'],
    ['--candidate-source-url', 'candidateSourceUrl'],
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
  const resolvedReportPath = reportPath ? resolve(reportPath) : null;
  const report = await runRing0Gate({ ...gateOptions, callerCwd: process.cwd() });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (resolvedReportPath) {
    mkdirSync(dirname(resolvedReportPath), { recursive: true });
    writeFileSync(resolvedReportPath, serialized, 'utf8');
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
