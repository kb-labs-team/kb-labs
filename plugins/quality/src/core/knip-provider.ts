import { createHash } from 'node:crypto';
import { parseJsonc, type ExecResult } from '@kb-labs/sdk';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_SCAN_LIMITS,
  type ProviderHealthSummary,
  type QualityPolicy,
  type QualityStandardEntry,
} from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import { evaluateScopedStandard, type RawStandardFinding } from './policy-store.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { withSingleflight } from './singleflight.js';

const KNIP_CONFIG_CANDIDATES = [
  'knip.config.ts',
  'knip.config.js',
  'knip.config.mjs',
  'knip.config.cjs',
  'knip.json',
  'knip.jsonc',
  '.knip.json',
  '.knip.jsonc',
];

const KNIP_STANDARD_SPECS = [
  {
    id: 'knip:unused-files',
    title: 'Zero unused source files',
    rationale: 'Unreachable source files add maintenance noise and confuse coding agents.',
  },
  {
    id: 'knip:unused-exports',
    title: 'Zero unused public exports',
    rationale: 'Dead exported symbols bloat module surfaces and hide true public contracts.',
  },
  {
    id: 'knip:unused-dependencies',
    title: 'Zero unused declared dependencies',
    rationale: 'Unused dependencies inflate install size and vulnerability exposure.',
  },
  {
    id: 'knip:unlisted-dependencies',
    title: 'Zero unlisted phantom dependencies',
    rationale: 'Importing transitive packages without declaring them breaks strict package isolation.',
  },
] as const;

interface KnipIssueRecord {
  file?: string;
  exports?: Array<{ name?: string; symbol?: string; line?: number } | string>;
  types?: Array<{ name?: string; symbol?: string; line?: number } | string>;
  dependencies?: Array<{ name?: string; line?: number } | string>;
  devDependencies?: Array<{ name?: string; line?: number } | string>;
  unlisted?: Array<{ name?: string; line?: number } | string>;
}

interface RawKnipJson {
  files?: string[];
  issues?: KnipIssueRecord[];
  exports?: Array<{ file?: string; exports?: Array<{ symbol?: string; name?: string; line?: number }> }>;
  dependencies?: Array<{ name?: string; packages?: string[] }>;
  devDependencies?: Array<{ name?: string; packages?: string[] }>;
  unlisted?: Array<{ name?: string; packages?: string[] }>;
}

interface CachedKnipSnapshot {
  checkedAt: string;
  scannedSha?: string;
  status: 'ready' | 'unavailable' | 'error';
  available: boolean;
  reason?: string;
  unusedFiles: RawStandardFinding[];
  unusedExports: RawStandardFinding[];
  unusedDependencies: RawStandardFinding[];
  unlistedDependencies: RawStandardFinding[];
}

export interface KnipEvaluationResult {
  health: ProviderHealthSummary;
  standards: QualityStandardEntry[];
}

async function hasKnipConfiguration(env: QualityExecutionEnv): Promise<boolean> {
  for (const candidate of KNIP_CONFIG_CANDIDATES) {
    try {
      if (await env.fs.exists(candidate)) {
        return true;
      }
    } catch {
      // Ignore permission or stat errors
    }
  }
  try {
    if (await env.fs.exists('package.json')) {
      const pkgText = await env.fs.readFile('package.json', 'utf-8');
      const pkg = parseJsonc(pkgText) as Record<string, unknown>;
      if (pkg && typeof pkg === 'object' && 'knip' in pkg) {
        return true;
      }
    }
  } catch {
    // Ignore
  }
  return false;
}

async function resolveKnipBinary(env: QualityExecutionEnv): Promise<string> {
  try {
    if (await env.fs.exists('node_modules/.bin/knip')) {
      return './node_modules/.bin/knip';
    }
  } catch {
    // Fall back to PATH knip
  }
  return 'knip';
}

function parseKnipFindings(raw: RawKnipJson): Pick<
  CachedKnipSnapshot,
  'unusedFiles' | 'unusedExports' | 'unusedDependencies' | 'unlistedDependencies'
