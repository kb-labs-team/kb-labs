import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { ICache } from '@kb-labs/sdk';
import {
  QA_CACHE_PREFIX,
  type QABriefResponse,
  type QACase,
  type QACaseClaim,
  type QACaseDetailResponse,
  type QACaseListItem,
  type QACasesListResponse,
  type QACaseStepEvidenceRow,
  type QADiscoveredSurface,
  type QAIndexCompleteness,
  type QAModuleSummary,
  type QAOverviewCounts,
  type QAOverviewResponse,
  type QAPendingProposalPreview,
  type QAPluginConfig,
  type QAReadinessVerdict,
  type QASurfaceKind,
  type QAUnmappedListResponse,
  type QAVerificationStatus,
} from '../../contracts/index.js';
import { parseQACatalog, type QACatalogDiagnostic } from '../cases/catalog.js';
import { resolveClaimTrust, scanQACaseClaims } from '../cases/claims.js';
import { resolveEffectiveQAConfig, sha256Hex } from '../config/resolve-config.js';
import { classifyCaseCategory, resolveModuleForArea, resolveModuleForPath } from '../modules/module-map.js';
import { discoverProductSurfaces } from '../surfaces/discover-surfaces.js';

export interface QAIndexSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  sourceRevision: string | null;
  policyDigest: string;
  catalogDigest: string;
  completeness: QAIndexCompleteness;
  config: QAPluginConfig;
  diagnostics: QACatalogDiagnostic[];
  cases: QACase[];
  claims: QACaseClaim[];
  caseItems: QACaseListItem[];
  stepRowsByCaseId: Record<string, QACaseStepEvidenceRow[]>;
  modules: QAModuleSummary[];
  surfaces: QADiscoveredSurface[];
  unmappedSurfaces: QADiscoveredSurface[];
  counts: Omit<QAOverviewCounts, 'pendingProposals'>;
}

const inProcessInflight = new Map<string, Promise<QAIndexSnapshot>>();
const inProcessCache = new Map<string, { expiresAt: number; snapshot: QAIndexSnapshot }>();

function resolveCatalogDir(cwd: string, casesPath: string): string {
  return isAbsolute(casesPath) ? casesPath : resolve(cwd, casesPath);
}

