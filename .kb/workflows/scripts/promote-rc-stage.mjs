import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from '../../../tools/release/create-image-manifest.mjs';

const repository = 'kb-labs-team/kb-labs';
const sha = /^[a-f0-9]{64}$/;
const id = /^[1-9][0-9]*$/;
const SKOPEO_COPY_TIMEOUT_MS = 300_000;
const SKOPEO_INSPECT_TIMEOUT_MS = 30_000;
const GH_API_TIMEOUT_MS = 30_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sanitizeSnippet(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 200);
}

function isTransientError(error) {
  if (error?.killed === true) return true;
  const code = error?.code ?? '';
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(code)) return true;
  const message = `${error?.message ?? ''} ${error?.stderr?.toString?.() ?? ''}`;
  if (/\bHTTP\s+(?:401|403|404)\b/i.test(message)) return false;
  return /\b(?:429|5\d{2})\b|too many requests|bad gateway|service unavailable|gateway timeout|timed?\s*out|connection reset|temporary failure|tls handshake timeout|unexpected eof|Package API unavailable/i.test(message);
}

function withTransientRetry(fn, { maxAttempts = 3, baseDelayMs = 2000, maxDelayMs = 5000, sleep = sleepSync, shouldRetry = isTransientError } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error)) throw error;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      if (delayMs > 0) sleep(delayMs);
    }
  }
}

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

export function copyStageImages(plan, run, archiveDir, options = {}) {
  const retryOptions = { maxAttempts: 3, baseDelayMs: 2000, maxDelayMs: 5000, sleep: sleepSync, ...options };
  for (const item of plan) {
    withTransientRetry(
      () => run('skopeo', ['copy', '--all', '--preserve-digests', `oci-archive:${join(archiveDir ?? '', item.name + '.oci.tar')}`, 'docker://' + item.destination], { timeout: SKOPEO_COPY_TIMEOUT_MS }),
      retryOptions,
    );
    const raw = withTransientRetry(
      () => run('skopeo', ['inspect', '--raw', 'docker://' + item.stageImage], { timeout: SKOPEO_INSPECT_TIMEOUT_MS }),
      retryOptions,
    );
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
export function parsePackageResponse(status, response, stderr = '') {
  const snippet = sanitizeSnippet(stderr);
  const suffix = snippet ? `: ${snippet}` : '';
  let remainder = typeof response === 'string' ? response : '';
  let statusCode = null;
  while (/^HTTP\/[^ ]+ (\d{3})[^\r\n]*/.test(remainder)) {
    const separator = /\r?\n\r?\n/.exec(remainder);
    if (!separator) throw new Error(`Invalid package API response${suffix}`);
    const headerBlock = remainder.slice(0, separator.index);
    const match = /^HTTP\/[^ ]+ (\d{3})[^\r\n]*/.exec(headerBlock);
    statusCode = match[1];
    remainder = remainder.slice(separator.index + separator[0].length);
    const nextIsHeaders = /^HTTP\/[^ ]+ \d{3}[^\r\n]*(?:\r?\n|$)/.test(remainder);
    if (!nextIsHeaders) break;
  }
  if (!statusCode) throw new Error(`Package API unavailable${suffix}`);
  if (status !== 0 && statusCode === '404') return null;
  if (status !== 0 || statusCode !== '200') throw new Error(`Package API failed (HTTP ${statusCode})${suffix}`);
  return JSON.parse(remainder);
}

export function verifyStagePackages(plan, get, allowMissing = false, options = {}) {
  const maxAttempts = !allowMissing && options.maxAttempts ? options.maxAttempts : 1;
  const baseDelayMs = options.baseDelayMs ?? 2000;
  const maxDelayMs = options.maxDelayMs ?? 5000;
  const sleep = options.sleep ?? sleepSync;
  const missing = [];
  for (const item of plan) {
    for (let attempt = 1; ; attempt += 1) {
      let pkg;
      try {
        pkg = get('stage-' + item.name);
      } catch (error) {
        if (allowMissing || attempt >= maxAttempts || !isTransientError(error)) throw error;
        const delayMs = Math.min(maxDelayMs, baseDelayMs + (attempt - 1) * 1000);
        if (delayMs > 0) sleep(delayMs);
        continue;
      }
      if (pkg === null && allowMissing) { missing.push(item.name); break; }
      const linkedRepo = pkg?.repository?.full_name;
      if (pkg?.name === 'stage-' + item.name && linkedRepo === repository) break;
      const retryableLag = !allowMissing && (pkg === null || !linkedRepo);
      if (!retryableLag || attempt >= maxAttempts) {
        throw new Error('Stage package is missing or not linked to this repository: ' + item.name);
      }
      const delayMs = Math.min(maxDelayMs, baseDelayMs + (attempt - 1) * 1000);
      if (delayMs > 0) sleep(delayMs);
    }
  }
  return missing;
}

export function verifySourceLabels(plan, run, archives) {
  for (const item of plan) {
    const config = JSON.parse(run('skopeo', ['inspect', '--config', 'oci-archive:' + join(archives, item.name + '.oci.tar')], { timeout: SKOPEO_INSPECT_TIMEOUT_MS }));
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
  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  const plan = stagePlan(evidence, process.env.GITHUB_RUN_ID);
  const receipt = stageReceipt(evidence, process.env.GITHUB_RUN_ID, plan, process.env.GITHUB_SHA);
  const get = name => {
    const result = spawnSync('gh', ['api', '--include', `orgs/kb-labs-team/packages/container/${name}`], { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: GH_API_TIMEOUT_MS });
    return parsePackageResponse(result.status, result.stdout ?? '', result.stderr ?? (result.error?.message ?? ''));
  };
  verifySourceLabels(plan, run, archives);
  verifyStagePackages(plan, get, true);
  copyStageImages(plan, run, archives);
  verifyStagePackages(plan, get, false, { maxAttempts: 6, baseDelayMs: 2000, maxDelayMs: 5000 });
  writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