> {
  const unusedFiles: RawStandardFinding[] = [];
  const unusedExports: RawStandardFinding[] = [];
  const unusedDependencies: RawStandardFinding[] = [];
  const unlistedDependencies: RawStandardFinding[] = [];

  for (const f of raw.files ?? []) {
    const rel = toPosixPath(f);
    if (!rel) {
      continue;
    }
    unusedFiles.push({
      key: `knip:unused-files:${rel}`,
      scopeKey: rel,
      kind: 'file',
      path: rel,
      message: `Unused file "${rel}" is not reachable from any declared entry point.`,
      hint: 'Remove the dead file or export/wire it from a module entry point.',
    });
  }

  // Knip v5 `issues[]` shape
  for (const issue of raw.issues ?? []) {
    const relFile = toPosixPath(issue.file ?? 'package.json') || 'package.json';
    const exportEntries = [...(issue.exports ?? []), ...(issue.types ?? [])];
    for (const exp of exportEntries) {
      const sym = typeof exp === 'string' ? exp : (exp.name ?? exp.symbol ?? 'unknown');
      const line = typeof exp === 'object' && exp !== null ? exp.line : undefined;
      unusedExports.push({
        key: `knip:unused-exports:${relFile}:${sym}`,
        scopeKey: relFile,
        kind: 'export',
        path: relFile,
        ...(line !== undefined ? { line } : {}),
        symbol: sym,
        message: `Unused export "${sym}" in ${relFile}.`,
        hint: `Delete unused export "${sym}" or keep it internal without exporting.`,
      });
    }

    const depEntries = [...(issue.dependencies ?? []), ...(issue.devDependencies ?? [])];
    for (const dep of depEntries) {
      const depName = typeof dep === 'string' ? dep : (dep.name ?? 'unknown');
      unusedDependencies.push({
        key: `knip:unused-dependencies:${relFile}:${depName}`,
        scopeKey: relFile,
        kind: 'dependency',
        path: relFile,
        dependency: depName,
        message: `Unused dependency "${depName}" declared in ${relFile}.`,
        hint: `Remove "${depName}" from ${relFile}.`,
      });
    }

    for (const unl of issue.unlisted ?? []) {
      const depName = typeof unl === 'string' ? unl : (unl.name ?? 'unknown');
      unlistedDependencies.push({
        key: `knip:unlisted-dependencies:${relFile}:${depName}`,
        scopeKey: relFile,
        kind: 'dependency',
        path: relFile,
        dependency: depName,
        message: `Unlisted dependency "${depName}" imported in ${relFile}.`,
        hint: `Declare "${depName}" in the owning package.json dependencies.`,
      });
    }
  }

  // Legacy flat Knip shape fallback
  for (const entry of raw.exports ?? []) {
    const relFile = toPosixPath(entry.file ?? 'unknown') || 'unknown';
    for (const exp of entry.exports ?? []) {
      const sym = exp.symbol ?? exp.name ?? 'unknown';
      unusedExports.push({
        key: `knip:unused-exports:${relFile}:${sym}`,
        scopeKey: relFile,
        kind: 'export',
        path: relFile,
        ...(exp.line !== undefined ? { line: exp.line } : {}),
        symbol: sym,
        message: `Unused export "${sym}" in ${relFile}.`,
        hint: `Delete unused export "${sym}" or keep it internal without exporting.`,
      });
    }
  }

  for (const dep of [...(raw.dependencies ?? []), ...(raw.devDependencies ?? [])]) {
    const depName = dep.name ?? 'unknown';
    for (const ws of dep.packages ?? ['package.json']) {
      const relWs = toPosixPath(ws) || 'package.json';
      unusedDependencies.push({
        key: `knip:unused-dependencies:${relWs}:${depName}`,
        scopeKey: relWs,
        kind: 'dependency',
        path: relWs,
        dependency: depName,
        workspace: relWs,
        message: `Unused dependency "${depName}" in ${relWs}.`,
        hint: `Remove "${depName}" from ${relWs}.`,
      });
    }
  }

  for (const dep of raw.unlisted ?? []) {
    const depName = dep.name ?? 'unknown';
    for (const ws of dep.packages ?? ['package.json']) {
      const relWs = toPosixPath(ws) || 'package.json';
      unlistedDependencies.push({
        key: `knip:unlisted-dependencies:${relWs}:${depName}`,
        scopeKey: relWs,
        kind: 'dependency',
        path: relWs,
        dependency: depName,
        workspace: relWs,
        message: `Unlisted dependency "${depName}" in ${relWs}.`,
        hint: `Declare "${depName}" in ${relWs}.`,
      });
    }
  }

  return {
    unusedFiles,
    unusedExports,
    unusedDependencies,
    unlistedDependencies,
  };
}

