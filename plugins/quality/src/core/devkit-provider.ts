import { createHash } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import type { ExecResult } from '@kb-labs/sdk';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_SCAN_LIMITS,
  type ProviderHealthSummary,
  type QualityPolicy,
  type QualityStandardEntry,
  type StandardDomain,
} from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import {
  buildArchitectureFromDevkitGraph,
  type DevkitBoundaryRules,
  type DevkitCategoriesMeta,
  type DevkitCategoryRecordMeta,
  type DevkitDepsEdge,
  type DevkitDepsPackage,
  type DevkitDepsPayload,
} from './devkit-architecture.js';
import { evaluateScopedStandard, type RawStandardFinding } from './policy-store.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { withSingleflight } from './singleflight.js';

export {
  buildArchitectureFromDevkitGraph,
  type DevkitBoundaryRules,
  type DevkitCategoriesMeta,
  type DevkitCategoryRecordMeta,
  type DevkitDepsEdge,
  type DevkitDepsPackage,
  type DevkitDepsPayload,
};

interface DevkitIssue {
  check?: string;
  severity?: 'error' | 'warning' | 'info';
  message?: string;
  file?: string;
  line?: number;
  fix?: string;
}

interface DevkitCheckPayload {
  ok?: boolean;
  packages?: Record<string, { ok?: boolean; issues?: DevkitIssue[] }>;
  results?: Array<{ package?: string; ok?: boolean; issues?: DevkitIssue[] }>;
  checksByCategory?: Record<string, number>;
}

export interface DevkitEvaluationResult {
  health: ProviderHealthSummary;
  standards: QualityStandardEntry[];
  depsGraph?: DevkitDepsPayload;
}

function stripMacPrivatePrefix(posixPath: string): string {
  if (posixPath.startsWith('/private/var/')) {
    return posixPath.slice('/private'.length);
  }
  if (posixPath.startsWith('/private/tmp/')) {
    return posixPath.slice('/private'.length);
  }
  return posixPath;
}

export function normalizeDevkitIssueFile(rawFile: string, cwd: string): string {
  const filePosix = rawFile.replace(/\\/g, '/').trim();
  if (!filePosix) {
    return '';
  }
  if (!filePosix.startsWith('/') && !/^[A-Za-z]:\//.test(filePosix)) {
    return toPosixPath(filePosix);
  }

  const cwdPosix = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (cwdPosix && filePosix.startsWith(`${cwdPosix}/`)) {
    return toPosixPath(filePosix.slice(cwdPosix.length + 1));
  }

  const canonFile = stripMacPrivatePrefix(filePosix);
  const canonCwd = stripMacPrivatePrefix(cwdPosix);
  if (canonCwd && canonFile.startsWith(`${canonCwd}/`)) {
    return toPosixPath(canonFile.slice(canonCwd.length + 1));
  }

  if (canonCwd.startsWith('/') && canonFile.startsWith('/')) {
    const rel = pathPosix.relative(canonCwd, canonFile);
    if (rel && !rel.startsWith('..') && !pathPosix.isAbsolute(rel)) {
      return toPosixPath(rel);
    }
  }

  return toPosixPath(filePosix);
}

export function isCommandNotFound(stderr: string, code: number, err?: unknown): boolean {
  if (code === 127 || code < 0) {
    return true;
  }
  const msg = `${stderr} ${err instanceof Error ? err.message : ''}`;
  return /ENOENT|not found|not recognized|did not receive a PID/i.test(msg);
}

export async function resolveDevkitCommand(env: QualityExecutionEnv): Promise<string> {
  const configured = env.runtimeSettings.devkitPath;
  if (configured === './tools/kb-devkit/kb-devkit' || configured === 'kb-devkit') {
    return configured;
  }
  try {
    if (await env.fs.exists('tools/kb-devkit/kb-devkit')) {
      return './tools/kb-devkit/kb-devkit';
    }
  } catch {
    // Fallback to PATH binary
  }
  return 'kb-devkit';
}

