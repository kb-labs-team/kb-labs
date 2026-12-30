import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { platformFlowPolicies } from '../plugins/release/src/core/platform-flow-policy.mjs';
import { readPlatformReleaseConfig } from '../tools/kb-create/scripts/platform-release-config.mjs';
import {
  marketplacePromotionArtifacts,
  verifyMarketplaceBundleBinding,
  verifyMarketplaceCandidateRegistry,
  verifyPlatformCandidateRegistry,
} from '../tools/kb-create/scripts/deliver-marketplace-candidate.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_TAG_CONCURRENCY = 8;
const MAX_TRANSIENT_RETRIES = 4;
const RETRYABLE_NPM_PATTERN = /\bE429\b|\b429\b|Too Many Requests|\bE5\d\d\b|\bHTTP\s+5\d\d\b|\bstatus(?:\s+code)?\s*[:=]?\s*5\d\d\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|socket hang up|network timeout/i;
const FAIL_CLOSED_NPM_PATTERN = /\bE4(?:0[0-8]|1\d|2[0-8])\b|\bEINTEGRITY\b|\bHTTP\s+4(?:0[0-8]|1\d|2[0-8])\b/i;

function isRetryableNpmError(error) {
  const text = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
  if (FAIL_CLOSED_NPM_PATTERN.test(text)) return false;
  return RETRYABLE_NPM_PATTERN.test(text);
}

async function runNpmAsync(args, env) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('npm', args, {
        encoding: 'utf8',
        env,
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (error) {
      lastError = error;
      if (!isRetryableNpmError(error) || attempt >= MAX_TRANSIENT_RETRIES) {
        throw error;
      }
      const base = Math.min(30_000, 1_500 * (2 ** attempt));
      const delayMs = Math.round(base * (0.8 + Math.random() * 0.4));
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

async function mapWithConcurrency(items, concurrency, fn, shouldStop) {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || DEFAULT_TAG_CONCURRENCY, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      if (firstError !== undefined || shouldStop?.()) return;
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (error) {
        if (firstError === undefined) firstError = error;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
  return results;
}

/**
 * Move an already-verified package set to a registry dist-tag with bounded
 * concurrency, retry on 429/5xx/transient errors, and best-effort rollback.
 * Strict fail-closed semantics apply to 4xx (except 429) and integrity errors.
 */
export async function transitionRegistryTagsParallel({
  artifacts,
  registry,
  tag,
  env,
  concurrency = DEFAULT_TAG_CONCURRENCY,
  runNpm = runNpmAsync,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  warn = console.warn,
  requireVisible = false,
}) {
  const distTags = async packageName => JSON.parse(
    (await runNpm(['view', packageName, 'dist-tags', '--json', '--registry', registry], env)) || '{}',
  );

  // Snapshot all prior tags before mutating any package tag.
  const previous = new Map();
  await mapWithConcurrency(artifacts, concurrency, async artifact => {
    previous.set(artifact.name, await distTags(artifact.name));
  });

  const pending = artifacts.filter(artifact => previous.get(artifact.name)?.[tag] !== artifact.version);
  const moved = [];
  let aborted = false;

  try {
    await mapWithConcurrency(pending, concurrency, async artifact => {
      try {
        await runNpm(['dist-tag', 'add', `${artifact.name}@${artifact.version}`, tag, '--registry', registry], env);
      } catch (error) {
        // Fail closed immediately on non-retryable 4xx / integrity errors (except E409).
        const text = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
        if (FAIL_CLOSED_NPM_PATTERN.test(text) && !/\bE409\b/.test(text)) {
          aborted = true;
          throw error;
        }
        // A lost response can make npm report E409 after the write landed.
        let landed = false;
        for (let attempt = 0; attempt < 5 && !landed; attempt += 1) {
          if (attempt > 0) await sleep(2000);
          try {
            landed = (await distTags(artifact.name))[tag] === artifact.version;
          } catch {
            // Keep polling within the bounded readback budget.
          }
        }
        if (!landed) {
          aborted = true;
          throw error;
        }
      }

      moved.push(artifact.name);

      let tags = {};
      let visible = false;
      for (let attempt = 0; attempt < 5 && !visible; attempt += 1) {
        if (attempt > 0) await sleep(2000);
        tags = await distTags(artifact.name);
        visible = tags[tag] === artifact.version;
      }
      if (!visible) {
        const message = `${artifact.name}@${tag} not yet visible as ${artifact.version} (saw ${tags[tag] ?? '<missing>'})`;
        if (requireVisible) {
          aborted = true;
          throw new Error(message);
        }
        warn(`warning: ${message} — npm dist-tag add reported success; this is registry replication lag, not a failed write.`);
      }
    }, () => aborted);
  } catch (error) {
    await rollbackRegistryTagsParallel(moved, previous, tag, registry, env, runNpm, concurrency);
    throw error;
  }

  return { moved };
}

async function rollbackRegistryTagsParallel(packages, previous, tag, registry, env, runNpm, concurrency) {
  const ordered = [...packages].reverse();
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || DEFAULT_TAG_CONCURRENCY, ordered.length));
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= ordered.length) return;
      const packageName = ordered[idx];
      try {
        const prior = previous.get(packageName)?.[tag];
        if (prior) {
          await runNpm(['dist-tag', 'add', `${packageName}@${prior}`, tag, '--registry', registry], env);
        } else {
          await runNpm(['dist-tag', 'rm', packageName, tag, '--registry', registry], env);
        }
      } catch { /* best effort; the workflow failure preserves the evidence */ }
    }
  });
  await Promise.all(workers);
}

async function main() {
  const [bundleDir, artifactsDir, expectedDigest] = process.argv.slice(2);
  const { CANDIDATE_ID: candidateId, COMMIT_SHA: commit, FLOW: flow, VERSION: version, RUN_ID: runId } = process.env;
  if (/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId ?? '')) {
    throw new Error('RC candidates require a verified isolated release receipt');
  }

  const target = platformFlowPolicies.platform.deliveryTargets.canary;

  if (!bundleDir || !artifactsDir || !expectedDigest || !candidateId || !commit || flow !== 'platform' || !version || !runId) {
    throw new Error('Canary activation requires the platform bundle, Marketplace artifact, and same-run candidate identity');
  }
  const { verifyCandidateBundle } = await import('../plugins/release/dist/shared/candidate-bundle.js');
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
  await transitionRegistryTagsParallel({
    artifacts: marketplacePromotionArtifacts(marketplace, platform.artifacts),
    registry: target.registry,
    tag: 'canary',
    env: process.env,
    concurrency: DEFAULT_TAG_CONCURRENCY,
    requireVisible: true,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
