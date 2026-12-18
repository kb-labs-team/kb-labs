import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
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

// A 404 may also conceal an inaccessible package. The registry enforces write
// access, and the link is checked again after publication before issuing a receipt.
export function parsePackageResponse(status, response) {
  const match = /^HTTP\/[^ ]+ (\d{3})[^\r\n]*\r?\n/.exec(response);
  if (!match) throw new Error('Package API unavailable');
  if (status !== 0 && match[1] === '404') return null;
  if (status !== 0 || match[1] !== '200') throw new Error('Package API failed');
  const parts = response.split(/\r?\n\r?\n/);
  if (parts.length !== 2) throw new Error('Invalid package API response');
  return JSON.parse(parts[1]);
}

export function verifyStagePackages(plan, get, allowMissing = false) {
  const missing = [];
  for (const item of plan) {
    const pkg = get('stage-' + item.name);
    if (pkg === null && allowMissing) { missing.push(item.name); continue; }
    if (pkg?.name !== 'stage-' + item.name || pkg.repository?.full_name !== repository) {
      throw new Error('Stage package is missing or not linked to this repository: ' + item.name);
    }
  }
  return missing;
}

export function verifySourceLabels(plan, run, archives) {
  for (const item of plan) {
    const config = JSON.parse(run('skopeo', ['inspect', '--config', 'oci-archive:' + join(archives, item.name + '.oci.tar')]));
    if (config.config?.Labels?.['org.opencontainers.image.source'] !== 'https://github.com/' + repository) {
      throw new Error('Authenticated image lacks repository source label: ' + item.name);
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
  const get = name => {
    const result = spawnSync('gh', ['api', '--include', `orgs/kb-labs-team/packages/container/${name}`], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return parsePackageResponse(result.status, result.stdout ?? '');
  };
  verifySourceLabels(plan, run, archives);
  verifyStagePackages(plan, get, true);
  copyStageImages(plan, run, archives);
  verifyStagePackages(plan, get);
  writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