export function unwrapDevkitJson<T>(
  stdout: string,
): { ok: boolean; errorCode?: string; errorMessage?: string; data?: T } | null {
  const trimmed = stdout.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.ok === true && parsed.data && typeof parsed.data === 'object') {
      return { ok: true, data: parsed.data as T };
    }
    if (parsed.ok === false && parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      const rawData =
        parsed.data && typeof parsed.data === 'object'
          ? parsed.data
          : errObj.data && typeof errObj.data === 'object'
            ? errObj.data
            : undefined;
      return {
        ok: false,
        errorCode: typeof errObj.code === 'string' ? errObj.code : undefined,
        errorMessage: typeof errObj.message === 'string' ? errObj.message : undefined,
        ...(rawData ? { data: rawData as T } : {}),
      };
    }
    return { ok: true, data: parsed as unknown as T };
  } catch {
    return null;
  }
}

function domainForDevkitCheck(checkName: string): StandardDomain {
  if (checkName === 'deps' || checkName === 'circular' || checkName === 'structure' || checkName.includes('boundary')) {
    return 'architecture';
  }
  if (checkName.includes('unused') || checkName.includes('dead')) {
    return 'hygiene';
  }
  return 'conventions';
}

function titleForDevkitCheck(checkName: string): string {
  const titles: Record<string, string> = {
    deps: 'Workspace package dependency rules',
    circular: 'Zero circular package dependencies',
    structure: 'Package directory and entrypoint structure',
    package_json: 'Package manifest conventions (package.json)',
    tsconfig: 'TypeScript compiler configuration alignment',
    tsup: 'Build bundler configuration alignment',
    'studio-standards': 'Studio UI Kit & module federation standards',
    'no-unapproved-ignores': 'No unapproved lint or compiler suppressions',
    launchrail: 'Governed child-process spawning (launchrail)',
    exports: 'Package export map consistency',
    naming: 'Package and module naming conventions',
  };
  return titles[checkName] ?? `Devkit rule: ${checkName}`;
}

interface CachedDevkitRaw {
  checkedAt: string;
  scannedSha?: string;
  status: 'ready' | 'unavailable' | 'error';
  available: boolean;
  reason?: string;
  checkPayload?: DevkitCheckPayload;
  depsPayload?: DevkitDepsPayload;
}

export async function computeDevkitCacheStamp(
  env: QualityExecutionEnv,
  headSha?: string,
): Promise<string> {
  const statusRes = await env.shell
    .exec('git', ['status', '--porcelain=v1', '-z', '-uall'], {
      cwd: env.cwd,
      timeout: 5_000,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
    })
    .catch(() => null);

  const hasher = createHash('sha1');
  hasher.update(env.cwd);
  hasher.update('\0');
  hasher.update(headSha ?? 'no-head');
  hasher.update('\0');

  if (statusRes?.ok && statusRes.stdout) {
    hasher.update(statusRes.stdout);
    const tokens = statusRes.stdout.split('\0');
    const dirtyPaths: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) {
        continue;
      }
      const x = entry[0];
      const relPath = entry.slice(3);
      if (relPath) {
        dirtyPaths.push(relPath);
      }
      if (x === 'R' || x === 'C') {
        i += 1;
      }
    }
    if (dirtyPaths.length > 0 && dirtyPaths.length <= 64) {
      const digests = await Promise.all(
        dirtyPaths.sort().map(async (relPath) => {
          try {
            const st = await env.fs.stat(relPath);
            if (st.isFile() && st.size <= 256 * 1024) {
              const buf = await env.fs.readFileBuffer(relPath);
              const digest = createHash('sha1').update(buf).digest('hex').slice(0, 12);
              return `${relPath}:${st.size}:${digest}`;
            }
            return `${relPath}:${st.size}:${Math.round(st.mtime * 1000)}`;
          } catch {
            return `${relPath}:absent`;
          }
        }),
      );
      hasher.update('\0');
      hasher.update(digests.join('|'));
    }
  }

  return hasher.digest('hex').slice(0, 16);
}

