import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from '../../../tools/release/create-image-manifest.mjs';

const repository = 'kb-labs-team/kb-labs';
const sha = /^[a-f0-9]{64}$/;
const id = /^[1-9][0-9]*$/;

export function stagePlan(evidence, runId) {
  if (!/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(evidence?.candidateId ?? '') ||
      !id.test(runId ?? '') || !evidence.images || Object.keys(evidence.images).length !== IMAGE_NAMES.length) {
    throw new Error('Invalid stage promotion identity');
  }
  return IMAGE_NAMES.map(name => {
    const source = evidence.images[name];
    const prefix = `ghcr.io/kb-labs-team/${name}@`;
    if (typeof source !== 'string' || !source.startsWith(prefix) || !/^sha256:[a-f0-9]{64}$/.test(source.slice(prefix.length))) {
      throw new Error('Invalid source image: ' + name);
    }
    const digest = source.slice(prefix.length);
    return { name, source, destination: `ghcr.io/kb-labs-team/stage-${name}:${evidence.candidateId}-${runId}`,
      stageImage: `ghcr.io/kb-labs-team/stage-${name}@${digest}`, digest };
  });
}

export function copyStageImages(plan, run, archiveDir) {
  for (const item of plan) {
    run('skopeo', ['copy', '--all', '--preserve-digests', `oci-archive:${join(archiveDir ?? '', item.name + '.oci.tar')}`, 'docker://' + item.destination]);
    const raw = run('skopeo', ['inspect', '--raw', 'docker://' + item.stageImage]);
    if ('sha256:' + createHash('sha256').update(raw).digest('hex') !== item.digest) throw new Error('Stage digest mismatch: ' + item.name);
  }
}

export function stageReceipt(evidence, runId, plan, workflowSha) {
  if (!id.test(evidence.runId ?? '') || !id.test(runId ?? '') || !/^[a-f0-9]{40}$/.test(workflowSha ?? '') ||
      !/^[a-f0-9]{40}$/.test(evidence.commit ?? '') || !sha.test(evidence.bundleDigest ?? '') || !sha.test(evidence.indexDigest ?? '') ||
      evidence.version !== /^platform-(\d+\.\d+\.\d+)-rc\.[1-9]\d*$/.exec(evidence.candidateId ?? '')?.[1] ||
      ![evidence.sourceRecordArtifactId, evidence.artifactId, evidence.marketplaceArtifactId, evidence.ociArtifactId,
        evidence.smokeArtifactId].every(value => id.test(value ?? '')) ||
      ![evidence.sourceRecordArchiveDigest, evidence.archiveDigest, evidence.marketplaceArchiveDigest,
        evidence.ociArchiveDigest, evidence.smokeArchiveDigest].every(value => sha.test(value ?? ''))) {
    throw new Error('Incomplete authenticated stage evidence');
  }
  const { candidateId, commit, version, bundleDigest, indexDigest, images, artifactId, archiveDigest,
    marketplaceArtifactId, marketplaceArchiveDigest, ociArtifactId, ociArchiveDigest, smokeArtifactId, smokeArchiveDigest,
    sourceRecordArtifactId, sourceRecordArchiveDigest } = evidence;
  return { schema: 1, repository, workflowSha, runId, attempt: 1, candidateId, commit, version, candidateRunId: evidence.runId,
    bundleDigest, indexDigest, images, stageImages: Object.fromEntries(plan.map(item => [item.name, item.stageImage])),
    sourceRecordArtifactId, sourceRecordArchiveDigest, candidateArtifactId: artifactId, candidateArchiveDigest: archiveDigest,
    marketplaceArtifactId, marketplaceArchiveDigest, ociArtifactId, ociArchiveDigest, smokeArtifactId, smokeArchiveDigest };
}

// Check every package exists and is linked to this repository before any writes.
// The registry copy additionally enforces the token's write grant.
export function verifyStagePackages(plan, get) {
  for (const item of plan) {
    const pkg = get('stage-' + item.name);
    if (pkg?.name !== 'stage-' + item.name || pkg.repository?.full_name !== repository) {
      throw new Error('Stage package is missing or not linked to this repository: ' + item.name);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [evidencePath, archives, output] = process.argv.slice(2);
  if (!evidencePath || !archives || !output || process.env.GITHUB_REPOSITORY !== repository ||
      process.env.GITHUB_REF !== 'refs/heads/master' || process.env.GITHUB_RUN_ATTEMPT !== '1') throw new Error('Trusted stage workflow required');
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  const run = (cmd, args) => execFileSync(cmd, args, { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const plan = stagePlan(evidence, process.env.GITHUB_RUN_ID);
  const receipt = stageReceipt(evidence, process.env.GITHUB_RUN_ID, plan, process.env.GITHUB_SHA);
  verifyStagePackages(plan, name => JSON.parse(run('gh', ['api', `orgs/kb-labs-team/packages/container/${name}`])));
  copyStageImages(plan, run, archives);
  writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
