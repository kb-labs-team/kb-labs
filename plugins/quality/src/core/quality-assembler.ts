import type {
  ArchitectureResponse,
  ProviderHealthSummary,
  QualityPolicy,
  QualityStandardEntry,
  QualityWindow,
  ScanContextMeta,
} from '../contracts/index.js';
import { buildArchitectureFromDevkitGraph, evaluateDevkitProvider } from './devkit-provider.js';
import { collectGitTelemetry, type GitTelemetryResult } from './git-telemetry.js';
import { evaluateKnipProvider } from './knip-provider.js';
import {
  checkIsPolicyDirty,
  detectWorkspaceWritable,
  evaluateExternalRatchetBridges,
  evaluateScopedStandard,
  loadQualityPolicy,
  type RawStandardFinding,
} from './policy-store.js';
import { evaluateBuiltinArchitecture } from './polyglot-imports.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { scanWorkspaceFiles, type ScannedWorkspaceFile, type WorkspaceScanResult } from './scanner.js';

export interface AssembledQualityState {
  meta: ScanContextMeta;
  policy: QualityPolicy;
  policyFileExists: boolean;
  scan: WorkspaceScanResult;
  telemetry: GitTelemetryResult;
  architecture: ArchitectureResponse;
  providers: ProviderHealthSummary[];
  standards: QualityStandardEntry[];
  findingsByStandardId: Map<string, RawStandardFinding[]>;
}

