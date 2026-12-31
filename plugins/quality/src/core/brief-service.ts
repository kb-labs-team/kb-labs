import { posix as pathPosix } from 'node:path';
import { parseJsonc } from '@kb-labs/sdk';
import { minimatch } from 'minimatch';
import {
  QUALITY_CONFIG_SECTION,
  QUALITY_SCAN_LIMITS,
  type BriefShowResponse,
  type BriefTargetInfo,
  type QualityPolicy,
} from '../contracts/index.js';
import { createInvalidInputError, toPosixPath } from '../utils/index.js';
import {
  fetchDevkitDepsGraph,
  type DevkitDepsPackage,
  type DevkitDepsPayload,
} from './devkit-provider.js';
import {
  buildHotspotEntries,
  collectGitTelemetry,
  parseGitNumstatLog,
  type FileChurnStats,
} from './git-telemetry.js';
import { loadQualityPolicy } from './policy-store.js';
import { matchZoneForPath } from './polyglot-imports.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import {
  classifyFileRole,
  detectLanguage,
  scanBufferMetrics,
  scanWorkspaceFiles,
} from './scanner.js';

interface TargetSnapshot {
  exists: boolean;
  codeLines: number;
  maxIndent: number;
  packageName?: string;
}

function findDevkitPackageForTarget(
  depsGraph: DevkitDepsPayload | undefined,
  relPath: string,
  packageName: string | undefined,
): DevkitDepsPackage | undefined {
  if (!depsGraph?.packages || depsGraph.packages.length === 0) {
    return undefined;
  }
  if (packageName) {
    const exact = depsGraph.packages.find((p) => p.name === packageName);
    if (exact) {
      return exact;
    }
  }
  let best: DevkitDepsPackage | undefined;
  let bestLen = -1;
  for (const pkg of depsGraph.packages) {
    const pkgRel = pkg.relPath ? toPosixPath(pkg.relPath) : '';
    if (!pkgRel) {
      continue;
    }
    if (relPath === pkgRel || relPath.startsWith(`${pkgRel}/`)) {
      if (pkgRel.length > bestLen) {
        best = pkg;
        bestLen = pkgRel.length;
      }
    }
  }
  return best;
}

async function resolveOwningPackageFast(
  env: QualityExecutionEnv,
  relPath: string,
  memo: Map<string, string | null>,
): Promise<string | undefined> {
  let dir = pathPosix.dirname(relPath);
  if (dir === '.') {
    dir = '';
  }

  for (let depth = 0; depth < 16; depth += 1) {
    if (memo.has(dir)) {
      const cached = memo.get(dir);
      if (cached) {
        return cached;
      }
    } else {
      const pkgJsonPath = dir ? `${dir}/package.json` : 'package.json';
      try {
        if (await env.fs.exists(pkgJsonPath)) {
          const raw = await env.fs.readFile(pkgJsonPath);
          const parsed = parseJsonc(raw) as Record<string, unknown> | null;
          const name = typeof parsed?.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null;
          memo.set(dir, name);
          if (name) {
            return name;
          }
        } else {
          memo.set(dir, null);
        }
      } catch {
        memo.set(dir, null);
      }
    }

    if (dir === '') {
      break;
    }
    const parent = pathPosix.dirname(dir);
    dir = parent === '.' ? '' : parent;
  }

  return undefined;
}

async function collectTargetedChurn30d(
  env: QualityExecutionEnv,
  requestedPaths: string[],
): Promise<Map<string, FileChurnStats>> {
  const churnByFile = new Map<string, FileChurnStats>();
  if (requestedPaths.length === 0) {
    return churnByFile;
  }

  try {
    const res = await env.shell.exec(
      'git',
      [
        'log',
        '--no-merges',
        '--since=30.days',
        '--numstat',
        '-M',
        '--format=commit:%H|%ct|%s',
        '--',
        ...requestedPaths,
      ],
      {
        cwd: env.cwd,
        timeout: 5_000,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      },
    );
    if (!res.ok || !res.stdout.trim()) {
      return churnByFile;
    }
    const commits = parseGitNumstatLog(res.stdout);
    for (const commit of commits) {
      for (const delta of commit.files) {
        const key = delta.newPath;
        const prev = churnByFile.get(key) ?? {
          commits: 0,
          fixCommits: 0,
          linesAdded: 0,
          linesDeleted: 0,
          netDelta: 0,
        };
        prev.commits += 1;
        if (commit.isFix) {
          prev.fixCommits += 1;
        }
        prev.linesAdded += delta.added;
        prev.linesDeleted += delta.deleted;
        prev.netDelta += delta.added - delta.deleted;
        churnByFile.set(key, prev);
      }
    }
  } catch {
    // Non-git workspace or unborn HEAD falls back to 0 churn
  }

  return churnByFile;
}

