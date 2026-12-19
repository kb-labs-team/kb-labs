#!/usr/bin/env node

// The workflow engine owns this transition. CI has already published exact
// candidate bytes and run smoke; this script is the only place that makes a
// release installable by moving npm dist-tags and the binary channel pointer.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformFlowPolicies } from '../../../plugins/release/src/core/platform-flow-policy.mjs';
import { transitionRegistryTags } from './registry-tag-transition.mjs';

const args = process.argv.slice(2);
const value = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const required = name => {
  const result = value(name);
  if (!result) throw new Error(`${name} is required`);
  return result;
};

const candidateRunId = required('--candidate-run-id');
const candidateId = required('--candidate-id');
if (/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId)) {
  throw new Error('RC candidates require a verified isolated release receipt');
}
const flow = required('--flow');
const version = required('--version');
const channel = required('--channel');
const commit = required('--commit');
const expectedDigest = required('--expected-digest');
const repository = value('--repository') ?? process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('--repository or GITHUB_REPOSITORY is required');
if (!['canary', 'stable'].includes(channel)) throw new Error(`unsupported channel: ${channel}`);
const npmTag = channel === 'stable' ? 'latest' : 'canary';
const token = process.env.NPM_TOKEN ?? process.env.NODE_AUTH_TOKEN;
if (!token) throw new Error('NPM_TOKEN or NODE_AUTH_TOKEN is required to promote a release channel');
const flowPolicy = platformFlowPolicies[flow];
if (!flowPolicy) throw new Error(`release flow ${flow} has no candidate delivery policy`);
const deliveryTargetName = flowPolicy.channelDeliveryTargets[channel];
const deliveryTarget = flowPolicy.deliveryTargets[deliveryTargetName];
if (!deliveryTarget) throw new Error(`release flow ${flow} has no declared delivery target for ${channel}`);
const registry = deliveryTarget.registry;

const root = mkdtempSync(join(tmpdir(), 'kb-release-promotion-'));
const bundle = join(root, 'bundle');
const npmrc = join(root, '.npmrc');
const run = (command, commandArgs, options = {}) => execFileSync(command, commandArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isTransientError = error => {
  if (error?.killed === true) return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(error?.code)) return true;
  const text = `${error?.message ?? ''}\n${error?.stderr?.toString?.() ?? ''}\n${error?.stdout?.toString?.() ?? ''}`;
  if (/\b(?:E401|E403|E404|E409|EPUBLISHCONFLICT|ENEEDAUTH)\b|\bHTTP\s+(?:401|403|404)\b/i.test(text)) return false;
  return /\b(?:E429|E500|E502|E503|E504|429|500|502|503|504|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\b|too many requests|bad gateway|service unavailable|gateway timeout|timed?\s*out|connection reset|socket hang up|unexpected eof/i.test(text);
};
const runWithRetry = (command, commandArgs, { maxAttempts = 3, baseDelayMs = 2000, maxDelayMs = 5000, ...options } = {}) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return run(command, commandArgs, { timeout: 30_000, ...options });
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientError(error)) throw error;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      if (delayMs > 0) sleepSync(delayMs);
    }
  }
};

try {
  run('gh', ['run', 'download', candidateRunId, '--repo', repository, '--name', `release-candidate-${candidateId}`, '--dir', bundle]);
  run('pnpm', ['--filter', '@kb-labs/release', 'build:cli']);
  const { verifyCandidateBundle } = await import('../../../plugins/release/dist/shared/candidate-bundle.js');
  const verified = verifyCandidateBundle(bundle, {
    expectedDigest,
    candidateId,
    commit,
    flow,
    version,
  }, { targetKind: deliveryTarget.kind, promotionChannel: channel });
  const artifacts = [...verified.artifacts];
  if (!Array.isArray(artifacts) || artifacts.length === 0) throw new Error('candidate bundle has no staged npm artifacts');
  if (flow === 'platform') {
    const marketplaceBundle = join(root, 'marketplace-candidate');
    run('gh', ['run', 'download', candidateRunId, '--repo', repository, '--name', `marketplace-candidate-${candidateId}`, '--dir', marketplaceBundle]);
    const { readPlatformReleaseConfig } = await import('../../../tools/kb-create/scripts/platform-release-config.mjs');
    const { verifyMarketplaceBundleBinding, verifyMarketplaceCandidateRegistry, marketplacePromotionArtifacts } = await import('../../../tools/kb-create/scripts/deliver-marketplace-candidate.mjs');
    verifyMarketplaceBundleBinding(bundle, marketplaceBundle);
    const releaseConfig = readPlatformReleaseConfig('tools/kb-create/config/platform-release.jsonc');
    const candidate = { id: candidateId, commitSha: commit, runId: candidateRunId, platformVersion: version };
    const marketplace = await verifyMarketplaceCandidateRegistry({
      artifactsDir: marketplaceBundle,
      platformArtifactsDir: join(bundle, 'npm'),
      candidate,
      releaseConfig,
      expectedRegistry: registry,
      allowLoopbackRegistry: deliveryTarget.kind === 'test',
      retryDelayMs: 2000,
      maxAttempts: 8,
    });
    // Exact bytes for every adapter, product plugin, and Marketplace-owned
    // runtime dependency were checked above. Promote only install roots;
    // shared runtime dependencies are installed through package ranges.
    artifacts.splice(0, artifacts.length, ...marketplacePromotionArtifacts(marketplace, artifacts));
  }
  writeFileSync(npmrc, `//${new URL(registry).host}/:_authToken=${token}\nregistry=${registry}\n`);
  const npmEnv = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc };
  transitionRegistryTags({
    artifacts,
    registry,
    tag: npmTag,
    env: npmEnv,
    runNpm: (npmArgs, env) => runWithRetry('npm', npmArgs, { env, timeout: 30_000, maxAttempts: 4 }),
  });

  if (flow === 'platform') promoteBinaryChannel(bundle, { repository, channel, candidateId, version });
  console.log(`::kb-output::${JSON.stringify({ candidateId, flow, version, channel, npmTag, promoted: true })}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}

function promoteBinaryChannel(bundleDir, { repository, channel, candidateId, version }) {
  const indexDigest = createHash('sha256').update(readFileSync(join(bundleDir, 'release-index.json'))).digest('hex');
  const pointer = join(bundleDir, 'channel.json');
  const tag = `v${version}-binaries`;
  writeFileSync(pointer, `${JSON.stringify({ schema: 2, channel, tag, candidateId, indexDigest }, null, 2)}\n`);
  runWithRetry('gh', ['release', 'view', tag, '--repo', repository], { timeout: 30_000 });
  const channelRelease = `binaries-${channel}`;
  const viewResult = spawnSync('gh', ['release', 'view', channelRelease, '--repo', repository], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (viewResult.status === 0 && !viewResult.error) {
    runWithRetry('gh', ['release', 'upload', channelRelease, pointer, '--repo', repository, '--clobber'], { timeout: 30_000 });
  } else if (/release not found/i.test(viewResult.stderr ?? '')) {
    runWithRetry('gh', ['release', 'create', channelRelease, pointer, '--repo', repository, '--title', `KB Labs binaries ${channel} channel`, '--notes', 'Managed by the release workflow engine after verified candidate smoke.'], { timeout: 30_000 });
  } else {
    const detail = (viewResult.stderr ?? viewResult.error?.message ?? '').trim();
    throw new Error(`failed to inspect binary channel release ${channelRelease}: ${detail || `exit ${viewResult.status ?? 'unknown'}`}`);
  }
}