function buildBuiltinStandards(
  files: ScannedWorkspaceFile[],
  policy: QualityPolicy,
  archEval: ReturnType<typeof evaluateBuiltinArchitecture>,
  scannedSha?: string,
  checkedAt?: string,
): {
  standards: QualityStandardEntry[];
  findingsByStandardId: Map<string, RawStandardFinding[]>;
  providers: ProviderHealthSummary[];
} {
  const findingsByStandardId = new Map<string, RawStandardFinding[]>();
  const prodBudgetFindings: RawStandardFinding[] = [];
  const testBudgetFindings: RawStandardFinding[] = [];

  for (const file of files) {
    if (file.role === 'prod' && file.codeLines >= policy.budgets.prodFileLines.error) {
      prodBudgetFindings.push({
        key: `budgets:prod-file-error:${file.path}`,
        scopeKey: file.path,
        kind: 'file',
        path: file.path,
        message: `${file.path} has ${file.codeLines} code lines (error ceiling ${policy.budgets.prodFileLines.error}).`,
        hint: `Decompose ${file.path} into cohesive modules under ${policy.budgets.prodFileLines.warn} code lines.`,
      });
    } else if (file.role === 'test' && file.codeLines >= policy.budgets.testFileLines.error) {
      testBudgetFindings.push({
        key: `budgets:test-file-error:${file.path}`,
        scopeKey: file.path,
        kind: 'file',
        path: file.path,
        message: `${file.path} has ${file.codeLines} code lines (test error ceiling ${policy.budgets.testFileLines.error}).`,
        hint: `Split large test suite ${file.path} by scenario or module boundary.`,
      });
    }
  }

  findingsByStandardId.set('budgets:prod-file-error', prodBudgetFindings);
  findingsByStandardId.set('budgets:test-file-error', testBudgetFindings);

  const standards: QualityStandardEntry[] = [
    evaluateScopedStandard({
      id: 'budgets:prod-file-error',
      domain: 'modularity',
      title: `Production files under ${policy.budgets.prodFileLines.error} code lines`,
      rationale: `Keeps production modules focused, navigable, and safe for human and agent edits (warn at ${policy.budgets.prodFileLines.warn}).`,
      provider: 'builtin',
      findings: prodBudgetFindings,
      ratchet: policy.ratchets['budgets:prod-file-error'],
      lastCheckedAt: checkedAt,
      scannedSha,
    }),
    evaluateScopedStandard({
      id: 'budgets:test-file-error',
      domain: 'modularity',
      title: `Test suites under ${policy.budgets.testFileLines.error} code lines`,
      rationale: `Prevents monolithic test files that slow diagnosis and parallel execution (warn at ${policy.budgets.testFileLines.warn}).`,
      provider: 'builtin',
      findings: testBudgetFindings,
      ratchet: policy.ratchets['budgets:test-file-error'],
      lastCheckedAt: checkedAt,
      scannedSha,
    }),
  ];

  if (policy.zones.length > 0) {
    const zoneFindings: RawStandardFinding[] = [];
    const siblingFindings: RawStandardFinding[] = [];
    const runtimeFindings: RawStandardFinding[] = [];

    for (const breach of archEval.breaches) {
      const finding: RawStandardFinding = {
        key: breach.id,
        scopeKey: breach.file,
        kind: 'file',
        path: breach.file,
        ...(breach.line !== undefined ? { line: breach.line } : {}),
        message: breach.message,
        hint: breach.hint,
      };
      if (breach.kind === 'zone-boundary') {
        zoneFindings.push(finding);
      } else if (breach.kind === 'sibling-isolation') {
        siblingFindings.push(finding);
      } else if (breach.kind === 'runtime-boundary') {
        runtimeFindings.push(finding);
      }
    }

    findingsByStandardId.set('arch:zone-boundaries', zoneFindings);
    standards.push(
      evaluateScopedStandard({
        id: 'arch:zone-boundaries',
        domain: 'architecture',
        title: 'Architectural zone dependency direction',
        rationale: 'Modules only import from allowed lower-layer architectural zones.',
        provider: 'builtin',
        findings: zoneFindings,
        ratchet: policy.ratchets['arch:zone-boundaries'],
        lastCheckedAt: checkedAt,
        scannedSha,
      }),
    );

    if (policy.zones.some((z) => z.isolateSiblings)) {
      findingsByStandardId.set('arch:sibling-isolation', siblingFindings);
      standards.push(
        evaluateScopedStandard({
          id: 'arch:sibling-isolation',
          domain: 'architecture',
          title: 'Sibling isolation within peer zones',
          rationale: 'Peer packages/plugins inside isolated zones do not import each other directly.',
          provider: 'builtin',
          findings: siblingFindings,
          ratchet: policy.ratchets['arch:sibling-isolation'],
          lastCheckedAt: checkedAt,
          scannedSha,
        }),
      );
    }

    if (policy.zones.some((z) => z.forbidNodeBuiltins)) {
      findingsByStandardId.set('arch:runtime-boundaries', runtimeFindings);
      standards.push(
        evaluateScopedStandard({
          id: 'arch:runtime-boundaries',
          domain: 'architecture',
          title: 'Browser/UI runtime boundary (no node:* imports)',
          rationale: 'UI and browser zones stay free of Node.js built-in module imports.',
          provider: 'builtin',
          findings: runtimeFindings,
          ratchet: policy.ratchets['arch:runtime-boundaries'],
          lastCheckedAt: checkedAt,
          scannedSha,
        }),
      );
    }
  }

  const cycleFindings: RawStandardFinding[] = archEval.cycles.map((cyc, idx) => {
    const cycleKey = cyc.packages.join(' -> ');
    return {
      key: `arch:cycle:${idx}:${cycleKey}`,
      scopeKey: cyc.packages[0] ?? cycleKey,
      kind: 'package',
      path: cyc.packages[0] ?? cycleKey,
      message: `Circular package dependency: ${cycleKey}`,
      hint: 'Break the cycle by extracting shared types or inverting one edge.',
    };
  });
  if (archEval.cycles.length > 0 || policy.zones.length > 0) {
    findingsByStandardId.set('arch:circular-dependencies', cycleFindings);
    standards.push(
      evaluateScopedStandard({
        id: 'arch:circular-dependencies',
        domain: 'architecture',
        title: 'Zero circular package dependencies',
        rationale: 'Acyclic package graphs guarantee deterministic build order and clean boundaries.',
        provider: 'builtin',
        findings: cycleFindings,
        ratchet: policy.ratchets['arch:circular-dependencies'],
        lastCheckedAt: checkedAt,
        scannedSha,
      }),
    );
  }

  const enabledDiffGuards = policy.diffGuards.filter((g) => g.enabled);
  for (const guard of enabledDiffGuards) {
    standards.push({
      id: `diff-guard:${guard.id}`,
      domain: 'conventions',
      title: guard.title,
      rationale: guard.rationale ?? `Checked on newly added lines matching ${guard.glob}.`,
      provider: 'diff-guard',
      enforcement: 'diff-only',
      status: 'diff-only',
      currentCount: 0,
      ceilingCount: null,
      initialCount: null,
      newBreachCount: 0,
      canFreeze: false,
      canTighten: false,
      canLockStrict: false,
      lastCheckedAt: checkedAt,
      ...(scannedSha ? { scannedSha } : {}),
      violations: [],
      agentBrief: `${guard.title} (${guard.glob}): ${guard.hint}`,
    });
  }

  const providers: ProviderHealthSummary[] = [
    {
      id: 'builtin',
      displayName: 'Built-in Polyglot Engine',
      available: true,
      status: 'ready',
      activeCheckCount: standards.filter((s) => s.provider === 'builtin').length,
      lastCheckedAt: checkedAt,
      ...(scannedSha ? { scannedSha } : {}),
    },
    {
      id: 'diff-guard',
      displayName: 'Diff Guards',
      available: enabledDiffGuards.length > 0,
      status: enabledDiffGuards.length > 0 ? 'ready' : 'unavailable',
      ...(enabledDiffGuards.length === 0 ? { reason: 'No enabled diff guards in .kb/quality.json.' } : {}),
      activeCheckCount: enabledDiffGuards.length,
      lastCheckedAt: checkedAt,
      ...(scannedSha ? { scannedSha } : {}),
    },
  ];

  return { standards, findingsByStandardId, providers };
}