export async function fetchDevkitDepsGraph(
  env: QualityExecutionEnv,
  forceRefresh = false,
): Promise<DevkitDepsPayload | undefined> {
  const hasDevkitYaml = await env.fs.exists('devkit.yaml').catch(() => false);
  if (!hasDevkitYaml) {
    return undefined;
  }

  const headRes = await env.shell
    .exec('git', ['rev-parse', 'HEAD'], { cwd: env.cwd, timeout: 5_000 })
    .catch(() => null);
  const headSha = headRes?.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;
  const stamp = await computeDevkitCacheStamp(env, headSha);
  const depsKey = `${CACHE_KEYS.DEVKIT_DEPS}:${stamp}`;
  const checkKey = `${CACHE_KEYS.DEVKIT_CHECK}:${stamp}`;

  if (!forceRefresh && env.cache) {
    const cachedDeps = await env.cache.get<DevkitDepsPayload>(depsKey).catch(() => null);
    if (cachedDeps && Array.isArray(cachedDeps.packages)) {
      return cachedDeps;
    }
    const cachedFull = await env.cache.get<CachedDevkitRaw>(checkKey).catch(() => null);
    if (cachedFull?.depsPayload && Array.isArray(cachedFull.depsPayload.packages)) {
      return cachedFull.depsPayload;
    }
  }

  return withSingleflight(env.cache, `devkit-deps:${stamp}`, depsKey, async () => {
    const bin = await resolveDevkitCommand(env);
    try {
      const depsRes = await env.shell.exec(bin, ['deps', '--json'], {
        cwd: env.cwd,
        timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      });
      if (isCommandNotFound(depsRes.stderr, depsRes.code)) {
        return undefined;
      }
      const parsed = unwrapDevkitJson<DevkitDepsPayload>(depsRes.stdout);
      if (parsed?.data && Array.isArray(parsed.data.packages)) {
        await env.cache?.set(depsKey, parsed.data, CACHE_TTLS.DEVKIT_MS).catch(() => undefined);
        return parsed.data;
      }
    } catch {
      // Graceful fallback when kb-devkit is absent or pre-Wave-1
    }
    return undefined;
  });
}

