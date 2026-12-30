import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { QA_ERROR_CODES, type QAPluginConfig } from '../../contracts/index.js';
import {
  aggregateQARuns,
  evaluateQAVerification,
  getOrBuildQAIndexSnapshot,
  listAcceptedApprovalReceipts,
  loadReleaseBaselineEntriesFromRoot,
  materializeGitRevisionForQA,
  parseQACatalog,
  resolveEffectiveQAConfig,
  resolveScopeContext,
  scanQACaseClaims,
  validateReleaseCaseClaims,
} from '../../core/index.js';
import type { QaVerifyRunFlags } from './flags.js';
import { resolveCatalogPath } from './qa-cases-utils.js';

interface ParsedEvidencePlan {
  candidateId?: string;
  profiles?: string[];
  error?: string;
}

function parseEvidencePlanFile(cwd: string, planFlag: string | undefined): ParsedEvidencePlan {
  if (!planFlag) {
    return {};
  }
  const fullPath = isAbsolute(planFlag) ? planFlag : join(cwd, planFlag);
  if (!existsSync(fullPath)) {
    return { error: `Evidence plan file "${planFlag}" does not exist.` };
  }
  try {
    const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
    if (raw.schema && raw.schema !== 'kb.qa-evidence-plan/v1') {
      return {
        error: `Unsupported evidence plan schema "${String(raw.schema)}" (expected "kb.qa-evidence-plan/v1").`,
      };
    }
    const candidateId =
      typeof raw.candidateId === 'string' && raw.candidateId.trim()
        ? raw.candidateId.trim()
        : undefined;
    const profiles = Array.isArray(raw.profiles)
      ? raw.profiles.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    return { candidateId, profiles };
  } catch (err) {
    return {
      error: `Failed to parse evidence plan "${planFlag}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export default defineCommand<unknown, CLIInput<QaVerifyRunFlags>, unknown>({
  id: 'qa:verify:run',
  description: 'Verify product-case catalog integrity, asymmetric protection (base <= current), and release obligations',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaVerifyRunFlags>): Promise<CommandResult> {
      ctx.caller?.requirePermission?.('verify');
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { config: workingConfig, policyDigest: workingPolicyDigest } = resolveEffectiveQAConfig(
        cwd,
        runtimeConfig,
      );
      const { projectId } = resolveScopeContext(ctx);

      const explicitRunFiles = input.flags.run
        ? input.flags.run
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
        : undefined;
      const missingRunFile = explicitRunFiles?.find((rf) => {
        const resolved = isAbsolute(rf) ? rf : join(cwd, rf);
        return !existsSync(resolved);
      });

      const evidencePlan = parseEvidencePlanFile(cwd, input.flags['evidence-plan']);
      const expectedCandidateId = input.flags.candidate?.trim() || evidencePlan.candidateId;
      const evidencePlanError = missingRunFile
        ? `Explicit run evidence file "${missingRunFile}" does not exist.`
        : evidencePlan.error;

      const { stepStatusesByProfile, observedCandidateIds, missingCandidateRunFiles } =
        await aggregateQARuns({
          cwd,
          projectId,
          db: ctx.platform?.documentDatabase,
          historyMaxEntries: workingConfig.historyMaxEntries,
          runFiles: explicitRunFiles,
          expectedCandidateId,
        });

      const baseMat = input.flags.base
        ? materializeGitRevisionForQA(cwd, input.flags.base)
        : null;
      const headMat = input.flags.head
        ? materializeGitRevisionForQA(cwd, input.flags.head)
        : null;

      let currentCases;
      let currentClaims;
      let catalogDiagnostics;
      let claimDiagnostics;
      let releaseClaimDiagnostics;
      let unmappedSurfaces;
      let effectiveConfig = workingConfig;
      let effectivePolicyDigest = workingPolicyDigest;
      let effectiveCatalogDigest: string;
      let effectiveHeadSha: string | null;
      let currentRootDir: string | undefined = cwd;
      let effectiveHasMonorepoBaseline = false;

      if (headMat) {
        effectiveHeadSha = headMat.sha ?? input.flags.head ?? null;
        effectiveConfig = headMat.config ?? workingConfig;
        effectivePolicyDigest = headMat.policyDigest ?? workingPolicyDigest;
        effectiveCatalogDigest = headMat.catalogDigest ?? 'incomplete';
        effectiveHasMonorepoBaseline = headMat.hasMonorepoReleaseBaseline;
        currentCases = headMat.cases;
        currentClaims = headMat.claims;
        catalogDiagnostics = headMat.catalogDiagnostics;
        claimDiagnostics = headMat.claimDiagnostics;
        releaseClaimDiagnostics = headMat.releaseClaimDiagnostics;
        unmappedSurfaces = headMat.unmappedSurfaces;
        currentRootDir = undefined;
      } else {
        const catalogDir = resolveCatalogPath(cwd, workingConfig.casesPath);
        const cleanCasesPath = workingConfig.casesPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const customPathMissing = cleanCasesPath !== 'docs/qa/scenarios' && !existsSync(catalogDir);
        const catalog = parseQACatalog(catalogDir);
        catalogDiagnostics = [
          ...(customPathMissing
            ? [
                {
                  file: workingConfig.casesPath,
                  line: 1,
                  message: `Configured casesPath "${workingConfig.casesPath}" does not exist.`,
                },
              ]
            : []),
          ...catalog.diagnostics.filter(
            (d) => d.message !== 'catalog contains no Markdown case files',
          ),
        ];
        const claims =
          catalog.cases.length > 0
            ? scanQACaseClaims(cwd, catalog.cases)
            : { claims: [], diagnostics: [] };
        const workingBaseline = loadReleaseBaselineEntriesFromRoot(cwd);
        effectiveHasMonorepoBaseline = workingBaseline.present;
        releaseClaimDiagnostics = [
          ...(workingBaseline.diagnostic ? [workingBaseline.diagnostic] : []),
          ...(catalog.cases.length > 0
            ? validateReleaseCaseClaims(catalog.cases, claims.claims, workingBaseline.entries)
            : []),
        ];

        const snapshot = await getOrBuildQAIndexSnapshot({
          cwd,
          runtimeConfig: workingConfig,
          cache: ctx.platform?.cache,
          stepStatusesByProfile,
          forceRefresh: true,
        });
        currentCases = catalog.cases;
        currentClaims = claims.claims;
        claimDiagnostics = claims.diagnostics;
        unmappedSurfaces = snapshot.unmappedSurfaces;
        effectiveCatalogDigest = snapshot.catalogDigest;
        effectiveHeadSha = snapshot.sourceRevision;
      }

      const approvalReceipts = await listAcceptedApprovalReceipts({ ctx });
      const requireEvidence = Boolean(
        input.flags['require-evidence'] ||
          explicitRunFiles ||
          input.flags.profile ||
          expectedCandidateId ||
          input.flags['evidence-plan'],
      );

      const report = evaluateQAVerification({
        cwd,
        baseSha: baseMat ? (baseMat.sha ?? input.flags.base ?? null) : null,
        headSha: effectiveHeadSha,
        ...(baseMat && baseMat.ok
          ? {
              baseCases: baseMat.cases,
              baseClaims: baseMat.claims,
              baseConfig: baseMat.config,
              baseUnmappedSurfaceIds: baseMat.unmappedSurfaceIds,
            }
          : {}),
        ...(baseMat && !baseMat.ok ? { baseMaterializationError: baseMat.error } : {}),
        ...(headMat && !headMat.ok ? { headMaterializationError: headMat.error } : {}),
        currentRootDir,
        currentCases,
        currentClaims,
        catalogDiagnostics,
        claimDiagnostics,
        releaseClaimDiagnostics,
        config: effectiveConfig,
        policyDigest: effectivePolicyDigest,
        catalogDigest: effectiveCatalogDigest,
        unmappedSurfaces,
        approvalReceipts,
        stepStatusesByProfile,
        observedCandidateIds,
        missingCandidateRunFiles,
        expectedCandidateId,
        profileFilter: input.flags.profile?.trim() || undefined,
        requireEvidence,
        evidencePlanProfiles: evidencePlan.profiles,
        evidencePlanError,
        enforceQuarantineOnActiveRelease: !effectiveHasMonorepoBaseline,
      });

      if (!report.ok) {
        const code = report.errorCode ?? QA_ERROR_CODES.GATE_FAILED;
        const hint =
          code === QA_ERROR_CODES.REVIEW_REQUIRED
            ? 'Open a case-change proposal with `kb qa proposal create --case <ID> --reason "..." --json` and accept it in Studio /p/qa?tab=review.'
            : code === QA_ERROR_CODES.APPROVAL_STALE
              ? 'The case diff changed after approval; submit an updated proposal and accept the new revision in Studio.'
              : code === QA_ERROR_CODES.EVIDENCE_INCOMPLETE
                ? 'Supply passing candidate-bound kb.qa-case-run/v3 artifacts for all required release profiles (`local-linux`, `local-macos`, `secured-linux`).'
                : 'Fix the reported product-case or claim issues, then rerun `kb qa verify run --json`.';
        if (!input.flags.json) {
          ctx.ui?.warn?.(`QA verification failed (${code}): ${report.findings.length} finding(s).`);
        }
        return {
          ok: false,
          error: {
            code,
            message: `QA verification failed with ${report.findings.length} finding(s).`,
            hint,
            diagnostics: report.findings.map((finding) => ({
              code: finding.code,
              severity: finding.severity,
              path: finding.path,
              ...(finding.line ? { line: finding.line } : {}),
              message: finding.message,
            })),
          },
        };
      }

      if (!input.flags.json) {
        ctx.ui?.success?.(
          `QA verification passed (${report.protection.currentObligations} protected obligations, +${report.protection.addedObligations} added).`,
        );
      }
      return report;
    },
  },
});