function buildBriefTarget(
  relPath: string,
  snap: TargetSnapshot,
  churn30d: FileChurnStats,
  policy: QualityPolicy,
  depsGraph: DevkitDepsPayload | undefined,
): BriefTargetInfo {
  const language = detectLanguage(relPath);
  const role = classifyFileRole(relPath, language, policy.classification);
  const zoneMatch = matchZoneForPath(relPath, policy.zones);
  const zoneRule = zoneMatch.rule;

  const devkitPkg = findDevkitPackageForTarget(depsGraph, relPath, snap.packageName);
  const packageName = snap.packageName ?? devkitPkg?.name;

  const useDevkitBoundaries = !zoneRule && Boolean(devkitPkg);
  const zoneId = useDevkitBoundaries && devkitPkg?.category ? devkitPkg.category : zoneMatch.id;
  const zoneLabel = useDevkitBoundaries && devkitPkg?.category ? devkitPkg.category : zoneMatch.label;

  const allowedImports = zoneRule?.allowOnly
    ? [...zoneRule.allowOnly]
    : useDevkitBoundaries
      ? [
          ...(devkitPkg?.boundaryRules?.allowedDeps ?? []),
          ...(devkitPkg?.boundaryRules?.allowedImports ?? []),
        ]
      : [];

  const forbiddenImports = zoneRule?.forbid
    ? [...zoneRule.forbid]
    : useDevkitBoundaries
      ? [
          ...(devkitPkg?.boundaryRules?.forbiddenDeps ?? []),
          ...(devkitPkg?.boundaryRules?.forbiddenImports ?? []),
        ]
      : [];

  const isolateSiblings = zoneRule
    ? Boolean(zoneRule.isolateSiblings)
    : Boolean(devkitPkg?.boundaryRules?.isolatePeers);

  const forbidNodeBuiltins = zoneRule
    ? Boolean(zoneRule.forbidNodeBuiltins)
    : Boolean(
        devkitPkg?.boundaryRules?.forbiddenImports?.some(
          (imp) => imp === 'node:*' || imp.startsWith('node:'),
        ),
      );

  const budget = role === 'test' ? policy.budgets.testFileLines : policy.budgets.prodFileLines;
  const codeLines = snap.codeLines;
  const maxIndent = snap.maxIndent;
  const remainingToWarn = budget.warn - codeLines;
  const remainingToError = budget.error - codeLines;

  const stdId = role === 'test' ? 'budgets:test-file-error' : 'budgets:prod-file-error';
  const ratchet = policy.ratchets[stdId];
  const underCeiling = Boolean(
    ratchet && (ratchet.granularity === 'scoped' ? (ratchet.entries[relPath] ?? 0) > 0 : ratchet.ceilingTotal > 0),
  );
  const isHotspot =
    codeLines >= budget.warn || maxIndent >= policy.budgets.maxNestingWarn || churn30d.commits >= 5;

  let directive: string;
  if (!snap.exists) {
    directive = `New ${role} file in zone "${zoneLabel}": keep below ${budget.warn} code lines (hard limit ${budget.error}) and max nesting <= ${policy.budgets.maxNestingWarn}.`;
  } else if (codeLines >= budget.error) {
    directive = underCeiling
      ? `OVERSIZED UNDER DEBT CEILING (${codeLines}/${budget.error} lines): do not grow by more than +${policy.agentGuardrails.maxOversizedGrowthLines} lines; extract new responsibilities into a sibling helper module.`
      : `OVER ERROR BUDGET (${codeLines}/${budget.error} lines): decompose into smaller modules below ${budget.warn} lines before adding new features.`;
  } else if (codeLines >= budget.warn) {
    directive = `APPROACHING BUDGET (${codeLines}/${budget.error} lines, ${remainingToError} lines headroom to hard limit): prefer extracting new helpers over expanding this file.`;
  } else {
    directive = `Within budget (${codeLines}/${budget.warn} warn, ${remainingToError} lines headroom to error limit).`;
  }

  const activeConventions = policy.diffGuards
    .filter((g) => g.enabled && minimatch(relPath, g.glob, { dot: true }))
    .map((g) => ({ id: g.id, title: g.title, hint: g.hint }));

  return {
    path: relPath,
    exists: snap.exists,
    role,
    language,
    zoneId,
    zoneLabel,
    ...(packageName ? { packageName } : {}),
    codeLines,
    budgetWarn: budget.warn,
    budgetError: budget.error,
    remainingToWarn,
    remainingToError,
    maxIndent,
    commits30d: churn30d.commits,
    netDelta30d: churn30d.netDelta,
    isHotspot,
    underCeiling,
    directive,
    allowedImports: [...new Set(allowedImports)],
    forbiddenImports: [...new Set(forbiddenImports)],
    isolateSiblings,
    forbidNodeBuiltins,
    activeConventions,
  };
}