function readGitHeadShortSha(cwd: string): string | null {
  try {
    return (
      execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function computeDirtyGenerationKey(cwd: string, catalogDir: string, policyDigest: string): string {
  if (!existsSync(catalogDir)) {
    return `${policyDigest}:missing`;
  }
  try {
    const entries = readdirSync(catalogDir, { withFileTypes: true }).filter(
      (d) => d.isFile() && d.name.endsWith('.md'),
    );
    let maxMtime = 0;
    let totalSize = 0;
    for (const entry of entries) {
      const st = statSync(join(catalogDir, entry.name));
      if (st.mtimeMs > maxMtime) {
        maxMtime = st.mtimeMs;
      }
      totalSize += st.size;
    }
    return `${policyDigest}:${entries.length}:${Math.floor(maxMtime)}:${totalSize}`;
  } catch {
    return `${policyDigest}:unreadable`;
  }
}

function evaluateStepAndCaseVerification(options: {
  cases: QACase[];
  claims: QACaseClaim[];
  config: QAPluginConfig;
  stepStatusesByProfile?: Map<string, Map<string, 'PASS' | 'FAIL'>>;
  unmappedCountByModuleLabel: Map<string, number>;
}): {
  caseItems: QACaseListItem[];
  stepRowsByCaseId: Record<string, QACaseStepEvidenceRow[]>;
  modules: QAModuleSummary[];
  counts: Omit<QAOverviewCounts, 'pendingProposals'>;
} {
  const { cases, claims, config, stepStatusesByProfile, unmappedCountByModuleLabel } = options;
  const requiredProfiles = Object.entries(config.profiles).filter(([, p]) => p.required);
  const localProfileIds = requiredProfiles.filter(([, p]) => p.mode === 'local').map(([id]) => id);
  const securedProfileIds = requiredProfiles.filter(([, p]) => p.mode === 'secured').map(([id]) => id);

  const claimsByStep = new Map<string, QACaseClaim[]>();
  for (const claim of claims) {
    const list = claimsByStep.get(claim.stepId) ?? [];
    list.push(claim);
    claimsByStep.set(claim.stepId, list);
  }

  const caseItems: QACaseListItem[] = [];
  const stepRowsByCaseId: Record<string, QACaseStepEvidenceRow[]> = {};
  const moduleMap = new Map<string, QAModuleSummary>();

  let inReleaseCases = 0;
  let verifiedReleaseCases = 0;
  let releaseBlockerCases = 0;
  let verifiedAllCases = 0;
  let unverifiedAllCases = 0;
  let outsideReleaseCases = 0;
  let releaseDebtCases = 0;
  let backlogCases = 0;
  let internalCases = 0;
  let unclassifiedCases = 0;
  let archivedCases = 0;
  let totalSteps = 0;
  let releaseObligations = 0;
  let verifiedObligations = 0;

  for (const testCase of cases) {
    const mod = resolveModuleForArea(testCase.area);
    const category = classifyCaseCategory(testCase);
    const localApplicable = testCase.modes.includes('local') && localProfileIds.length > 0;
    const securedApplicable = testCase.modes.includes('secured') && securedProfileIds.length > 0;
    const applicableProfiles = requiredProfiles
      .filter(([, p]) => testCase.modes.includes(p.mode))
      .map(([id]) => id);

    let localRequired = 0;
    let localVerified = 0;
    let securedRequired = 0;
    let securedVerified = 0;

    const stepRows: QACaseStepEvidenceRow[] = [];

    for (const step of testCase.steps) {
      totalSteps += 1;
      const stepClaims = claimsByStep.get(step.id) ?? [];
      const mappedClaims = stepClaims.map((claim) => ({
        kind: claim.kind,
        source: claim.source,
        line: claim.line,
        ...(claim.testName ? { testName: claim.testName } : {}),
        trust: resolveClaimTrust(claim),
      }));

      const trustedNonUnit = mappedClaims.filter(
        (c) => c.trust === 'trusted' && (c.kind === 'journey' || c.kind === 'e2e'),
      );
      const trustedAny = mappedClaims.filter((c) => c.trust === 'trusted');

      const profileResults: Record<string, 'verified' | 'failed' | 'skipped' | 'no-run' | 'not-required'> = {};
      for (const [profileId, profileCfg] of Object.entries(config.profiles)) {
        if (!profileCfg.required || !testCase.modes.includes(profileCfg.mode)) {
          profileResults[profileId] = 'not-required';
          continue;
        }
        const runStatus = stepStatusesByProfile?.get(profileId)?.get(step.id);
        const canSatisfy = testCase.release ? trustedNonUnit.length > 0 : trustedAny.length > 0;
        if (runStatus === 'FAIL') {
          profileResults[profileId] = 'failed';
        } else if (runStatus === 'PASS' && canSatisfy) {
          profileResults[profileId] = 'verified';
        } else {
          profileResults[profileId] = 'no-run';
        }

        if (profileCfg.mode === 'local') {
          localRequired += 1;
          if (profileResults[profileId] === 'verified') {
            localVerified += 1;
          }
        } else {
          securedRequired += 1;
          if (profileResults[profileId] === 'verified') {
            securedVerified += 1;
          }
        }

        if (testCase.release) {
          releaseObligations += 1;
          if (profileResults[profileId] === 'verified' && testCase.status === 'active') {
            verifiedObligations += 1;
          }
        }
      }

      let stepVerification: QAVerificationStatus;
      let stepReason: string | undefined;
      if (category === 'archived') {
        stepVerification = 'archived';
      } else if (Object.values(profileResults).includes('failed')) {
        stepVerification = 'failed';
        stepReason = 'Failed in recorded verification run.';
      } else if (mappedClaims.length === 0) {
        stepVerification = 'uncovered';
        stepReason = 'No test claims this step.';
      } else if (trustedAny.length === 0) {
        stepVerification = 'no-run';
        stepReason = 'Only quarantined test claims exist; independent run evidence is missing.';
      } else if (testCase.release && trustedNonUnit.length === 0) {
        stepVerification = 'unit-only';
        stepReason = 'Release step has only unit-test claims; E2E or Journey coverage is required.';
      } else if (
        applicableProfiles.length > 0 &&
        applicableProfiles.every((pid) => profileResults[pid] === 'verified')
      ) {
        stepVerification = 'verified';
      } else {
        stepVerification = 'no-run';
        stepReason = 'Test claim exists, but verified run evidence across required profiles is missing.';
      }

      stepRows.push({
        id: step.id,
        line: step.line,
        action: step.action,
        expected: step.expected,
        executionModels: step.executionModels ?? [],
        claims: mappedClaims,
        profileResults,
        verification: stepVerification,
        ...(stepReason ? { reason: stepReason } : {}),
      });
    }

    stepRowsByCaseId[testCase.id] = stepRows;

    let caseVerification: QAVerificationStatus;
    let blockerReason: string | undefined;
    if (category === 'archived') {
      caseVerification = 'archived';
    } else if (stepRows.length === 0) {
      caseVerification = 'uncovered';
      blockerReason = 'Case defines zero steps.';
    } else if (stepRows.some((s) => s.verification === 'failed')) {
      caseVerification = 'failed';
      blockerReason = 'One or more steps failed in verification runs.';
    } else if (stepRows.some((s) => s.verification === 'skipped')) {
      caseVerification = 'skipped';
      blockerReason = 'Required verification spec was skipped.';
    } else if (stepRows.some((s) => s.verification === 'uncovered')) {
      caseVerification = 'uncovered';
      blockerReason = 'One or more steps have no claiming test.';
    } else if (stepRows.some((s) => s.verification === 'unit-only')) {
      caseVerification = 'unit-only';
      blockerReason = 'Release steps rely on unit tests without E2E/Journey verification.';
    } else if (stepRows.every((s) => s.verification === 'verified') && testCase.status === 'active') {
      caseVerification = 'verified';
    } else {
      caseVerification = 'no-run';
      blockerReason =
        testCase.status !== 'active'
          ? `Case status is ${testCase.status}; activate after installed Journey verification.`
          : 'Run evidence is missing on one or more required profiles.';
    }

    if (category === 'in-release') {
      inReleaseCases += 1;
      if (caseVerification === 'verified') {
        verifiedReleaseCases += 1;
      } else {
        releaseBlockerCases += 1;
      }
    } else if (category === 'archived') {
      archivedCases += 1;
    } else {
      outsideReleaseCases += 1;
      if (category === 'release-debt') {
        releaseDebtCases += 1;
      } else if (category === 'backlog') {
        backlogCases += 1;
      } else if (category === 'internal') {
        internalCases += 1;
      } else {
        unclassifiedCases += 1;
      }
    }

    if (category !== 'archived') {
      if (caseVerification === 'verified') {
        verifiedAllCases += 1;
      } else {
        unverifiedAllCases += 1;
      }
    }

    const existingMod = moduleMap.get(mod.id) ?? {
      id: mod.id,
      label: mod.label,
      totalCases: 0,
      inReleaseCases: 0,
      verifiedReleaseCases: 0,
      blockerCases: 0,
      outsideReleaseCases: 0,
      archivedCases: 0,
      localRequiredSteps: 0,
      localVerifiedSteps: 0,
      securedRequiredSteps: 0,
      securedVerifiedSteps: 0,
      unmappedSurfaces: unmappedCountByModuleLabel.get(mod.label) ?? 0,
    };

    existingMod.totalCases += 1;
    if (category === 'in-release') {
      existingMod.inReleaseCases += 1;
      if (caseVerification === 'verified') {
        existingMod.verifiedReleaseCases += 1;
      } else {
        existingMod.blockerCases += 1;
      }
      existingMod.localRequiredSteps += localRequired;
      existingMod.localVerifiedSteps += localVerified;
      existingMod.securedRequiredSteps += securedRequired;
      existingMod.securedVerifiedSteps += securedVerified;
    } else if (category === 'archived') {
      existingMod.archivedCases += 1;
    } else {
      existingMod.outsideReleaseCases += 1;
    }
    moduleMap.set(mod.id, existingMod);

    caseItems.push({
      id: testCase.id,
      title: testCase.title,
      module: mod.label,
      area: testCase.area,
      priority: testCase.priority,
      status: testCase.status,
      release: testCase.release,
      ...(testCase.scope ? { scope: testCase.scope } : {}),
      category,
      modes: testCase.modes,
      surfaces: testCase.surfaces,
      covers: testCase.covers ?? [],
      file: testCase.file,
      stepCount: testCase.steps.length,
      localSummary: { required: localRequired, verified: localVerified, applicable: localApplicable },
      securedSummary: { required: securedRequired, verified: securedVerified, applicable: securedApplicable },
      verification: caseVerification,
      ...(blockerReason ? { blockerReason } : {}),
    });
  }

  // Ensure modules with unmapped surfaces appear even if they currently have 0 cases
  for (const [label, unmappedCount] of unmappedCountByModuleLabel.entries()) {
    const existing = [...moduleMap.values()].find((m) => m.label === label);
    if (!existing && unmappedCount > 0) {
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      moduleMap.set(id, {
        id,
        label,
        totalCases: 0,
        inReleaseCases: 0,
        verifiedReleaseCases: 0,
        blockerCases: 0,
        outsideReleaseCases: 0,
        archivedCases: 0,
        localRequiredSteps: 0,
        localVerifiedSteps: 0,
        securedRequiredSteps: 0,
        securedVerifiedSteps: 0,
        unmappedSurfaces: unmappedCount,
      });
    }
  }

  const modules = [...moduleMap.values()].sort(
    (a, b) =>
      b.blockerCases - a.blockerCases ||
      b.unmappedSurfaces - a.unmappedSurfaces ||
      b.inReleaseCases - a.inReleaseCases ||
      a.label.localeCompare(b.label),
  );

  const quarantinedClaims = claims.filter((c) => resolveClaimTrust(c) === 'untrusted').length;
  const totalUnmapped = [...unmappedCountByModuleLabel.values()].reduce((s, n) => s + n, 0);

  return {
    caseItems,
    stepRowsByCaseId,
    modules,
    counts: {
      totalCases: cases.length,
      inReleaseCases,
      verifiedReleaseCases,
      releaseBlockerCases,
      unverifiedAllCases,
      verifiedAllCases,
      outsideReleaseCases,
      releaseDebtCases,
      backlogCases,
      internalCases,
      unclassifiedCases,
      archivedCases,
      totalSteps,
      releaseObligations,
      verifiedObligations,
      unmappedSurfaces: totalUnmapped,
      quarantinedClaims,
    },
  };
}

function buildSnapshotSync(options: {
  cwd: string;
  config: QAPluginConfig;
  policyDigest: string;
  stepStatusesByProfile?: Map<string, Map<string, 'PASS' | 'FAIL'>>;
}): QAIndexSnapshot {
  const { cwd, config, policyDigest, stepStatusesByProfile } = options;
  const catalogDir = resolveCatalogDir(cwd, config.casesPath);
  const catalogMissing = !existsSync(catalogDir);
  const normalizedConfiguredPath = config.casesPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const isCustomMissingPath =
    catalogMissing &&
    normalizedConfiguredPath !== '' &&
    normalizedConfiguredPath !== 'docs/qa/scenarios';

  const catalog = catalogMissing
    ? {
        cases: [],
        diagnostics: isCustomMissingPath
          ? [
              {
                file: config.casesPath,
                line: 1,
                message: `configured casesPath "${config.casesPath}" cannot be read (directory does not exist)`,
              },
            ]
          : [],
      }
    : parseQACatalog(catalogDir);
  // Empty scenario directory in a brand-new repo is valid empty state (`0` cases), not an error
  const normalizedCatalogDiagnostics = catalog.diagnostics.filter(
    (d) => d.message !== 'catalog contains no Markdown case files',
  );

  const scanned = catalog.cases.length > 0
    ? scanQACaseClaims(cwd, catalog.cases)
    : { claims: [], diagnostics: [] };

  const allDiagnostics = [...normalizedCatalogDiagnostics, ...scanned.diagnostics];
  const completeness: QAIndexCompleteness =
    allDiagnostics.some((d) => d.message.includes('cannot be read') || d.message.includes('unable to scan')) ||
    normalizedCatalogDiagnostics.length > 0
      ? 'incomplete'
      : 'complete';

  const surfaces = discoverProductSurfaces(cwd, catalog.cases, scanned.claims);
  const unmappedSurfaces = surfaces.filter((s) => s.coveredByCaseIds.length === 0);
  const unmappedCountByModuleLabel = new Map<string, number>();
  for (const surface of unmappedSurfaces) {
    unmappedCountByModuleLabel.set(
      surface.module,
      (unmappedCountByModuleLabel.get(surface.module) ?? 0) + 1,
    );
  }

  const evaluated = evaluateStepAndCaseVerification({
    cases: catalog.cases,
    claims: scanned.claims,
    config,
    stepStatusesByProfile,
    unmappedCountByModuleLabel,
  });

  const catalogDigest = sha256Hex(
    JSON.stringify(
      catalog.cases.map((c) => [c.id, c.status, c.release, c.scope ?? '', c.steps.length]),
    ),
  ).slice(0, 16);

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    sourceRevision: readGitHeadShortSha(cwd),
    policyDigest,
    catalogDigest,
    completeness,
    config,
    diagnostics: allDiagnostics,
    cases: catalog.cases,
    claims: scanned.claims,
    caseItems: evaluated.caseItems,
    stepRowsByCaseId: evaluated.stepRowsByCaseId,
    modules: evaluated.modules,
    surfaces,
    unmappedSurfaces,
    counts: evaluated.counts,
  };
}

export async function getOrBuildQAIndexSnapshot(options: {
  cwd: string;
  runtimeConfig?: Partial<QAPluginConfig> | null;
  cache?: ICache;
  stepStatusesByProfile?: Map<string, Map<string, 'PASS' | 'FAIL'>>;
  forceRefresh?: boolean;
}): Promise<QAIndexSnapshot> {
  const { cwd, runtimeConfig, cache, stepStatusesByProfile, forceRefresh = false } = options;
  const { config, policyDigest } = resolveEffectiveQAConfig(cwd, runtimeConfig);
  const catalogDir = resolveCatalogDir(cwd, config.casesPath);
  const runFingerprint = stepStatusesByProfile
    ? sha256Hex(
        JSON.stringify(
          [...stepStatusesByProfile.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([pid, map]) => [
              pid,
              [...map.entries()].sort(([s1], [s2]) => s1.localeCompare(s2)),
            ]),
        ),
      ).slice(0, 16)
    : 'noruns';
  const generation = `${computeDirtyGenerationKey(cwd, catalogDir, policyDigest)}:${runFingerprint}`;
  const workspaceHash = sha256Hex(cwd).slice(0, 12);
  const snapshotKey = `${QA_CACHE_PREFIX}index:v2:${workspaceHash}:${generation}`;
  const lockKey = `${QA_CACHE_PREFIX}lock:${workspaceHash}:${generation}`;

  if (!forceRefresh) {
    const localHit = inProcessCache.get(snapshotKey);
    if (localHit && localHit.expiresAt > Date.now()) {
      return localHit.snapshot;
    }
    if (cache) {
      try {
        const cached = await cache.get<QAIndexSnapshot>(snapshotKey);
        if (cached && cached.schemaVersion === 2) {
          inProcessCache.set(snapshotKey, { expiresAt: Date.now() + 15_000, snapshot: cached });
          return cached;
        }
      } catch {
        // Proceed with fresh build if cache read fails.
      }
    }
  }

  const inflight = inProcessInflight.get(snapshotKey);
  if (inflight && !forceRefresh) {
    return inflight;
  }

  const buildPromise = (async () => {
    const ownerToken = randomUUID();
    let acquiredCrossWorkerLease = false;
    if (cache?.setIfNotExists) {
      try {
        acquiredCrossWorkerLease = await cache.setIfNotExists(lockKey, ownerToken, 60_000);
        if (!acquiredCrossWorkerLease && !forceRefresh) {
          // Another worker holds the build lease; poll boundedly for its snapshot
          for (let attempt = 0; attempt < 6; attempt += 1) {
            await new Promise<void>((r) => {
              setTimeout(r, 50);
            });
            const peerBuilt = await cache.get<QAIndexSnapshot>(snapshotKey);
            if (peerBuilt && peerBuilt.schemaVersion === 2) {
              inProcessCache.set(snapshotKey, { expiresAt: Date.now() + 15_000, snapshot: peerBuilt });
              return peerBuilt;
            }
          }
        }
      } catch {
        acquiredCrossWorkerLease = false;
      }
    }

    try {
      const snapshot = buildSnapshotSync({
        cwd,
        config,
        policyDigest,
        stepStatusesByProfile,
      });
      inProcessCache.set(snapshotKey, { expiresAt: Date.now() + 30_000, snapshot });
      if (cache) {
        try {
          await cache.set(snapshotKey, snapshot, 60_000);
        } catch {
          // Cache write is best-effort.
        }
      }
      return snapshot;
    } finally {
      if (acquiredCrossWorkerLease && cache?.deleteIfEquals) {
        try {
          await cache.deleteIfEquals(lockKey, ownerToken);
        } catch {
          // Lease expires automatically via 60s TTL.
        }
      }
    }
  })();

  inProcessInflight.set(snapshotKey, buildPromise);
  try {
    return await buildPromise;
  } finally {
    inProcessInflight.delete(snapshotKey);
  }
}

export function buildQAOverviewResponse(
  snapshot: QAIndexSnapshot,
  pendingReviews: QAPendingProposalPreview[],
  pendingProposalsCount: number,
): QAOverviewResponse {
  let verdict: QAReadinessVerdict;
  if (snapshot.completeness === 'incomplete') {
    verdict = 'incomplete';
  } else if (snapshot.counts.totalCases === 0) {
    verdict = 'empty';
  } else if (
    snapshot.counts.inReleaseCases > 0 &&
    snapshot.counts.releaseBlockerCases === 0 &&
    pendingProposalsCount === 0
  ) {
    verdict = 'ready';
  } else {
    verdict = 'blocked';
  }

  return {
    schema: 'kb.qa-overview/v2',
    generatedAt: snapshot.generatedAt,
    sourceRevision: snapshot.sourceRevision,
    policyDigest: snapshot.policyDigest,
    catalogDigest: snapshot.catalogDigest,
    completeness: snapshot.completeness,
    verdict,
    defaultScope: snapshot.config.defaultScope,
    attentionMode: snapshot.config.attentionMode,
    failOnSkipped: true,
    profiles: snapshot.config.profiles,
    counts: {
      ...snapshot.counts,
      pendingProposals: pendingProposalsCount,
    },
    diagnostics: snapshot.diagnostics.slice(0, 25),
    pendingReviews: pendingReviews.slice(0, 2),
    modules: snapshot.modules,
  };
}

export function queryQACasesList(
  snapshot: QAIndexSnapshot,
  params: {
    scope?: 'release' | 'all';
    slice?: 'all' | 'blockers' | 'outside-release';
    module?: string;
    status?: string;
    category?: string;
    q?: string;
    offset?: number;
    limit?: number;
  },
): QACasesListResponse {
  const scope = params.scope ?? 'all';
  const slice = params.slice ?? 'all';
  const search = params.q?.trim().toLowerCase() ?? '';

  const scopedItems = snapshot.caseItems.filter((item) =>
    scope === 'release' && slice === 'all' ? item.category === 'in-release' : true,
  );

  const sliceCounts = {
    all: snapshot.caseItems.filter((item) => (scope === 'release' ? item.category === 'in-release' : true)).length,
    blockers: snapshot.caseItems.filter(
      (item) =>
        (scope === 'release' ? item.category === 'in-release' : item.category !== 'archived') &&
        item.verification !== 'verified',
    ).length,
    outsideRelease: snapshot.caseItems.filter(
      (item) => item.category !== 'in-release' && item.category !== 'archived',
    ).length,
    unmapped: snapshot.unmappedSurfaces.length,
  };

  const filtered = scopedItems.filter((item) => {
    if (slice === 'blockers') {
      if (item.category === 'archived' || item.verification === 'verified') {
        return false;
      }
      if (scope === 'release' && item.category !== 'in-release') {
        return false;
      }
    } else if (slice === 'outside-release') {
      if (item.category === 'in-release' || item.category === 'archived') {
        return false;
      }
    }
    if (params.module && item.module !== params.module && item.area !== params.module) {
      return false;
    }
    if (params.status && item.verification !== params.status && item.status !== params.status) {
      return false;
    }
    if (params.category && item.category !== params.category) {
      return false;
    }
    if (search) {
      const hay = `${item.id} ${item.title} ${item.module} ${item.area} ${item.covers.join(' ')}`.toLowerCase();
      if (!hay.includes(search)) {
        return false;
      }
    }
    return true;
  });

  const moduleCounts = new Map<string, number>();
  for (const item of snapshot.caseItems) {
    moduleCounts.set(item.module, (moduleCounts.get(item.module) ?? 0) + 1);
  }

  const offset = Math.max(0, params.offset ?? 0);
  const limit = Math.min(Math.max(1, params.limit ?? 50), 200);

  return {
    schema: 'kb.qa-cases-list/v2',
    completeness: snapshot.completeness,
    total: filtered.length,
    offset,
    limit,
    sliceCounts,
    modules: [...moduleCounts.entries()]
      .map(([label, count]) => ({ id: label, label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    items: filtered.slice(offset, offset + limit),
  };
}

export function queryQAUnmappedSurfaces(
  snapshot: QAIndexSnapshot,
  params: {
    kind?: QASurfaceKind;
    module?: string;
    q?: string;
    offset?: number;
    limit?: number;
  },
): QAUnmappedListResponse {
  const search = params.q?.trim().toLowerCase() ?? '';
  const filtered = snapshot.unmappedSurfaces.filter((surface) => {
    if (params.kind && surface.kind !== params.kind) {
      return false;
    }
    if (params.module && surface.module !== params.module) {
      return false;
    }
    if (search) {
      const hay = `${surface.id} ${surface.label} ${surface.summary} ${surface.sourcePath}`.toLowerCase();
      if (!hay.includes(search)) {
        return false;
      }
    }
    return true;
  });

  const kindCounts = new Map<QASurfaceKind, number>();
  const moduleCounts = new Map<string, number>();
  for (const s of snapshot.unmappedSurfaces) {
    kindCounts.set(s.kind, (kindCounts.get(s.kind) ?? 0) + 1);
    moduleCounts.set(s.module, (moduleCounts.get(s.module) ?? 0) + 1);
  }

  const offset = Math.max(0, params.offset ?? 0);
  const limit = Math.min(Math.max(1, params.limit ?? 50), 200);

  return {
    schema: 'kb.qa-unmapped-list/v2',
    completeness: snapshot.completeness,
    total: filtered.length,
    offset,
    limit,
    kinds: [...kindCounts.entries()].map(([kind, count]) => ({ kind, count })),
    modules: [...moduleCounts.entries()]
      .map(([label, count]) => ({ id: label, label, count }))
      .sort((a, b) => b.count - a.count),
    items: filtered.slice(offset, offset + limit),
  };
}

export function buildQACaseDetail(
  snapshot: QAIndexSnapshot,
  caseId: string,
): QACaseDetailResponse | null {
  const item = snapshot.caseItems.find((c) => c.id === caseId);
  const rawCase = snapshot.cases.find((c) => c.id === caseId);
  if (!item || !rawCase) {
    return null;
  }
  const steps = snapshot.stepRowsByCaseId[caseId] ?? [];
  const requiredProfiles = Object.entries(snapshot.config.profiles)
    .filter(([, p]) => p.required && rawCase.modes.includes(p.mode))
    .map(([id]) => id);

  const briefLines = [
    `Case: ${item.id} — ${item.title}`,
    `File: ${item.file}`,
    `Scope: ${item.release ? 'Release 1 gated' : item.category} · Modes: ${item.modes.join(', ')} · Required profiles: ${requiredProfiles.join(', ') || 'none'}`,
    `Verification: ${item.verification}${item.blockerReason ? ` (${item.blockerReason})` : ''}`,
    '',
    'Steps:',
    ...steps.map(
      (s) =>
        `- ${s.id} [${s.verification}]: ${s.action} -> ${s.expected}${
          s.claims.length > 0
            ? ` (claimed by ${s.claims.map((c) => `${c.kind}:${c.source}:${c.line}[${c.trust}]`).join(', ')})`
            : ' (UNCLAIMED)'
        }`,
    ),
  ];

  return {
    schema: 'kb.qa-case-detail/v2',
    case: {
      ...item,
      persona: rawCase.persona,
      ...(rawCase.supersededBy ? { supersededBy: rawCase.supersededBy } : {}),
      steps,
      agentBrief: briefLines.join('\n'),
    },
  };
}

export function buildQAAgentBrief(
  snapshot: QAIndexSnapshot,
  query: { paths?: string[]; caseId?: string; module?: string },
): QABriefResponse {
  const normPaths = (query.paths ?? [])
    .flatMap((p) => p.split(','))
    .map((p) => p.trim().replaceAll('\\', '/').replace(/^\.\//, ''))
    .filter(Boolean);

  const targetModules = new Set<string>();
  if (query.module) {
    targetModules.add(query.module.toLowerCase());
  }
  for (const p of normPaths) {
    targetModules.add(resolveModuleForPath(p).label.toLowerCase());
    targetModules.add(resolveModuleForPath(p).id.toLowerCase());
  }

  const matchedCaseIds = new Set<string>();
  if (query.caseId) {
    matchedCaseIds.add(query.caseId.trim());
  }

  if (normPaths.length > 0) {
    for (const claim of snapshot.claims) {
      const claimSource = claim.source.replaceAll('\\', '/');
      if (normPaths.some((p) => claimSource.includes(p) || p.includes(claimSource))) {
        matchedCaseIds.add(claim.stepId.split('.')[0]!);
      }
    }
    for (const surface of snapshot.surfaces) {
      if (normPaths.some((p) => surface.sourcePath.startsWith(p) || p.startsWith(surface.sourcePath))) {
        for (const id of surface.coveredByCaseIds) {
          matchedCaseIds.add(id);
        }
      }
    }
  }

  const selectedItems = snapshot.caseItems.filter((item) => {
    if (query.caseId) {
      return item.id === query.caseId.trim();
    }
    if (matchedCaseIds.has(item.id)) {
      return true;
    }
    if (targetModules.size > 0) {
      return (
        targetModules.has(item.module.toLowerCase()) ||
        targetModules.has(item.area.toLowerCase())
      );
    }
    return item.category === 'in-release' && item.verification !== 'verified';
  });

  const unmappedSurfaces = snapshot.unmappedSurfaces.filter((surface) => {
    if (normPaths.length > 0) {
      return normPaths.some(
        (p) => surface.sourcePath.startsWith(p) || surface.module.toLowerCase() === resolveModuleForPath(p).label.toLowerCase(),
      );
    }
    if (query.module) {
      return surface.module.toLowerCase().includes(query.module.toLowerCase());
    }
    return false;
  });

  const cases = selectedItems.slice(0, 25).map((item) => {
    const steps = snapshot.stepRowsByCaseId[item.id] ?? [];
    const requiredProfiles = Object.entries(snapshot.config.profiles)
      .filter(([, p]) => p.required && item.modes.includes(p.mode))
      .map(([id]) => id);
    return {
      id: item.id,
      title: item.title,
      module: item.module,
      release: item.release,
      status: item.status,
      category: item.category,
      file: item.file,
      verification: item.verification,
      requiredProfiles,
      steps: steps.map((s) => ({
        id: s.id,
        action: s.action,
        expected: s.expected,
        claims: s.claims.map((c) => ({
          kind: c.kind,
          source: c.source,
          line: c.line,
          trust: c.trust,
        })),
        verification: s.verification,
      })),
    };
  });

  const directives: string[] = [
    'Adding new protective E2E/Journey or unit tests passes `kb qa verify run` automatically (`baseProtected <= currentProtected`).',
    'Never weaken or edit an active product case expectation without opening a proposal (`kb qa proposal create --case <ID> --reason "..." --json`).',
  ];
  if (unmappedSurfaces.length > 0) {
    directives.push(
      `${unmappedSurfaces.length} public surface(s) in scope lack a product case; author a scenario in ${snapshot.config.casesPath} before changing user-visible behavior.`,
    );
  }

  return {
    schema: 'kb.qa-brief/v1',
    policyDigest: snapshot.policyDigest,
    catalogDigest: snapshot.catalogDigest,
    completeness: snapshot.completeness,
    matchedPaths: normPaths,
    cases,
    unmappedSurfaces: unmappedSurfaces.slice(0, 25),
    directives,
  };
}
