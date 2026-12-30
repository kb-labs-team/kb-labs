import type { QACase, QACaseClaim, QAPluginConfig } from '../../contracts/index.js';
import { defaultQAConfig } from '../../contracts/index.js';
import { resolveClaimTrust } from './claims.js';

const DEFAULT_OPERATING_SYSTEMS = ['macos', 'linux'] as const;

/**
 * Build a source-backed v2 inventory of case obligations, required Release 1 profiles,
 * declared test claims, and trusted (non-quarantined) claim ownership.
 * Claims describe test ownership only; they do not prove a run or profile.
 */
export function buildQACaseEvidenceInventory(
  cases: QACase[],
  claims: QACaseClaim[],
  config?: Partial<QAPluginConfig> | null,
) {
  const profiles = config?.profiles ?? defaultQAConfig.profiles;
  const executionModels = config?.executionModels ?? defaultQAConfig.executionModels;
  const requiredProfileEntries = Object.entries(profiles).filter(([, entry]) => entry.required);
  const requiredProfiles = requiredProfileEntries.map(([profileId]) => profileId);
  const requiredModes = [...new Set(requiredProfileEntries.map(([, entry]) => entry.mode))];
  const requiredOperatingSystems = DEFAULT_OPERATING_SYSTEMS.filter((os) =>
    requiredProfileEntries.some(([, entry]) => entry.os === os),
  );

  const steps = cases.flatMap((testCase) =>
    testCase.steps.map((step) => {
      const stepClaims = claims.filter((claim) => claim.stepId === step.id);
      const trustedClaims = stepClaims.filter((claim) => resolveClaimTrust(claim) === 'trusted');
      const hasJourneyOrE2EClaim = stepClaims.some(
        (claim) => claim.kind === 'journey' || claim.kind === 'e2e',
      );
      const hasTrustedJourneyOrE2EClaim = trustedClaims.some(
        (claim) => claim.kind === 'journey' || claim.kind === 'e2e',
      );
      const applicableProfiles = requiredProfileEntries
        .filter(([, entry]) => testCase.modes.includes(entry.mode))
        .map(([profileId]) => profileId);

      const ownership =
        stepClaims.length === 0
          ? ('UNCLAIMED' as const)
          : testCase.release && !hasJourneyOrE2EClaim
            ? ('UNIT_ONLY' as const)
            : ('CLAIMED' as const);

      const trustedOwnership =
        stepClaims.length === 0
          ? ('UNCLAIMED' as const)
          : trustedClaims.length === 0
            ? ('UNTRUSTED_ONLY' as const)
            : testCase.release && !hasTrustedJourneyOrE2EClaim
              ? ('UNIT_ONLY' as const)
              : ('CLAIMED' as const);

      return {
        caseId: testCase.id,
        title: testCase.title,
        status: testCase.status,
        release: testCase.release,
        ...(testCase.scope ? { scope: testCase.scope } : {}),
        stepId: step.id,
        action: step.action,
        expected: step.expected,
        modes: testCase.modes,
        surfaces: testCase.surfaces,
        requiredProfiles: testCase.release ? applicableProfiles : [],
        claims: stepClaims,
        ownership,
        declaredOwnership: ownership,
        trustedOwnership,
        profileDeclarations: {
          operatingSystem: 'UNDECLARED' as const,
          runtime: 'UNDECLARED' as const,
          executionModel: step.executionModels?.length ? ('DECLARED' as const) : ('UNDECLARED' as const),
          requestAndConfigProvenance: 'UNDECLARED' as const,
          candidateArtifactIdentity: 'UNDECLARED' as const,
        },
        profileExpectations: {
          executionModel: {
            required: step.executionModels ?? [],
            evaluation: 'NOT EVALUATED' as const,
          },
        },
      };
    }),
  );

  const activeReleaseSteps = steps.filter((step) => step.status === 'active' && step.release);
  const stepsWithExecutionModelDeclaration = steps.filter(
    (step) => step.profileDeclarations.executionModel === 'DECLARED',
  ).length;
  const declaredProfileDimensions =
    steps.length > 0 && stepsWithExecutionModelDeclaration === steps.length
      ? ['executionModel']
      : [];
  const partiallyDeclaredProfileDimensions =
    stepsWithExecutionModelDeclaration > 0 && stepsWithExecutionModelDeclaration < steps.length
      ? ['executionModel']
      : [];
  const missingProfileDimensions = [
    'operatingSystem',
    'runtime',
    'requestAndConfigProvenance',
    'candidateArtifactIdentity',
    ...(stepsWithExecutionModelDeclaration === 0 ? ['executionModel'] : []),
  ];

  return {
    schema: 'kb.qa-case-evidence-inventory/v2' as const,
    policy: {
      release1: {
        requiredModes,
        requiredProfiles,
        requiredOperatingSystems,
        executionModels: [...executionModels],
        executionModelApplicability: 'only-where-relevant' as const,
      },
      sourceDeclarations: {
        caseFields: ['status', 'release', 'scope', 'covers', 'modes', 'surfaces'],
        stepProfileFields: ['executionModels'],
        declaredProfileDimensions,
        partiallyDeclaredProfileDimensions,
        missingProfileDimensions,
      },
    },
    totals: {
      cases: cases.length,
      steps: steps.length,
      activeReleaseSteps: activeReleaseSteps.length,
      activeReleaseStepsWithoutClaims: activeReleaseSteps.filter(
        (step) => step.ownership === 'UNCLAIMED',
      ).length,
      activeReleaseStepsWithoutJourneyOrE2EClaim: activeReleaseSteps.filter(
        (step) => !step.claims.some((claim) => claim.kind === 'journey' || claim.kind === 'e2e'),
      ).length,
      activeReleaseStepsWithQuarantinedOnlyClaims: activeReleaseSteps.filter(
        (step) => step.trustedOwnership === 'UNTRUSTED_ONLY',
      ).length,
    },
    steps,
  };
}
