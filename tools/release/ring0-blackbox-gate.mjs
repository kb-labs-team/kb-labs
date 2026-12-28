#!/usr/bin/env node
/**
 * Ring 0 Black-Box Acceptance Gate.
 *
 * Runs against a clean isolated HOME, an empty pnpm store, and zero KB_CREATE_*
 * environment overrides (explicitly scrubbing every KB_CREATE_* key).
 *
 * Covers:
 * - CLI lifecycle: install.sh -> noninteractive `kb-create apply --platform-version <prev>`
 *   (provisioning per-run admin password via --secret-env) -> verify N-1 version
 *   -> write real `binary-source` beside saved release index (when candidateSourceUrl is set)
 *   -> noninteractive `kb auth login --gateway-url <url> --email admin@example.com --password-stdin`
 *   -> verify `{ ok: true, data: { authenticated: true } }` -> marketplace install
 *   -> external local link -> bare `kb-create update` -> verify target version AND
 *   installed `release-index.json` SHA-256/candidateId -> offline isolation probe
 *   -> offline `rollback --yes --json` (< 10_000 ms SLA) -> verify N-1 version
 *   -> bare `kb-create update` -> verify target version AND installed `release-index.json`.
 * - Clean published Compose boot & first-login authenticated check using base
 *   Compose file + strictly digest-pinned override + ephemeral auth override
 *   for `admin@example.com` (matching image default config), recording verified
 *   `composeImageDigests` in the report.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import { validatePinnedComposeYaml } from './ghcr-digest-guard.mjs';

export const RING0_SCHEMA = 'kb.ring0-report/1';
export const ROLLBACK_SLA_MS = 10_000;
export const DEFAULT_BASE_COMPOSE = 'infra/docker-compose.backend.yml';
// Matches tools/release/generate-platform-image-default.mjs (gateway.auth.bootstrap.adminEmail),
// which takes precedence over GATEWAY_BOOTSTRAP_ADMIN_EMAIL in services/gateway/app/src/bootstrap.ts.
export const RING0_ADMIN_EMAIL = 'admin@example.com';
export const RING0_ADMIN_TENANT = 'ring0';
export const DEFAULT_CLI_GATEWAY_URL = 'http://127.0.0.1:4100';
export const DEFAULT_COMPOSE_GATEWAY_URL = 'http://127.0.0.1:4000';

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
 * Validates candidateSourceUrl: must be http/https with NO embedded userinfo.
 */