export async function getQualityBrief(
  env: QualityExecutionEnv,
  options?: { paths?: string[]; packageName?: string },
): Promise<BriefShowResponse> {
  const { policy } = await loadQualityPolicy(env);

  // Fast targeted path: read only requested files + targeted 30d git numstat + cached devkit graph
  if (options?.paths && options.paths.length > 0) {
    const requestedPaths = options.paths.map((p) => toPosixPath(p)).filter(Boolean);
    const pkgMemo = new Map<string, string | null>();

    const [snapshots, churn30dByFile, depsGraph] = await Promise.all([
      Promise.all(
        requestedPaths.map(async (relPath): Promise<TargetSnapshot> => {
          const packageName = await resolveOwningPackageFast(env, relPath, pkgMemo);
          try {
            const stat = await env.fs.stat(relPath);
            if (!stat.isFile() || stat.size > QUALITY_SCAN_LIMITS.MAX_FILE_BYTES) {
              return { exists: false, codeLines: 0, maxIndent: 0, ...(packageName ? { packageName } : {}) };
            }
            const buf = await env.fs.readFileBuffer(relPath);
            const metrics = scanBufferMetrics(buf, detectLanguage(relPath));
            if (metrics.isBinary) {
              return { exists: true, codeLines: 0, maxIndent: 0, ...(packageName ? { packageName } : {}) };
            }
            return {
              exists: true,
              codeLines: metrics.codeLines,
              maxIndent: metrics.maxIndent,
              ...(packageName ? { packageName } : {}),
            };
          } catch {
            return { exists: false, codeLines: 0, maxIndent: 0, ...(packageName ? { packageName } : {}) };
          }
        }),
      ),
      collectTargetedChurn30d(env, requestedPaths),
      policy.zones.length === 0 ? fetchDevkitDepsGraph(env) : Promise.resolve(undefined),
    ]);

    const targets = requestedPaths.map((relPath, idx) => {
      const snap = snapshots[idx] ?? { exists: false, codeLines: 0, maxIndent: 0 };
      const churn = churn30dByFile.get(relPath) ?? {
        commits: 0,
        fixCommits: 0,
        linesAdded: 0,
        linesDeleted: 0,
        netDelta: 0,
      };
      return buildBriefTarget(relPath, snap, churn, policy, depsGraph);
    });

    return {
      generatedAt: new Date().toISOString(),
      configSection: QUALITY_CONFIG_SECTION,
      targets,
    };
  }

  // Package or default top-5 hotspots path
  const [scan, depsGraph] = await Promise.all([
    scanWorkspaceFiles(env, policy),
    policy.zones.length === 0 ? fetchDevkitDepsGraph(env) : Promise.resolve(undefined),
  ]);
  const telemetry = await collectGitTelemetry(env, scan.isGitRepo, scan.files, policy, '30d');

  const scannedByPath = new Map(scan.files.map((f) => [f.path, f]));
  let requestedPaths: string[] = [];

  if (options?.packageName && options.packageName.trim()) {
    const pkgTarget = options.packageName.trim();
    requestedPaths = scan.files
      .filter((f) => f.packageName === pkgTarget && (f.role === 'prod' || f.role === 'test'))
      .map((f) => f.path)
      .slice(0, 25);
    if (requestedPaths.length === 0) {
      throw createInvalidInputError(
        `No source files found for package "${pkgTarget}".`,
        'Verify the workspace package name or pass explicit file paths via `--paths`.',
      );
    }
  } else {
    const hotspots = buildHotspotEntries(scan.files, policy, telemetry);
    requestedPaths = hotspots.slice(0, 5).map((h) => h.path);
  }

  const nonRootPackages = scan.packages.filter((p) => p.dir !== '');
  const rootPackage = scan.packages.find((p) => p.dir === '');
  const findOwningPkg = (relPath: string): string | undefined => {
    for (const pkg of nonRootPackages) {
      if (relPath === pkg.dir || relPath.startsWith(`${pkg.dir}/`)) {
        return pkg.name;
      }
    }
    return rootPackage?.name;
  };

  const targets: BriefTargetInfo[] = requestedPaths.map((relPath) => {
    const existing = scannedByPath.get(relPath);
    const snap: TargetSnapshot = {
      exists: Boolean(existing),
      codeLines: existing?.codeLines ?? 0,
      maxIndent: existing?.maxIndent ?? 0,
      packageName: existing?.packageName ?? findOwningPkg(relPath),
    };
    const churn = telemetry.churn30dByFile.get(relPath) ?? {
      commits: 0,
      fixCommits: 0,
      linesAdded: 0,
      linesDeleted: 0,
      netDelta: 0,
    };
    return buildBriefTarget(relPath, snap, churn, policy, depsGraph);
  });

  return {
    generatedAt: new Date().toISOString(),
    configSection: QUALITY_CONFIG_SECTION,
    targets,
  };
}
