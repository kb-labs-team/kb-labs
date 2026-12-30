import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  QA_ERROR_CODES,
  type QAApprovalReceipt,
  type QACase,
  type QACaseClaim,
  type QADiscoveredSurface,
  type QAPluginConfig,
  type QAProtectedObligation,
  type QAVerifyFinding,
  type QAVerifyReport,
} from '../../contracts/index.js';
import { parseQACatalog, type QACatalogDiagnostic } from '../cases/catalog.js';
import { resolveClaimTrust, scanQACaseClaims } from '../cases/claims.js';
import { validateReleaseCaseClaims } from '../cases/release-claim-baseline.js';
import { resolveEffectiveQAConfig, sha256Hex } from '../config/resolve-config.js';
import { discoverProductSurfaces } from '../surfaces/discover-surfaces.js';

const QA_ARCHIVE_EXTENSIONS = new Set([
  '.md',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.go',
  '.py',
]);

const MAX_EXTRACTED_FILE_BYTES = 4 * 1024 * 1024;

function readNullTerminatedUtf8(buf: Buffer, start: number, length: number): string {
  const end = Math.min(buf.length, start + length);
  let zero = start;
  while (zero < end && buf[zero] !== 0) {
    zero += 1;
  }
  return buf.subarray(start, zero).toString('utf8');
}

function shouldExtractArchiveFile(relPath: string, size: number): boolean {
  if (size > MAX_EXTRACTED_FILE_BYTES) {
    return false;
  }
  const dot = relPath.lastIndexOf('.');
  if (dot < 0) {
    return false;
  }
  return QA_ARCHIVE_EXTENSIONS.has(relPath.slice(dot).toLowerCase());
}

function extractGitTarBuffer(tarBuffer: Buffer, destDir: string): void {
  let offset = 0;
  let paxOverrides: Record<string, string> = {};
  let gnuLongPath: string | null = null;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      continue;
    }

    const rawName = readNullTerminatedUtf8(header, 0, 100);
    const rawPrefix = readNullTerminatedUtf8(header, 345, 155);
    const typeByte = header[156] ?? 0;
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const rawSize = readNullTerminatedUtf8(header, 124, 12).trim();
    const parsedSize = paxOverrides.size
      ? Number.parseInt(paxOverrides.size, 10)
      : rawSize
        ? Number.parseInt(rawSize, 8)
        : 0;
    const size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0;

    const dataEnd = offset + size;
    const paddedEnd = offset + Math.ceil(size / 512) * 512;
    if (dataEnd > tarBuffer.length) {
      break;
    }
    const payload = tarBuffer.subarray(offset, dataEnd);
    offset = Math.min(tarBuffer.length, paddedEnd);

    if (typeFlag === 'x') {
      let cursor = 0;
      while (cursor < payload.length) {
        const spaceIdx = payload.indexOf(0x20, cursor);
        if (spaceIdx < 0) {
          break;
        }
        const recLen = Number.parseInt(payload.subarray(cursor, spaceIdx).toString('ascii'), 10);
        if (!Number.isFinite(recLen) || recLen <= spaceIdx - cursor + 1 || cursor + recLen > payload.length) {
          break;
        }
        const kv = payload.subarray(spaceIdx + 1, cursor + recLen - 1).toString('utf8');
        const eqIdx = kv.indexOf('=');
        if (eqIdx > 0) {
          paxOverrides[kv.slice(0, eqIdx)] = kv.slice(eqIdx + 1);
        }
        cursor += recLen;
      }
      continue;
    }

    if (typeFlag === 'g') {
      continue;
    }

    if (typeFlag === 'L') {
      gnuLongPath = readNullTerminatedUtf8(payload, 0, payload.length);
      continue;
    }

    const fullPath =
      paxOverrides.path ??
      gnuLongPath ??
      (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxOverrides = {};
    gnuLongPath = null;

    const relPath = fullPath
      .replaceAll('\\', '/')
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (!relPath) {
      continue;
    }
    const segments = relPath.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git')) {
      continue;
    }

    if (typeFlag === '5') {
      if (relPath.startsWith('docs') || relPath.startsWith('.kb')) {
        mkdirSync(join(destDir, relPath), { recursive: true });
      }
      continue;
    }

    if (typeFlag === '0' && shouldExtractArchiveFile(relPath, size)) {
      const targetPath = join(destDir, relPath);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, payload);
    }
  }
}