async function fetchDevkitRaw(
  env: QualityExecutionEnv,
  headSha: string | undefined,
  forceRefresh: boolean,
): Promise<CachedDevkitRaw> {
  const hasDevkitYaml = await env.fs.exists('devkit.yaml').catch(() => false);
  if (!hasDevkitYaml) {
    return {
      checkedAt: new Date().toISOString(),
      scannedSha: headSha,
      status: 'unavailable',
      available: false,
      reason: 'No devkit.yaml found in workspace root.',
    };
  }

  const stamp = await computeDevkitCacheStamp(env, headSha);
  const checkKey = `${CACHE_KEYS.DEVKIT_CHECK}:${stamp}`;
  const depsKey = `${CACHE_KEYS.DEVKIT_DEPS}:${stamp}`;

  if (forceRefresh) {
    await env.cache?.delete(checkKey).catch(() => undefined);
    await env.cache?.delete(depsKey).catch(() => undefined);
  } else if (env.cache) {
    const cached = await env.cache.get<CachedDevkitRaw>(checkKey).catch(() => null);
    if (cached && (!headSha || !cached.scannedSha || cached.scannedSha === headSha)) {
      return cached;
    }
  }

  return withSingleflight(env.cache, `devkit:${stamp}`, checkKey, async () => {
    const bin = await resolveDevkitCommand(env);
    const checkedAt = new Date().toISOString();

    const depsPromise = env.shell
      .exec(bin, ['deps', '--json'], {
        cwd: env.cwd,
        timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      })
      .catch(() => null);

    let checkRes: ExecResult;
    try {
      checkRes = await env.shell.exec(bin, ['check', '--fast', '--json'], {
        cwd: env.cwd,
        timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      });
    } catch (err) {
      if (isCommandNotFound('', -1, err)) {
        return {
          checkedAt,
          scannedSha: headSha,
          status: 'unavailable',
          available: false,
          reason: 'kb-devkit binary is not installed in PATH.',
        };
      }
      return {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (isCommandNotFound(checkRes.stderr, checkRes.code)) {
      return {
        checkedAt,
        scannedSha: headSha,
        status: 'unavailable',
        available: false,
        reason: 'kb-devkit binary is not installed in PATH.',
      };
    }

    if (!checkRes.ok && /unknown flag:\s*--fast/i.test(`${checkRes.stderr}\n${checkRes.stdout}`)) {
      checkRes = await env.shell
        .exec(bin, ['check', '--only', 'package_json,tsconfig,tsup,structure,deps,circular', '--json'], {
          cwd: env.cwd,
          timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
          maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
        })
        .catch(() => checkRes);
    }

    const parsedCheck = unwrapDevkitJson<DevkitCheckPayload>(checkRes.stdout);
    if (!parsedCheck) {
      return {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: checkRes.stderr.trim() || `kb-devkit check exited with code ${checkRes.code} without JSON output.`,
      };
    }

    if (!parsedCheck.ok && parsedCheck.errorCode !== 'KB_DEVKIT_STANDARDS_VIOLATIONS') {
      return {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: parsedCheck.errorMessage ?? `kb-devkit check failed (${parsedCheck.errorCode ?? 'ERROR'}).`,
      };
    }

    if (!parsedCheck.data) {
      return {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: parsedCheck.errorMessage ?? 'kb-devkit check returned empty payload.',
      };
    }

    let depsPayload: DevkitDepsPayload | undefined;
    try {
      const depsRes = await depsPromise;
      if (depsRes) {
        const parsedDeps = unwrapDevkitJson<DevkitDepsPayload>(depsRes.stdout);
        if (parsedDeps?.data) {
          depsPayload = parsedDeps.data;
          await env.cache?.set(depsKey, depsPayload, CACHE_TTLS.DEVKIT_MS).catch(() => undefined);
        }
      }
    } catch {
      // Non-fatal; built-in package/zone graph will be used
    }

    const raw: CachedDevkitRaw = {
      checkedAt,
      scannedSha: headSha,
      status: 'ready',
      available: true,
      checkPayload: parsedCheck.data,
      ...(depsPayload ? { depsPayload } : {}),
    };

    await env.cache?.set(checkKey, raw, CACHE_TTLS.DEVKIT_MS).catch(() => undefined);
    return raw;
  });
}

export async function evaluateDevkitProvider(
  env: QualityExecutionEnv,
  policy: QualityPolicy,
  headSha?: string,
  forceRefresh = false,
): Promise<DevkitEvaluationResult> {
  const raw = await fetchDevkitRaw(env, headSha, forceRefresh);

  if (raw.status !== 'ready' || !raw.checkPayload) {
    return {
      health: {
        id: 'devkit',
        displayName: 'kb-devkit',
        available: raw.available,
        status: raw.status,
        ...(raw.reason ? { reason: raw.reason } : {}),
        activeCheckCount: 0,
        lastCheckedAt: raw.checkedAt,
        ...(raw.scannedSha ? { scannedSha: raw.scannedSha } : {}),
      },
      standards:
        raw.status === 'error'
          ? [
              {
                id: 'devkit:check',
                domain: 'conventions',
                title: 'kb-devkit workspace standards',
                rationale: 'Structural, dependency, and manifest rules verified by kb-devkit.',
                provider: 'devkit',
                enforcement: 'unavailable',
                status: 'error',
                currentCount: 0,
                ceilingCount: null,
                initialCount: null,
                newBreachCount: 0,
                canFreeze: false,
                canTighten: false,
                canLockStrict: false,
                lastCheckedAt: raw.checkedAt,
                ...(raw.scannedSha ? { scannedSha: raw.scannedSha } : {}),
                ...(raw.reason ? { errorMessage: raw.reason } : {}),
                violations: [],
                agentBrief: `kb-devkit check failed to execute: ${raw.reason ?? 'unknown error'}`,
              },
            ]
          : [],
    };
  }

  const findingsByCheck = new Map<string, RawStandardFinding[]>();
  const knownChecks = new Set<string>(['package_json', 'tsconfig', 'structure', 'deps', 'circular']);

  const packageEntries: Array<[string, { ok?: boolean; issues?: DevkitIssue[] }]> = raw.checkPayload.packages
    ? Object.entries(raw.checkPayload.packages)
    : (raw.checkPayload.results ?? []).map((r) => [r.package ?? 'workspace', { ok: r.ok, issues: r.issues }]);

  for (const [pkgName, pkgResult] of packageEntries.sort(([a], [b]) => a.localeCompare(b))) {
    for (const issue of pkgResult.issues ?? []) {
      const checkName = issue.check?.trim() || 'general';
      knownChecks.add(checkName);
      if (issue.severity === 'warning' || issue.severity === 'info') {
        continue;
      }
      const list = findingsByCheck.get(checkName) ?? [];
      const relFile = issue.file ? normalizeDevkitIssueFile(issue.file, env.cwd) : pkgName;
      const scopeKey = relFile || pkgName;
      list.push({
        key: `devkit:${checkName}:${pkgName}:${relFile}:${list.length}`,
        scopeKey,
        kind: issue.file ? 'file' : 'package',
        path: relFile || pkgName,
        ...(issue.line !== undefined ? { line: issue.line } : {}),
        ...(pkgName !== 'workspace' ? { workspace: pkgName } : {}),
        message: issue.message ?? `${checkName} violation in ${pkgName}`,
        ...(issue.fix ? { hint: issue.fix } : {}),
      });
      findingsByCheck.set(checkName, list);
    }
  }

  const standards: QualityStandardEntry[] = [...knownChecks].sort().map((checkName) => {
    const standardId = `devkit:${checkName}`;
    return evaluateScopedStandard({
      id: standardId,
      domain: domainForDevkitCheck(checkName),
      title: titleForDevkitCheck(checkName),
      rationale: `Enforced by kb-devkit fast check "${checkName}".`,
      provider: 'devkit',
      findings: findingsByCheck.get(checkName) ?? [],
      ratchet: policy.ratchets[standardId],
      lastCheckedAt: raw.checkedAt,
      scannedSha: raw.scannedSha,
    });
  });

  return {
    health: {
      id: 'devkit',
      displayName: 'kb-devkit',
      available: true,
      status: 'ready',
      activeCheckCount: standards.length,
      lastCheckedAt: raw.checkedAt,
      ...(raw.scannedSha ? { scannedSha: raw.scannedSha } : {}),
    },
    standards,
    depsGraph: raw.depsPayload,
  };
}

export async function runTargetedDevkitPackageCheck(
  env: QualityExecutionEnv,
  packageNames: string[],
): Promise<{ ok: boolean; findings: Array<{ pkg: string; check: string; file?: string; line?: number; message: string; fix?: string }> }> {
  if (packageNames.length === 0) {
    return { ok: true, findings: [] };
  }
  const hasDevkitYaml = await env.fs.exists('devkit.yaml').catch(() => false);
  if (!hasDevkitYaml) {
    return { ok: true, findings: [] };
  }

  const bin = await resolveDevkitCommand(env);
  const findings: Array<{ pkg: string; check: string; file?: string; line?: number; message: string; fix?: string }> = [];

  for (const pkg of packageNames.slice(0, 12)) {
    let res = await env.shell
      .exec(bin, ['check', '--package', pkg, '--package-only', '--fast', '--json'], {
        cwd: env.cwd,
        timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
      })
      .catch(() => null);

    if (!res || isCommandNotFound(res.stderr, res.code)) {
      return { ok: true, findings: [] };
    }

    if (!res.ok && /unknown flag:\s*--(?:fast|package-only)/i.test(`${res.stderr}\n${res.stdout}`)) {
      res = await env.shell
        .exec(bin, ['check', '--package', pkg, '--only', 'package_json,tsconfig,tsup,structure,deps', '--json'], {
          cwd: env.cwd,
          timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
        })
        .catch(() => null);
    }

    if (!res) {
      continue;
    }

    const parsed = unwrapDevkitJson<DevkitCheckPayload>(res.stdout);
    if (!parsed?.data) {
      continue;
    }
    const pkgResult = parsed.data.packages?.[pkg];
    for (const issue of pkgResult?.issues ?? []) {
      if (issue.severity === 'error' || !issue.severity) {
        findings.push({
          pkg,
          check: issue.check ?? 'devkit',
          ...(issue.file ? { file: normalizeDevkitIssueFile(issue.file, env.cwd) } : {}),
          ...(issue.line !== undefined ? { line: issue.line } : {}),
          message: issue.message ?? `kb-devkit check violation in ${pkg}`,
          ...(issue.fix ? { fix: issue.fix } : {}),
        });
      }
    }
  }

  return { ok: findings.length === 0, findings };
}
