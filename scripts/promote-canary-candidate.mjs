import { verifyCandidateBundle } from '../plugins/release/dist/shared/candidate-bundle.js';
import { platformFlowPolicies } from '../plugins/release/src/core/platform-flow-policy.mjs';
import { transitionRegistryTags } from '../.kb/workflows/scripts/registry-tag-transition.mjs';
import { readPlatformReleaseConfig } from '../tools/kb-create/scripts/platform-release-config.mjs';
import {
  marketplacePromotionArtifacts,
  verifyMarketplaceBundleBinding,
  verifyMarketplaceCandidateRegistry,
  verifyPlatformCandidateRegistry,
} from '../tools/kb-create/scripts/deliver-marketplace-candidate.mjs';

const [bundleDir, artifactsDir, expectedDigest] = process.argv.slice(2);
const { CANDIDATE_ID: candidateId, COMMIT_SHA: commit, FLOW: flow, VERSION: version, RUN_ID: runId } = process.env;
if (/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId ?? '')) {
  throw new Error('RC candidates require a verified isolated release receipt');
}

const target = platformFlowPolicies.platform.deliveryTargets.canary;

try {
  if (!bundleDir || !artifactsDir || !expectedDigest || !candidateId || !commit || flow !== 'platform' || !version || !runId) {
    throw new Error('Canary activation requires the platform bundle, Marketplace artifact, and same-run candidate identity');
  }
  const platform = verifyCandidateBundle(bundleDir, { expectedDigest, candidateId, commit, flow, version }, {
    targetKind: target.kind,
    promotionChannel: 'canary',
  });
  if (platform.provenance.workflowRunId !== runId) {
    throw new Error('Canary candidate bundle was produced by a different workflow run');
  }
  verifyMarketplaceBundleBinding(bundleDir, artifactsDir);
  const marketplace = await verifyMarketplaceCandidateRegistry({
    artifactsDir,
    platformArtifactsDir: platform.artifactsDir,
    candidate: { id: candidateId, commitSha: commit, runId, platformVersion: version },
    releaseConfig: readPlatformReleaseConfig('tools/kb-create/config/platform-release.jsonc'),
    expectedRegistry: target.registry,
    allowCanaryRegistry: true,
  });
  await verifyPlatformCandidateRegistry({ candidate: platform, registry: new URL(target.registry) });
  transitionRegistryTags({
    artifacts: marketplacePromotionArtifacts(marketplace, platform.artifacts),
    registry: target.registry,
    tag: 'canary',
    env: process.env,
    requireVisible: true,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