export function normalizeRepoRelativeSource(source: string, rootDir?: string): string {
  const slashNormalized = source.replaceAll('\\', '/');
  if (!rootDir) {
    return slashNormalized;
  }
  const absFromCwd = resolve(process.cwd(), source);
  const relToRoot = relative(rootDir, absFromCwd).replaceAll('\\', '/');
  if (relToRoot && !relToRoot.startsWith('..') && !relToRoot.startsWith('/')) {
    return relToRoot;
  }
  return slashNormalized;
}

export function loadReleaseBaselineEntriesFromRoot(rootDir: string): {
  present: boolean;
  entries: string[];
  diagnostic?: QACatalogDiagnostic;
} {
  const relPath = 'plugins/qa/src/core/cases/release-claim-baseline.json';
  const fullPath = join(rootDir, relPath);
  if (!existsSync(fullPath)) {
    return { present: false, entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as { entries?: unknown };
    if (!Array.isArray(parsed.entries) || parsed.entries.some((e) => typeof e !== 'string')) {
      return {
        present: true,
        entries: [],
        diagnostic: {
          file: relPath,
          line: 1,
          message: 'Invalid release-claim-baseline.json: expected string[] in "entries".',
        },
      };
    }
    return { present: true, entries: parsed.entries };
  } catch (err) {
    return {
      present: true,
      entries: [],
      diagnostic: {
        file: relPath,
        line: 1,
        message: `Failed to parse release-claim-baseline.json: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

export interface MaterializedQARevision {
  ok: boolean;
  sha: string | null;
  error?: string;
  config?: QAPluginConfig;
  policyDigest?: string;
  catalogDigest?: string;
  hasMonorepoReleaseBaseline: boolean;
  cases: QACase[];
  claims: QACaseClaim[];
  catalogDiagnostics: QACatalogDiagnostic[];
  claimDiagnostics: QACatalogDiagnostic[];
  releaseClaimDiagnostics: QACatalogDiagnostic[];
  unmappedSurfaces: QADiscoveredSurface[];
  unmappedSurfaceIds: Set<string>;
}

export function materializeGitRevisionForQA(
  cwd: string,
  ref: string,
  casesPathOverride?: string,
): MaterializedQARevision {
  const empty = (error: string): MaterializedQARevision => ({
    ok: false,
    sha: null,
    error,
    hasMonorepoReleaseBaseline: false,
    cases: [],
    claims: [],
    catalogDiagnostics: [],
    claimDiagnostics: [],
    releaseClaimDiagnostics: [],
    unmappedSurfaces: [],
    unmappedSurfaceIds: new Set(),
  });

  const trimmedRef = ref.trim();
  if (!trimmedRef || trimmedRef.startsWith('-') || !/^[A-Za-z0-9._/~^-]+$/.test(trimmedRef)) {
    return empty(`Invalid Git revision syntax "${ref}".`);
  }

  let resolvedSha: string;
  try {
    resolvedSha = execFileSync('git', ['rev-parse', '--verify', `${trimmedRef}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return empty(`Git revision "${ref}" could not be resolved in ${cwd}.`);
  }

  let tarBuffer: Buffer;
  try {
    tarBuffer = execFileSync('git', ['archive', '--format=tar', resolvedSha], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 192 * 1024 * 1024,
    });
  } catch (err) {
    return empty(
      `Failed to materialize Git archive for "${ref}" (${resolvedSha}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'qa-git-rev-'));
  try {
    extractGitTarBuffer(tarBuffer, tempRoot);
    // Resolve effective config strictly from the materialized revision's own kb.config.jsonc (never leak working-tree runtime overrides)
    const { config, policyDigest } = resolveEffectiveQAConfig(
      tempRoot,
      casesPathOverride ? { casesPath: casesPathOverride } : undefined,
    );
    const cleanCasesPath = config.casesPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const catalogDir = join(tempRoot, cleanCasesPath);
    const isCustomCasesPath = cleanCasesPath !== 'docs/qa/scenarios';
    const customPathMissing = isCustomCasesPath && !existsSync(catalogDir);

    const parsed = parseQACatalog(catalogDir);
    const catalogDiagnostics: QACatalogDiagnostic[] = [
      ...(customPathMissing
        ? [
            {
              file: config.casesPath,
              line: 1,
              message: `Configured casesPath "${config.casesPath}" does not exist in revision ${resolvedSha.slice(0, 12)}.`,
            },
          ]
        : []),
      ...parsed.diagnostics
        .filter((d) => d.message !== 'catalog contains no Markdown case files')
        .map((d) => ({
          ...d,
          file: normalizeRepoRelativeSource(d.file, tempRoot),
        })),
    ];

    const scanned =
      parsed.cases.length > 0
        ? scanQACaseClaims(tempRoot, parsed.cases)
        : { claims: [] as QACaseClaim[], diagnostics: [] as QACatalogDiagnostic[] };
    const normalizedClaims: QACaseClaim[] = scanned.claims.map((claim) => ({
      ...claim,
      source: normalizeRepoRelativeSource(claim.source, tempRoot),
    }));
    const claimDiagnostics: QACatalogDiagnostic[] = scanned.diagnostics.map((d) => ({
      ...d,
      file: normalizeRepoRelativeSource(d.file, tempRoot),
    }));

    const baseline = loadReleaseBaselineEntriesFromRoot(tempRoot);
    const releaseClaimDiagnostics = [
      ...(baseline.diagnostic ? [baseline.diagnostic] : []),
      ...(parsed.cases.length > 0
        ? validateReleaseCaseClaims(parsed.cases, normalizedClaims, baseline.entries).map((d) => ({
            ...d,
            file: normalizeRepoRelativeSource(d.file, tempRoot),
          }))
        : []),
    ];

    const normalizedCases: QACase[] = parsed.cases.map((tc) => ({
      ...tc,
      file: normalizeRepoRelativeSource(tc.file, tempRoot),
    }));

    const surfaces = discoverProductSurfaces(tempRoot, normalizedCases, normalizedClaims);
    const unmappedSurfaces = surfaces.filter((s) => s.coveredByCaseIds.length === 0);
    const catalogDigest = sha256Hex(
      JSON.stringify(
        normalizedCases.map((tc) => ({
          id: tc.id,
          digest: computeCaseChangeDigest(tc),
        })),
      ),
    ).slice(0, 16);

    return {
      ok: true,
      sha: resolvedSha,
      config,
      policyDigest,
      catalogDigest,
      hasMonorepoReleaseBaseline: baseline.present,
      cases: normalizedCases,
      claims: normalizedClaims,
      catalogDiagnostics,
      claimDiagnostics,
      releaseClaimDiagnostics,
      unmappedSurfaces,
      unmappedSurfaceIds: new Set(unmappedSurfaces.map((s) => s.id)),
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function normalizeExpectationText(action: string, expected: string): string {
  return `${action.trim().replace(/\s+/g, ' ')} => ${expected.trim().replace(/\s+/g, ' ')}`;
}

export function computeCaseChangeDigest(
  testCase: QACase,
  claims?: readonly QACaseClaim[],
  rootDir?: string,
): string {
  const payload = JSON.stringify({
    id: testCase.id,
    status: testCase.status,
    release: testCase.release,
    scope: testCase.scope ?? null,
    modes: [...testCase.modes].sort(),
    steps: testCase.steps.map((step) => {
      const trustedOwners = claims
        ? [
            ...new Set(
              claims
                .filter((claim) => claim.stepId === step.id && resolveClaimTrust(claim) === 'trusted')
                .filter(
                  (claim) =>
                    !testCase.release || claim.kind === 'journey' || claim.kind === 'e2e',
                )
                .map((claim) => `${claim.kind}:${normalizeRepoRelativeSource(claim.source, rootDir)}`),
            ),
          ].sort()
        : undefined;
      return {
        id: step.id,
        norm: normalizeExpectationText(step.action, step.expected),
        executionModels: [...(step.executionModels ?? [])].sort(),
        ...(trustedOwners ? { trustedClaimOwners: trustedOwners } : {}),
      };
    }),
  });
  return sha256Hex(payload).slice(0, 20);
}

export function buildProtectedObligations(
  cases: readonly QACase[],
  claims: readonly QACaseClaim[],
  config: QAPluginConfig,
  rootDir?: string,
): QAProtectedObligation[] {
  const requiredProfiles = Object.entries(config.profiles)
    .filter(([, p]) => p.required)
    .sort(([a], [b]) => a.localeCompare(b));

  const claimsByStep = new Map<string, QACaseClaim[]>();
  for (const claim of claims) {
    const list = claimsByStep.get(claim.stepId) ?? [];
    list.push(claim);
    claimsByStep.set(claim.stepId, list);
  }

  const obligations: QAProtectedObligation[] = [];
  for (const testCase of cases) {
    if (testCase.status === 'draft' || (testCase.status === 'historical' && !testCase.release)) {
      continue;
    }
    const applicableProfiles = requiredProfiles
      .filter(([, p]) => testCase.modes.includes(p.mode))
      .map(([id]) => id);

    for (const step of testCase.steps) {
      const stepClaims = claimsByStep.get(step.id) ?? [];
      const trustedOwners = stepClaims
        .filter((claim) => resolveClaimTrust(claim) === 'trusted')
        .filter((claim) => !testCase.release || claim.kind === 'journey' || claim.kind === 'e2e')
        .map((claim) => `${claim.kind}:${normalizeRepoRelativeSource(claim.source, rootDir)}`)
        .sort();

      obligations.push({
        obligationId: `${testCase.id}:${step.id}`,
        caseId: testCase.id,
        stepId: step.id,
        expectationDigest: sha256Hex(normalizeExpectationText(step.action, step.expected)).slice(0, 16),
        requiredProfiles: testCase.release ? applicableProfiles : [],
        executionModels: [...(step.executionModels ?? [])].sort(),
        trustedClaimOwners: [...new Set(trustedOwners)],
      });
    }
  }

  return obligations.sort((a, b) => a.obligationId.localeCompare(b.obligationId));
}

export function loadCatalogFromGitRef(
  cwd: string,
  ref: string,
  casesPath: string,
): { cases: QACase[]; loaded: boolean } {
  const materialized = materializeGitRevisionForQA(cwd, ref, casesPath);
  return {
    cases: materialized.cases,
    loaded: materialized.ok,
  };
}

export function evaluateQAVerification(options: {
  cwd: string;
  baseSha: string | null;
  headSha: string | null;
  baseCases?: readonly QACase[];
  baseClaims?: readonly QACaseClaim[];
  baseConfig?: QAPluginConfig;
  baseMaterializationError?: string;
  headMaterializationError?: string;
  currentRootDir?: string;
  currentCases: readonly QACase[];
  currentClaims: readonly QACaseClaim[];
  catalogDiagnostics: readonly QACatalogDiagnostic[];
  claimDiagnostics: readonly QACatalogDiagnostic[];
  releaseClaimDiagnostics: readonly QACatalogDiagnostic[];
  config: QAPluginConfig;
  policyDigest: string;
  catalogDigest: string;
  unmappedSurfaces: readonly QADiscoveredSurface[];
  baseUnmappedSurfaceIds?: ReadonlySet<string>;
  approvalReceipts?: readonly QAApprovalReceipt[];
  stepStatusesByProfile?: ReadonlyMap<string, ReadonlyMap<string, 'PASS' | 'FAIL'>>;
  observedCandidateIds?: readonly string[];
  missingCandidateRunFiles?: readonly string[];
  expectedCandidateId?: string;
  profileFilter?: string;
  requireEvidence?: boolean;
  evidencePlanProfiles?: readonly string[];
  evidencePlanError?: string;
  enforceQuarantineOnActiveRelease?: boolean;
  verifiedObligationsCount?: number;
}): QAVerifyReport {
  const {
    cwd,
    baseSha,
    headSha,
    currentCases,
    currentClaims,
    catalogDiagnostics,
    claimDiagnostics,
    releaseClaimDiagnostics,
    config,
    policyDigest,
    catalogDigest,
    unmappedSurfaces,
    approvalReceipts = [],
    stepStatusesByProfile,
    observedCandidateIds,
    missingCandidateRunFiles,
    expectedCandidateId,
    profileFilter,
    requireEvidence = false,
    evidencePlanProfiles,
    evidencePlanError,
    enforceQuarantineOnActiveRelease = false,
  } = options;

  const currentRootDir = options.currentRootDir ?? cwd;
  const findings: QAVerifyFinding[] = [];
  let materializationIncomplete = false;
  let policyInvalidDetected = false;
  let evidenceIncompleteDetected = false;

  if (options.headMaterializationError) {
    materializationIncomplete = true;
    findings.push({
      code: QA_ERROR_CODES.GATE_FAILED,
      severity: 'error',
      path: '.git',
      message: options.headMaterializationError,
    });
  }

  for (const diag of [...catalogDiagnostics, ...claimDiagnostics, ...releaseClaimDiagnostics]) {
    findings.push({
      code: QA_ERROR_CODES.GATE_FAILED,
      severity: 'error',
      path: normalizeRepoRelativeSource(diag.file, currentRootDir),
      line: diag.line,
      message: diag.message,
    });
  }

  let resolvedBaseCases = options.baseCases;
  let resolvedBaseClaims = options.baseClaims;
  let resolvedBaseConfig = options.baseConfig;
  let resolvedBaseUnmappedIds = options.baseUnmappedSurfaceIds;
  let resolvedBaseSha = baseSha;

  if (options.baseMaterializationError) {
    materializationIncomplete = true;
    findings.push({
      code: QA_ERROR_CODES.GATE_FAILED,
      severity: 'error',
      path: '.git',
      message: options.baseMaterializationError,
    });
  } else if (baseSha && !resolvedBaseCases) {
    const gitBase = materializeGitRevisionForQA(cwd, baseSha);
    if (!gitBase.ok) {
      materializationIncomplete = true;
      findings.push({
        code: QA_ERROR_CODES.GATE_FAILED,
        severity: 'error',
        path: '.git',
        message: gitBase.error ?? `Unable to materialize base Git revision "${baseSha}".`,
      });
    } else {
      resolvedBaseSha = gitBase.sha;
      resolvedBaseCases = resolvedBaseCases ?? gitBase.cases;
      resolvedBaseClaims = resolvedBaseClaims ?? gitBase.claims;
      resolvedBaseConfig = resolvedBaseConfig ?? gitBase.config;
      resolvedBaseUnmappedIds = resolvedBaseUnmappedIds ?? gitBase.unmappedSurfaceIds;
    }
  }

  const currentObligations = buildProtectedObligations(
    currentCases,
    currentClaims,
    config,
    currentRootDir,
  );
  const baseObligations =
    resolvedBaseCases && !materializationIncomplete
      ? buildProtectedObligations(
          resolvedBaseCases,
          resolvedBaseClaims ?? currentClaims,
          resolvedBaseConfig ?? config,
          resolvedBaseClaims ? undefined : currentRootDir,
        )
      : currentObligations;

  // Forbid adding new claims into quarantined suites relative to baseClaims
  if (resolvedBaseClaims && !materializationIncomplete) {
    const baseQuarantinedKeys = new Set(
      resolvedBaseClaims
        .filter((c) => resolveClaimTrust(c) === 'untrusted')
        .map((c) => `${normalizeRepoRelativeSource(c.source)}#${c.stepId}`),
    );
    for (const claim of currentClaims) {
      if (resolveClaimTrust(claim) !== 'untrusted') {
        continue;
      }
      const normSource = normalizeRepoRelativeSource(claim.source, currentRootDir);
      const key = `${normSource}#${claim.stepId}`;
      if (!baseQuarantinedKeys.has(key)) {
        findings.push({
          code: QA_ERROR_CODES.GATE_FAILED,
          severity: 'error',
          path: normSource,
          line: claim.line,
          message: `Quarantined claim source ${normSource} cannot gain new step claim ${claim.stepId}; add a dedicated E2E or Journey test instead.`,
        });
      }
    }
  }

  const currentById = new Map(currentObligations.map((item) => [item.obligationId, item]));
  const currentCasesById = new Map(currentCases.map((item) => [item.id, item]));

  const droppedOrRelaxed: string[] = [];
  const approvedByReceipts: string[] = [];
  let staleApprovalDetected = false;

  for (const baseOb of baseObligations) {
    if (materializationIncomplete) {
      break;
    }
    const currOb = currentById.get(baseOb.obligationId);
    const profilesRelaxed =
      !currOb ||
      baseOb.requiredProfiles.some((profile) => !currOb.requiredProfiles.includes(profile));
    const modelsRelaxed =
      !currOb ||
      baseOb.executionModels.some((model) => !currOb.executionModels.includes(model));
    const expectationChanged = !currOb || currOb.expectationDigest !== baseOb.expectationDigest;
    const trustedOwnersReduced = baseOb.trustedClaimOwners.some(
      (owner) => !currOb || !currOb.trustedClaimOwners.includes(owner),
    );

    if (profilesRelaxed || modelsRelaxed || expectationChanged || trustedOwnersReduced) {
      const currCase = currentCasesById.get(baseOb.caseId);
      const currentCaseDigest = currCase
        ? computeCaseChangeDigest(currCase, currentClaims, currentRootDir)
        : 'deleted';
      const caseReceipts = approvalReceipts.filter((r) => r.caseId === baseOb.caseId);
      const matchingReceipt = caseReceipts.find(
        (r) => r.changeDigest === currentCaseDigest && r.policyDigest === policyDigest,
      );

      if (matchingReceipt) {
        approvedByReceipts.push(matchingReceipt.proposalId);
        continue;
      }

      const caseFilePath = currCase
        ? normalizeRepoRelativeSource(currCase.file, currentRootDir)
        : `docs/qa/scenarios/${baseOb.caseId}.md`;

      if (caseReceipts.length > 0) {
        staleApprovalDetected = true;
        findings.push({
          code: QA_ERROR_CODES.APPROVAL_STALE,
          severity: 'error',
          path: caseFilePath,
          message: `Protected obligation ${baseOb.stepId} changed after approval receipt ${caseReceipts[0]!.proposalId} was issued.`,
        });
      } else {
        findings.push({
          code: QA_ERROR_CODES.REVIEW_REQUIRED,
          severity: 'error',
          path: caseFilePath,
          message: !currOb
            ? `Protected case step ${baseOb.stepId} was removed or moved out of scope; human Studio review is required.`
            : expectationChanged
              ? `Expected outcome of ${baseOb.stepId} changed; create and accept a proposal in Studio Review.`
              : trustedOwnersReduced
                ? `Trusted test claim owner removed from ${baseOb.stepId}; protected coverage cannot shrink without review.`
                : `Required profiles or execution models for ${baseOb.stepId} were relaxed; review is required.`,
        });
      }
      droppedOrRelaxed.push(baseOb.obligationId);
    }
  }

  // Check newly introduced unmapped surfaces when baseUnmappedSurfaceIds is available
  if (config.gates.requireCaseForNewSurfaces && resolvedBaseUnmappedIds && !materializationIncomplete) {
    for (const surface of unmappedSurfaces) {
      if (!resolvedBaseUnmappedIds.has(surface.id)) {
        findings.push({
          code: QA_ERROR_CODES.GATE_FAILED,
          severity: 'error',
          path: surface.sourcePath,
          message: `Public surface ${surface.id} lacks a product case (add a case or covers entry).`,
        });
      }
    }
  }

  if (evidencePlanError) {
    evidenceIncompleteDetected = true;
    findings.push({
      code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
      severity: 'error',
      path: 'evidence-plan.json',
      message: evidencePlanError,
    });
  }

  if (profileFilter && !config.profiles[profileFilter]) {
    policyInvalidDetected = true;
    findings.push({
      code: QA_ERROR_CODES.POLICY_INVALID,
      severity: 'error',
      path: '.kb/kb.config.jsonc',
      message: `Unknown release profile "${profileFilter}". Configured profiles: ${Object.keys(config.profiles).join(', ')}.`,
    });
  }

  if (evidencePlanProfiles) {
    for (const planProf of evidencePlanProfiles) {
      if (!config.profiles[planProf]) {
        policyInvalidDetected = true;
        findings.push({
          code: QA_ERROR_CODES.POLICY_INVALID,
          severity: 'error',
          path: 'evidence-plan.json',
          message: `Evidence plan references unconfigured profile "${planProf}".`,
        });
      }
    }
  }

  const configuredRequiredProfiles = Object.entries(config.profiles)
    .filter(([, p]) => p.required)
    .map(([id]) => id);
  const requiredProfiles = profileFilter
    ? config.profiles[profileFilter]
      ? [profileFilter]
      : []
    : evidencePlanProfiles && evidencePlanProfiles.length > 0
      ? [...new Set([...configuredRequiredProfiles, ...evidencePlanProfiles.filter((p) => Boolean(config.profiles[p]))])]
      : configuredRequiredProfiles;

  const mustEnforceEvidence = Boolean(
    requireEvidence || profileFilter || expectedCandidateId || evidencePlanProfiles,
  );

  const observedCandidates = [...new Set(observedCandidateIds ?? [])].sort();
  let hasCandidateMismatch = false;
  if (missingCandidateRunFiles && missingCandidateRunFiles.length > 0) {
    hasCandidateMismatch = true;
    evidenceIncompleteDetected = true;
    findings.push({
      code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
      severity: 'error',
      path: missingCandidateRunFiles[0]!,
      message: `Run evidence file(s) ${missingCandidateRunFiles.join(', ')} lack a non-empty candidateId.`,
    });
  }
  if (observedCandidates.length > 1) {
    hasCandidateMismatch = true;
    evidenceIncompleteDetected = true;
    findings.push({
      code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
      severity: 'error',
      path: '.kb/qa/runs',
      message: `Run evidence mixes multiple candidate digests (${observedCandidates.join(', ')}); all release profiles must verify the same candidate.`,
    });
  } else if (
    expectedCandidateId &&
    observedCandidates.length === 1 &&
    observedCandidates[0] !== expectedCandidateId
  ) {
    hasCandidateMismatch = true;
    evidenceIncompleteDetected = true;
    findings.push({
      code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
      severity: 'error',
      path: '.kb/qa/runs',
      message: `Run evidence candidate "${observedCandidates[0]}" does not match expected candidate "${expectedCandidateId}".`,
    });
  }

  let totalObligations = 0;
  let computedVerifiedObligations = 0;
  const activeProfileSet = new Set(requiredProfiles);

  for (const ob of currentObligations) {
    const currCase = currentCasesById.get(ob.caseId);
    if (!currCase || !currCase.release) {
      continue;
    }
    const caseFilePath = normalizeRepoRelativeSource(currCase.file, currentRootDir);
    const targetProfiles = profileFilter
      ? activeProfileSet.has(profileFilter) && currCase.modes.includes(config.profiles[profileFilter]!.mode)
        ? [profileFilter]
        : []
      : requiredProfiles.filter((profId) => {
          const prof = config.profiles[profId];
          return Boolean(prof && currCase.modes.includes(prof.mode));
        });

    if (
      enforceQuarantineOnActiveRelease &&
      !mustEnforceEvidence &&
      targetProfiles.length > 0 &&
      ob.trustedClaimOwners.length === 0
    ) {
      evidenceIncompleteDetected = true;
      findings.push({
        code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
        severity: 'error',
        path: caseFilePath,
        message: `Release obligation ${ob.stepId} relies only on quarantined or untrusted test claims and cannot satisfy release readiness.`,
      });
    }

    for (const profId of targetProfiles) {
      totalObligations += 1;
      const runStatus = stepStatusesByProfile?.get(profId)?.get(ob.stepId);
      if (runStatus === 'FAIL') {
        findings.push({
          code: QA_ERROR_CODES.GATE_FAILED,
          severity: 'error',
          path: caseFilePath,
          message: `Release obligation ${ob.stepId} failed or was skipped on required profile ${profId}.`,
        });
        continue;
      }

      if (ob.trustedClaimOwners.length > 0 && runStatus === 'PASS' && !hasCandidateMismatch) {
        computedVerifiedObligations += 1;
        continue;
      }

      if (mustEnforceEvidence) {
        evidenceIncompleteDetected = true;
        findings.push({
          code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
          severity: 'error',
          path: caseFilePath,
          message:
            ob.trustedClaimOwners.length === 0
              ? `Release obligation ${ob.stepId} (${profId}) has no trusted E2E/Journey claim (quarantined or missing).`
              : `Release obligation ${ob.stepId} lacks passing candidate-bound run evidence for required profile ${profId}.`,
        });
      }
    }
  }

  if (
    mustEnforceEvidence &&
    totalObligations > 0 &&
    observedCandidates.length === 0 &&
    !hasCandidateMismatch
  ) {
    hasCandidateMismatch = true;
    evidenceIncompleteDetected = true;
    findings.push({
      code: QA_ERROR_CODES.EVIDENCE_INCOMPLETE,
      severity: 'error',
      path: '.kb/qa/runs',
      message: expectedCandidateId
        ? `Expected run evidence for candidate "${expectedCandidateId}", but zero run artifacts with candidateId were found.`
        : 'Release verification requires candidate-bound kb.qa-case-run/v3 artifacts with a non-empty candidateId.',
    });
  }

  const verifiedObligations = stepStatusesByProfile
    ? computedVerifiedObligations
    : (options.verifiedObligationsCount ?? 0);

  const baseIds = new Set(baseObligations.map((item) => item.obligationId));
  const addedObligations = currentObligations.filter((item) => !baseIds.has(item.obligationId)).length;
  const quarantinedClaims = currentClaims.filter((c) => resolveClaimTrust(c) === 'untrusted').length;

  const completeness =
    materializationIncomplete || catalogDiagnostics.length > 0 || claimDiagnostics.length > 0
      ? ('incomplete' as const)
      : ('complete' as const);

  let errorCode: string | undefined;
  if (policyInvalidDetected) {
    errorCode = QA_ERROR_CODES.POLICY_INVALID;
  } else if (staleApprovalDetected) {
    errorCode = QA_ERROR_CODES.APPROVAL_STALE;
  } else if (droppedOrRelaxed.length > 0) {
    errorCode = QA_ERROR_CODES.REVIEW_REQUIRED;
  } else if (
    findings.some(
      (f) => f.severity === 'error' && f.code === QA_ERROR_CODES.GATE_FAILED,
    )
  ) {
    errorCode = QA_ERROR_CODES.GATE_FAILED;
  } else if (evidenceIncompleteDetected) {
    errorCode = QA_ERROR_CODES.EVIDENCE_INCOMPLETE;
  } else if (findings.some((f) => f.severity === 'error')) {
    errorCode = QA_ERROR_CODES.GATE_FAILED;
  }

  const ready =
    completeness === 'complete' &&
    !errorCode &&
    !hasCandidateMismatch &&
    totalObligations > 0 &&
    observedCandidates.length === 1 &&
    verifiedObligations === totalObligations;

  return {
    schema: 'kb.qa-verify/v1',
    ok: !errorCode && completeness === 'complete',
    ...(errorCode ? { errorCode } : {}),
    baseSha: resolvedBaseSha,
    headSha,
    policyDigest,
    catalogDigest,
    completeness,
    protection: {
      monotonicAddition: droppedOrRelaxed.length === 0 && !materializationIncomplete,
      baseObligations: materializationIncomplete ? 0 : baseObligations.length,
      currentObligations: currentObligations.length,
      addedObligations: materializationIncomplete ? 0 : addedObligations,
      droppedOrRelaxedObligations: droppedOrRelaxed,
      approvedByReceipts: [...new Set(approvedByReceipts)],
    },
    readiness: {
      ready,
      requiredProfiles,
      totalObligations,
      verifiedObligations,
      quarantinedClaims,
      unmappedSurfaces: unmappedSurfaces.length,
      ...(observedCandidates.length > 0 ? { observedCandidates } : {}),
    },
    findings,
  };
}