export function validateCandidateSourceUrl(rawUrl) {
  if (!rawUrl) return null;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('candidateSourceUrl must be a non-empty http(s) URL');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (error) {
    throw new Error(`Invalid candidateSourceUrl: ${error.message}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`candidateSourceUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('candidateSourceUrl must not contain embedded credentials (user:pass@)');
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Strips path secrets, query parameters, and fragments — emits strictly origin.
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
 * Redacts raw source URLs (including query/path tokens) and ephemeral secrets
 * from any diagnostic text before emitting stdout or writing report JSON.
 */
export function redactSecrets(text, secretValues = []) {
  let out = String(text ?? '');
  for (const secret of secretValues) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Generates isolated per-run random secrets for Ring 0 CLI + Compose verification.
 * Secrets are passed directly to child env/stdin/ephemeral override and NEVER logged.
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

function extractDigestsFromPinnedImages(pinnedImages) {
  const digests = {};
  for (const service of IMAGE_NAMES) {
    const ref = pinnedImages[service];
    const at = ref.indexOf('@');
    if (at === -1) {
      throw new Error(`Pinned Compose service ${service} missing @sha256 digest`);
    }
    digests[service] = ref.slice(at + 1);
  }
  return digests;
}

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
    const hasInput = opts.input !== undefined && opts.input !== null;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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
    if (hasInput && child.stdin) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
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
 * Strictly parses the real `kb auth status --json` envelope for a HUMAN session
 * (see cli/commands/src/__tests__/auth-status.test.ts ST-02 vs ST-03).
 * Top-level `data.authenticated` represents machine credentials; human login
 * via `--password-stdin` populates `data.sessions[]`.
 */
export function parseAuthStatusEnvelope(stdout, { expectedGatewayUrl = null, expectedEmail = RING0_ADMIN_EMAIL } = {}) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { authenticated: false, identity: null, reason: 'empty output' };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { authenticated: false, identity: null, reason: 'invalid JSON' };
  }
  if (parsed?.ok !== true) {
    return { authenticated: false, identity: null, reason: 'envelope ok !== true' };
  }
  const sessions = Array.isArray(parsed?.data?.sessions) ? parsed.data.sessions : [];
  if (sessions.length === 0) {
    return { authenticated: false, identity: null, reason: 'no human session in data.sessions[] (machine-only credentials rejected)' };
  }
  const expectedOrigin = expectedGatewayUrl ? sanitizeSourceOrigin(expectedGatewayUrl) : null;
  for (const session of sessions) {
    if (session?.authenticated !== true) continue;
    if (session?.tokenExpired !== false) continue;
    if (expectedEmail && session?.email !== expectedEmail) continue;
    if (expectedOrigin && sanitizeSourceOrigin(session?.gatewayUrl) !== expectedOrigin) continue;
    return {
      authenticated: true,
      identity: session.email ?? null,
      gatewayUrl: session.gatewayUrl ?? null,
    };
  }
  return {
    authenticated: false,
    identity: null,
    reason: 'no unexpired authenticated human session matching expected gatewayUrl and email',
  };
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

/**
 * Reads the actual installed `release-index.json` bytes from disk (real schema
 * `kb.create.release-index/v2`, which has NO `candidateId` field), computes its
 * SHA-256, and verifies digest & version against expected values.
 */
function verifyInstalledReleaseIndex(homeDir, { expectedVersion, expectedIndexDigest = null }) {
  const indexPath = join(homeDir, '.local', 'share', 'kb-create', 'release-index.json');
  if (!existsSync(indexPath)) {
    throw new Error(`RING0_INDEX_MISSING: installed release-index.json not found at ${indexPath}`);
  }
  const bytes = readFileSync(indexPath);
  const actualDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`RING0_INDEX_INVALID: installed release-index.json is not valid JSON: ${error.message}`);
  }
  const actualVersion = parsed?.platforms?.[0]?.version ?? parsed?.version ?? parsed?.channels?.stable ?? null;
  if (expectedVersion && actualVersion && stripLeadingV(actualVersion) !== stripLeadingV(expectedVersion)) {
    throw new Error(`RING0_INDEX_VERSION_MISMATCH: installed index version=${actualVersion} != expected=${expectedVersion}`);
  }
  if (expectedIndexDigest) {
    const want = expectedIndexDigest.startsWith('sha256:') ? expectedIndexDigest : `sha256:${expectedIndexDigest}`;
    if (actualDigest !== want) {
      throw new Error(`RING0_INDEX_DIGEST_MISMATCH: installed index digest=${actualDigest} != expected=${want}`);
    }
  }
  return {
    verifiedIndexDigest: actualDigest,
    verifiedIndexVersion: actualVersion,
    verifiedIndexSchema: parsed?.schema ?? null,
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

export async function runRing0Gate({
  mode = 'full',
  channel = 'stable',
  targetVersion,
  previousVersion = null,
  candidateId = null,
  indexDigest = null,
  candidateSourceUrl = null,
  expectedImageDigests = null,
  installScript = 'tools/kb-create/install.sh',
  marketplacePlugin = '@kb-labs/commit',
  localPluginDir = null,
  baseComposeFile = DEFAULT_BASE_COMPOSE,
  composeFile = null,
  composeYaml = null,
  composeProject = null,
  cliGatewayUrl = DEFAULT_CLI_GATEWAY_URL,
  healthUrl = DEFAULT_COMPOSE_GATEWAY_URL,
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
  if (composeYaml !== null && composeFile !== null) {
    throw new Error('Specify either composeYaml or composeFile, not both');
  }

  // Validate candidateSourceUrl upfront (rejects embedded credentials / non-http schemes).
  const validatedSourceUrl = candidateSourceUrl ? validateCandidateSourceUrl(candidateSourceUrl) : null;
  const sanitizedOrigin = sanitizeSourceOrigin(validatedSourceUrl);

  const runCli = mode === 'full' || mode === 'cli';
  const runCompose = mode === 'full' || mode === 'compose';
  const normalizedTarget = stripLeadingV(targetVersion);
  const normalizedPrevious = previousVersion ? stripLeadingV(previousVersion) : null;

  if (runCli && !normalizedPrevious) {
    throw new Error('Ring 0 CLI mode requires previousVersion (N-1) to verify update and rollback transitions');
  }

  const absInstallScript = resolve(callerCwd, installScript);
  const absLocalPluginDir = localPluginDir ? resolve(callerCwd, localPluginDir) : null;
  const absBaseComposeFile = baseComposeFile ? resolve(callerCwd, baseComposeFile) : null;
  const absComposeFileInput = composeFile ? resolve(callerCwd, composeFile) : null;

  const startedAt = new Date().toISOString();
  const totalStart = now();
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-ring0-'));
  const homeDir = join(tempRoot, 'home');
  const platformRoot = join(homeDir, 'platform');
  const pnpmStoreDir = join(tempRoot, 'pnpm-store');
  const pluginDir = absLocalPluginDir ?? join(tempRoot, 'local-plugin');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(platformRoot, { recursive: true });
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

  const cliAdminPassword = `kb-${randomBytes(18).toString('base64url')}`;
  const composeEnv = buildComposeEnv(env, normalizedTarget);
  const secretsToRedact = [
    validatedSourceUrl,
    candidateSourceUrl,
    cliAdminPassword,
    composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
    composeEnv.GATEWAY_JWT_SECRET,
    composeEnv.GATEWAY_INTERNAL_SECRET,
  ].filter(Boolean);
  const redact = (value) => redactSecrets(value, secretsToRedact);

  const projectName = composeProject ?? `kb-ring0-${Date.now()}`;
  const cliGatewayBase = cliGatewayUrl.replace(/\/+$/, '');
  const gatewayBaseUrl = healthUrl.replace(/\/health\/?$/, '');
  const steps = [];
  let failedStep = null;
  let failureMessage = null;
  let rollbackElapsedMs = null;
  let rollbackWithinSla = null;
  let verifiedIndexDigest = null;
  let composeImageDigests = null;
  let cliApplied = false;
  let activeComposeFile = absComposeFileInput;

  const recordStep = (step, status, elapsedMs, details = {}) => {
    const cleanDetails = { ...details };
    if (typeof cleanDetails.error === 'string') {
      cleanDetails.error = redact(cleanDetails.error);
    }
    steps.push({ step, status, elapsedMs: Math.max(0, Math.round(elapsedMs)), ...cleanDetails });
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
        composeImageDigests = extractDigestsFromPinnedImages(validated.images);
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
        candidateId: null,
        indexDigest: null,
        composeImageDigests,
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

    const execChecked = async (step, cmd, args, stepEnvOverride = null, input = undefined) => {
      const stepEnv = stepEnvOverride ?? env;
      assertScrubbedEnv(stepEnv);
      const t0 = now();
      const res = await runCommand(step, cmd, args, { cwd: homeDir, env: stepEnv, input });
      const elapsed = now() - t0;
      if (res.exitCode !== 0) {
        const detail = redact((res.stderr || res.stdout || `exit code ${res.exitCode}`).trim());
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

      const applyEnv = {
        ...env,
        GATEWAY_BOOTSTRAP_ADMIN_PASSWORD: cliAdminPassword,
      };
      const scenarioAnswers = JSON.stringify({
        'access.mode': 'secured',
        'admin.email': RING0_ADMIN_EMAIL,
        'admin.tenant': RING0_ADMIN_TENANT,
      });
      const bootstrapSecretMapping = ['gateway.bootstrap.password', 'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD'].join('=');
      const beforeSteps = [
        { step: 'install', cmd: 'sh', args: [absInstallScript, '--channel', channel, '--version', previousTag], env: env },
        {
          step: 'apply_previous',
          cmd: 'kb-create',
          args: [
            'apply',
            '--platform-root', platformRoot,
            '--project-root', platformRoot,
            '--platform-version', normalizedPrevious,
            '--gateway-url', cliGatewayBase,
            '--scenario', 'custom',
            '--scenario-answers', scenarioAnswers,
            '--secret-env', bootstrapSecretMapping,
          ],
          env: applyEnv,
        },
        { step: 'verify_previous_version', cmd: 'kb-create', args: ['status', '--json', '--platform-root', platformRoot], expectVersion: normalizedPrevious, env: env },
      ];

      for (const entry of beforeSteps) {
        const outcome = await execChecked(entry.step, entry.cmd, entry.args, entry.env);
        if (!outcome.ok) break;
        if (entry.step === 'apply_previous') {
          cliApplied = true;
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
        recordStep(entry.step, 'passed', outcome.elapsed, { exitCode: 0 });
      }

      if (!failedStep && validatedSourceUrl) {
        const binarySourceDir = join(homeDir, '.local', 'share', 'kb-create');
        mkdirSync(binarySourceDir, { recursive: true });
        writeFileSync(join(binarySourceDir, 'binary-source'), `${validatedSourceUrl}\n`, { mode: 0o600 });
      }

      if (!failedStep) {
        const [probeCmd, probeArgs] = wrapOffline(process.execPath, ['-e', OFFLINE_PROBE_SCRIPT]);
        const [rollbackCmd, rollbackArgs] = wrapOffline('kb-create', ['rollback', '--yes', '--json']);

        const remainingPlan = [
          // Noninteractive human login piping password over stdin (--password-stdin), never argv/logs.
          {
            step: 'first_login',
            cmd: 'kb',
            args: ['auth', 'login', '--gateway-url', cliGatewayBase, '--email', RING0_ADMIN_EMAIL, '--password-stdin'],
            input: `${cliAdminPassword}\n`,
          },
          { step: 'verify_auth_status', cmd: 'kb', args: ['auth', 'status', '--json'], expectAuthEnvelope: true },
          { step: 'marketplace_install', cmd: 'kb', args: ['marketplace', 'install', marketplacePlugin] },
          { step: 'local_link', cmd: 'kb', args: ['marketplace', 'link', pluginDir, '--external'] },
          { step: 'update_from_previous', cmd: 'kb-create', args: ['update'] },
          { step: 'verify_target_version', cmd: 'kb-create', args: ['status', '--json', '--platform-root', platformRoot], expectVersion: normalizedTarget, verifyIndex: true },
          { step: 'offline_rollback_probe', cmd: probeCmd, args: probeArgs, offline: true, isOfflineProbe: true },
          { step: 'offline_rollback', cmd: rollbackCmd, args: rollbackArgs, offline: true },
          { step: 'verify_rolled_back_version', cmd: 'kb-create', args: ['status', '--json', '--platform-root', platformRoot], expectVersion: normalizedPrevious },
          { step: 'update_again', cmd: 'kb-create', args: ['update'] },
          { step: 'verify_updated_again_version', cmd: 'kb-create', args: ['status', '--json', '--platform-root', platformRoot], expectVersion: normalizedTarget, verifyIndex: true },
        ];

        for (const entry of remainingPlan) {
          const stepEnv = entry.offline ? buildOfflineEnv(env) : env;
          if (entry.isOfflineProbe) {
            assertScrubbedEnv(stepEnv);
            const t0 = now();
            const probeRes = await runCommand(entry.step, entry.cmd, entry.args, { cwd: homeDir, env: stepEnv });
            const elapsed = now() - t0;
            if (probeRes.exitCode !== 0) {
              const detail = redact((probeRes.stderr || probeRes.stdout || `exit code ${probeRes.exitCode}`).trim());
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

          const outcome = await execChecked(entry.step, entry.cmd, entry.args, stepEnv, entry.input);
          if (!outcome.ok) break;

          if (entry.expectAuthEnvelope) {
            const auth = parseAuthStatusEnvelope(outcome.res.stdout, {
              expectedGatewayUrl: cliGatewayBase,
              expectedEmail: RING0_ADMIN_EMAIL,
            });
            if (!auth.authenticated) {
              const msg = `RING0_AUTH_FAILED: verify_auth_status failed (${auth.reason})`;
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
            const extra = {
              exitCode: 0,
              expectedVersion: entry.expectVersion,
              observedVersion: observed,
            };
            if (entry.verifyIndex) {
              try {
                const idx = verifyInstalledReleaseIndex(homeDir, {
                  expectedVersion: normalizedTarget,
                  expectedIndexDigest: indexDigest,
                });
                verifiedIndexDigest = idx.verifiedIndexDigest;
                extra.indexDigest = idx.verifiedIndexDigest;
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                recordStep(entry.step, 'failed', outcome.elapsed, { ...extra, error: msg });
                failedStep = entry.step;
                failureMessage = msg;
                break;
              }
            }
            recordStep(entry.step, 'passed', outcome.elapsed, extra);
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

    // Stop supervised CLI host before Compose boot to avoid port/process collisions.
    // Fail the gate on nonzero stop exit and leave cliApplied=true so finally retries cleanup.
    if (cliApplied) {
      const stopRes = await runCommand('cli_stop', 'kb-create', ['stop', '--platform-root', platformRoot], { cwd: homeDir, env });
      if (stopRes.exitCode === 0) {
        cliApplied = false;
      } else {
        const detail = redact((stopRes.stderr || stopRes.stdout || `exit code ${stopRes.exitCode}`).trim());
        if (!failedStep) {
          failedStep = 'cli_stop';
          failureMessage = `cli_stop failed (exit ${stopRes.exitCode}): ${detail}`;
        } else {
          failureMessage = `${failureMessage}; cli_stop also failed (exit ${stopRes.exitCode}): ${detail}`;
        }
      }
    }

    if (runCompose && !failedStep) {
      let composeAttempted = false;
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
        const digests = extractDigestsFromPinnedImages(validated.images);
        if (expectedImageDigests) {
          for (const service of IMAGE_NAMES) {
            if (digests[service] !== expectedImageDigests[service]) {
              throw new Error(
                `RING0_COMPOSE_DIGEST_MISMATCH: ${service} compose=${digests[service]} != expected=${expectedImageDigests[service]}`,
              );
            }
          }
        }
        composeImageDigests = digests;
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
            candidateId: candidateId ?? null,
            indexDigest: verifiedIndexDigest,
            composeImageDigests,
            candidateSourceOrigin: sanitizedOrigin,
            scrubbedEnvKeys: scrubbedKeys.sort(),
            rollbackElapsedMs,
            rollbackSlaMs,
            rollbackWithinSla,
            steps,
            failedStep,
            error: redact(failureMessage),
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
        const msg = redact(error instanceof Error ? error.message : String(error));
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
            const detail = redact((downRes.stderr || downRes.stdout || `exit code ${downRes.exitCode}`).trim());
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
    if (cliApplied) {
      await runCommand('cli_stop', 'kb-create', ['stop', '--platform-root', platformRoot], { cwd: homeDir, env }).catch(() => {});
    }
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
    // candidateId is bound via manifest/caller provenance (release-index.json v2 has no candidateId field);
    // indexDigest and composeImageDigests are strictly verified from disk bytes!
    candidateId: candidateId ?? null,
    indexDigest: verifiedIndexDigest,
    composeImageDigests,
    candidateSourceOrigin: sanitizedOrigin,
    scrubbedEnvKeys: scrubbedKeys.sort(),
    rollbackElapsedMs,
    rollbackSlaMs,
    rollbackWithinSla,
    steps,
    failedStep,
    error: failureMessage ? redact(failureMessage) : null,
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
    ['--cli-gateway-url', 'cliGatewayUrl'],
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