function buildStatusStandards(
  status: 'not-scanned' | 'unavailable' | 'error',
  reason?: string,
  checkedAt?: string,
  scannedSha?: string,
): QualityStandardEntry[] {
  return KNIP_STANDARD_SPECS.map((spec) => ({
    id: spec.id,
    domain: 'hygiene',
    title: spec.title,
    rationale: spec.rationale,
    provider: 'knip',
    enforcement: 'unavailable',
    status,
    currentCount: 0,
    ceilingCount: null,
    initialCount: null,
    newBreachCount: 0,
    canFreeze: false,
    canTighten: false,
    canLockStrict: false,
    ...(checkedAt ? { lastCheckedAt: checkedAt } : {}),
    ...(scannedSha ? { scannedSha } : {}),
    ...(status === 'error' && reason ? { errorMessage: reason } : {}),
    violations: [],
    agentBrief:
      status === 'not-scanned'
        ? 'Knip scan has not run yet. Trigger provider refresh or run `kb quality debt list --kind dead-code`.'
        : `Knip is ${status}: ${reason ?? 'not configured in this workspace'}.`,
  }));
}

function knipCacheKey(cwd: string): string {
  return `${CACHE_KEYS.KNIP}:${createHash('sha1').update(cwd).digest('hex').slice(0, 12)}`;
}

function isKnipBinaryMissing(code: number, stderr: string, stdout = ''): boolean {
  if (code === 127 || code < 0) {
    return true;
  }
  return /ENOENT|command not found|not found|not recognized|did not receive a PID/i.test(
    `${stderr} ${stdout}`,
  );
}