export async function assembleQualityState(
  env: QualityExecutionEnv,
  window: QualityWindow,
  options?: { runColdKnip?: boolean; forceRefreshProviders?: boolean },
): Promise<AssembledQualityState> {
  const { policy, exists: policyFileExists } = await loadQualityPolicy(env);
  const scan = await scanWorkspaceFiles(env, policy);

  const [telemetry, isPolicyDirty, isWorkspaceWritable] = await Promise.all([
    collectGitTelemetry(env, scan.isGitRepo, scan.files, policy, window),
    checkIsPolicyDirty(env, scan.isGitRepo),
    detectWorkspaceWritable(env),
  ]);

  const scannedAt = new Date().toISOString();
  const meta: ScanContextMeta = {
    scannedAt,
    isGitRepo: scan.isGitRepo,
    isShallowRepo: telemetry.isShallowRepo,
    ...(telemetry.headSha ? { headSha: telemetry.headSha } : {}),
    ...(telemetry.branch ? { branch: telemetry.branch } : {}),
    window,
    availableCommitsInWindow: telemetry.availableCommitsInWindow,
    isPolicyDirty,
    isWorkspaceWritable,
    skippedProtectedFiles: scan.skippedProtectedFiles,
    ...(scan.truncatedFileScan ? { truncatedFileScan: true } : {}),
  };

  const builtinArchEval = evaluateBuiltinArchitecture(
    scan.files.map((f) => ({
      path: f.path,
      language: f.language,
      role: f.role,
      zoneId: f.zoneId,
      zoneLabel: f.zoneLabel,
      packageName: f.packageName,
      prodLines: f.role === 'prod' ? f.codeLines : 0,
      testLines: f.role === 'test' ? f.codeLines : 0,
      imports: f.imports,
    })),
    policy,
    scan.packages,
  );

  const [devkitResult, knipResult, externalStandards] = await Promise.all([
    evaluateDevkitProvider(env, policy, telemetry.headSha, Boolean(options?.forceRefreshProviders)),
    evaluateKnipProvider(env, policy, telemetry.headSha, {
      runIfCold: Boolean(options?.runColdKnip),
      forceRefresh: Boolean(options?.forceRefreshProviders),
    }),
    evaluateExternalRatchetBridges(env, policy.externalRatchets),
  ]);

  const builtin = buildBuiltinStandards(scan.files, policy, builtinArchEval, telemetry.headSha, scannedAt);

  const findingsByStandardId = new Map<string, RawStandardFinding[]>(builtin.findingsByStandardId);
  for (const std of [...devkitResult.standards, ...knipResult.standards]) {
    if (std.status === 'met' || std.status === 'under-ceiling' || std.status === 'breached') {
      findingsByStandardId.set(
        std.id,
        std.violations.map((v) => ({
          key: v.key,
          scopeKey: v.path,
          kind: v.kind,
          path: v.path,
          line: v.line,
          symbol: v.symbol,
          dependency: v.dependency,
          workspace: v.workspace,
          message: v.message,
          hint: v.hint,
        })),
      );
    }
  }

  let architecture: ArchitectureResponse;
  if (policy.zones.length > 0) {
    architecture = {
      meta,
      source: 'policy-zones',
      configured: true,
      zones: builtinArchEval.zones,
      breaches: builtinArchEval.breaches,
      cycles: builtinArchEval.cycles,
    };
  } else if (devkitResult.depsGraph) {
    const devkitDepsViolations =
      devkitResult.standards.find((s) => s.id === 'devkit:deps')?.violations ?? [];
    const devkitArch = buildArchitectureFromDevkitGraph(
      devkitResult.depsGraph,
      scan.files,
      policy,
      devkitDepsViolations,
    );
    architecture = devkitArch
      ? { meta, source: 'devkit', configured: true, ...devkitArch }
      : {
          meta,
          source: 'inferred-dirs',
          configured: false,
          zones: builtinArchEval.zones,
          breaches: builtinArchEval.breaches,
          cycles: builtinArchEval.cycles,
        };
  } else {
    architecture = {
      meta,
      source: 'inferred-dirs',
      configured: false,
      zones: builtinArchEval.zones,
      breaches: builtinArchEval.breaches,
      cycles: builtinArchEval.cycles,
    };
  }

  const hasDevkitCircular = devkitResult.standards.some((s) => s.id === 'devkit:circular');
  const filteredBuiltinStandards = hasDevkitCircular
    ? builtin.standards.filter((s) => s.id !== 'arch:circular-dependencies')
    : builtin.standards;

  const providers: ProviderHealthSummary[] = [
    ...builtin.providers,
    devkitResult.health,
    knipResult.health,
    ...(policy.externalRatchets.length > 0
      ? [
          {
            id: 'external-ratchet' as const,
            displayName: 'External Baselines',
            available: externalStandards.some((s) => s.status !== 'unavailable'),
            status: externalStandards.some((s) => s.status === 'error')
              ? ('error' as const)
              : externalStandards.some((s) => s.status !== 'unavailable')
                ? ('ready' as const)
                : ('unavailable' as const),
            activeCheckCount: externalStandards.filter((s) => s.status !== 'unavailable').length,
            lastCheckedAt: scannedAt,
            ...(telemetry.headSha ? { scannedSha: telemetry.headSha } : {}),
          },
        ]
      : []),
  ];

  const standards: QualityStandardEntry[] = [
    ...filteredBuiltinStandards,
    ...devkitResult.standards,
    ...externalStandards,
    ...knipResult.standards,
  ];

  return {
    meta,
    policy,
    policyFileExists,
    scan,
    telemetry,
    architecture,
    providers,
    standards,
    findingsByStandardId,
  };
}