async function runColdKnipScan(
  env: QualityExecutionEnv,
  headSha?: string,
): Promise<CachedKnipSnapshot> {
  const cacheKey = knipCacheKey(env.cwd);
  return withSingleflight(env.cache, 'knip', cacheKey, async () => {
    const checkedAt = new Date().toISOString();
    const bin = await resolveKnipBinary(env);

    let res: ExecResult;
    try {
      res = await env.shell.exec(bin, ['--reporter', 'json'], {
        cwd: env.cwd,
        timeout: QUALITY_SCAN_LIMITS.KNIP_TIMEOUT_MS,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isMissing = /ENOENT|not found|not recognized|did not receive a PID/i.test(msg);
      const snap: CachedKnipSnapshot = {
        checkedAt,
        scannedSha: headSha,
        status: isMissing ? 'unavailable' : 'error',
        available: !isMissing,
        reason: isMissing ? 'knip binary is not installed.' : msg,
        unusedFiles: [],
        unusedExports: [],
        unusedDependencies: [],
        unlistedDependencies: [],
      };
      await env.cache?.set(cacheKey, snap, CACHE_TTLS.FAST_MS).catch(() => undefined);
      return snap;
    }

    if (isKnipBinaryMissing(res.code, res.stderr, res.stdout)) {
      const snap: CachedKnipSnapshot = {
        checkedAt,
        scannedSha: headSha,
        status: 'unavailable',
        available: false,
        reason: 'knip binary is not installed.',
        unusedFiles: [],
        unusedExports: [],
        unusedDependencies: [],
        unlistedDependencies: [],
      };
      await env.cache?.set(cacheKey, snap, CACHE_TTLS.FAST_MS).catch(() => undefined);
      return snap;
    }

    const trimmed = res.stdout.trim();
    if (!trimmed) {
      if (res.code === 0) {
        const emptySnap: CachedKnipSnapshot = {
          checkedAt,
          scannedSha: headSha,
          status: 'ready',
          available: true,
          unusedFiles: [],
          unusedExports: [],
          unusedDependencies: [],
          unlistedDependencies: [],
        };
        await env.cache?.set(cacheKey, emptySnap, CACHE_TTLS.KNIP_MS).catch(() => undefined);
        return emptySnap;
      }
      const errSnap: CachedKnipSnapshot = {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: res.stderr.trim() || `knip exited with code ${res.code} and empty JSON output.`,
        unusedFiles: [],
        unusedExports: [],
        unusedDependencies: [],
        unlistedDependencies: [],
      };
      await env.cache?.set(cacheKey, errSnap, CACHE_TTLS.FAST_MS).catch(() => undefined);
      return errSnap;
    }

    try {
      const parsed = JSON.parse(trimmed) as RawKnipJson;
      const findings = parseKnipFindings(parsed);
      const readySnap: CachedKnipSnapshot = {
        checkedAt,
        scannedSha: headSha,
        status: 'ready',
        available: true,
        ...findings,
      };
      await env.cache?.set(cacheKey, readySnap, CACHE_TTLS.KNIP_MS).catch(() => undefined);
      return readySnap;
    } catch (err) {
      const errSnap: CachedKnipSnapshot = {
        checkedAt,
        scannedSha: headSha,
        status: 'error',
        available: true,
        reason: `Failed to parse knip JSON output: ${err instanceof Error ? err.message : String(err)}`,
        unusedFiles: [],
        unusedExports: [],
        unusedDependencies: [],
        unlistedDependencies: [],
      };
      await env.cache?.set(cacheKey, errSnap, CACHE_TTLS.FAST_MS).catch(() => undefined);
      return errSnap;
    }
  });
}

export async function evaluateKnipProvider(
  env: QualityExecutionEnv,
  policy: QualityPolicy,
  headSha?: string,
  options?: { runIfCold?: boolean; forceRefresh?: boolean },
): Promise<KnipEvaluationResult> {
  if (env.runtimeSettings.knipMode === 'disabled') {
    return {
      health: {
        id: 'knip',
        displayName: 'Knip',
        available: false,
        status: 'unavailable',
        reason: 'Disabled via runtime settings (knipMode=disabled).',
        activeCheckCount: 0,
      },
      standards: [],
    };
  }

  const configured = await hasKnipConfiguration(env);
  if (!configured) {
    return {
      health: {
        id: 'knip',
        displayName: 'Knip',
        available: false,
        status: 'unavailable',
        reason: 'No knip configuration found in workspace.',
        activeCheckCount: 0,
      },
      standards: [],
    };
  }

  const cacheKey = knipCacheKey(env.cwd);
  let snapshot: CachedKnipSnapshot | null = null;
  if (!options?.forceRefresh && env.cache) {
    snapshot = await env.cache.get<CachedKnipSnapshot>(cacheKey).catch(() => null);
  }

  if (!snapshot) {
    if (!options?.runIfCold && !options?.forceRefresh) {
      return {
        health: {
          id: 'knip',
          displayName: 'Knip',
          available: true,
          status: 'not-scanned',
          reason: 'On-demand check: refresh providers or run `kb quality debt list --kind dead-code`.',
          activeCheckCount: KNIP_STANDARD_SPECS.length,
        },
        standards: buildStatusStandards('not-scanned'),
      };
    }
    snapshot = await runColdKnipScan(env, headSha);
  }

  if (snapshot.status !== 'ready') {
    return {
      health: {
        id: 'knip',
        displayName: 'Knip',
        available: snapshot.available,
        status: snapshot.status,
        ...(snapshot.reason ? { reason: snapshot.reason } : {}),
        activeCheckCount: snapshot.available ? KNIP_STANDARD_SPECS.length : 0,
        lastCheckedAt: snapshot.checkedAt,
        ...(snapshot.scannedSha ? { scannedSha: snapshot.scannedSha } : {}),
      },
      standards: snapshot.available
        ? buildStatusStandards(snapshot.status, snapshot.reason, snapshot.checkedAt, snapshot.scannedSha)
        : [],
    };
  }

  const findingsMap: Record<(typeof KNIP_STANDARD_SPECS)[number]['id'], RawStandardFinding[]> = {
    'knip:unused-files': snapshot.unusedFiles,
    'knip:unused-exports': snapshot.unusedExports,
    'knip:unused-dependencies': snapshot.unusedDependencies,
    'knip:unlisted-dependencies': snapshot.unlistedDependencies,
  };

  const standards = KNIP_STANDARD_SPECS.map((spec) =>
    evaluateScopedStandard({
      id: spec.id,
      domain: 'hygiene',
      title: spec.title,
      rationale: spec.rationale,
      provider: 'knip',
      findings: findingsMap[spec.id],
      ratchet: policy.ratchets[spec.id],
      lastCheckedAt: snapshot!.checkedAt,
      scannedSha: snapshot!.scannedSha,
    }),
  );

  return {
    health: {
      id: 'knip',
      displayName: 'Knip',
      available: true,
      status: 'ready',
      activeCheckCount: standards.length,
      lastCheckedAt: snapshot.checkedAt,
      ...(snapshot.scannedSha ? { scannedSha: snapshot.scannedSha } : {}),
    },
    standards,
  };
}
