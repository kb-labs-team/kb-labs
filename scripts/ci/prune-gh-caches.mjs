#!/usr/bin/env node
// Prune stale GitHub Actions caches to keep repository cache usage under the
// 5.0 GB SLO target (GitHub's hard cap is 10 GB, where evictions cause cold
// 12-minute workspace builds).
//
// Usage:
//   node scripts/ci/prune-gh-caches.mjs --repo <owner/repo> [--dry-run]

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const HOUR_MS = 3_600_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 15_000;

function timestampMs(cache, preferredField = 'created_at') {
  const raw = cache?.[preferredField] || cache?.created_at || cache?.last_accessed_at;
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pure cache pruning planner.
 * Rules:
 *   1. Keep newest `keepMasterCas` `devkit-cas-*-trusted-master-build-only-v1-*` caches by created_at.
 *   2. Delete `devkit-cas-*` caches for `-pr-affected-` or `refs/heads/gh-readonly-queue/*`
 *      older than `maxStalePrCasAgeHours`.
 *   3. Keep newest `keepGoCaches` `setup-go-*` caches by last_accessed_at (fallback created_at).
 */
export function selectCachesToPrune(
  caches,
  {
    nowMs = Date.now(),
    keepMasterCas = 2,
    keepGoCaches = 6,
    maxStalePrCasAgeHours = 2,
  } = {},
) {
  const list = Array.isArray(caches) ? caches : [];
  const selected = new Map();
  const mark = (cache, reason) => {
    if (!cache || cache.id === undefined || selected.has(cache.id)) return;
    selected.set(cache.id, {
      id: cache.id,
      key: cache.key ?? '',
      ref: cache.ref ?? '',
      sizeInBytes: Number(cache.size_in_bytes ?? 0),
      reason,
    });
  };

  // Rule 1: keep newest N trusted master CAS seeds.
  const masterSeeds = list
    .filter((c) => /^devkit-cas-.*-trusted-master-build-only-v1-/.test(c?.key ?? ''))
    .sort((a, b) => timestampMs(b, 'created_at') - timestampMs(a, 'created_at'));
  for (const cache of masterSeeds.slice(Math.max(0, keepMasterCas))) {
    mark(cache, 'old-master-cas-seed');
  }

  // Rule 2: prune stale PR-affected and merge-queue devkit CAS caches.
  const staleCutoffMs = nowMs - Math.max(0, maxStalePrCasAgeHours) * HOUR_MS;
  for (const cache of list) {
    const key = cache?.key ?? '';
    const ref = cache?.ref ?? '';
    if (!key.startsWith('devkit-cas-')) continue;
    const isPrOrQueue =
      key.includes('-pr-affected-') || ref.startsWith('refs/heads/gh-readonly-queue/');
    if (!isPrOrQueue) continue;
    const lastTs = Math.max(
      timestampMs(cache, 'last_accessed_at'),
      timestampMs(cache, 'created_at'),
    );
    if (lastTs > 0 && lastTs < staleCutoffMs) {
      mark(cache, 'stale-pr-or-queue-cas');
    }
  }

  // Rule 3: keep newest N setup-go caches by last access time.
  const goCaches = list
    .filter((c) => (c?.key ?? '').startsWith('setup-go-'))
    .sort((a, b) => timestampMs(b, 'last_accessed_at') - timestampMs(a, 'last_accessed_at'));
  for (const cache of goCaches.slice(Math.max(0, keepGoCaches))) {
    mark(cache, 'old-setup-go-cache');
  }

  return [...selected.values()];
}

async function fetchWithRetry(url, init, options = {}) {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1000);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl = options.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      await sleepImpl(Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS));
      continue;
    }
    if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxAttempts) {
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      const delayMs =
        Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS)
          : Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      await sleepImpl(delayMs);
      continue;
    }
    return res;
  }
}

export async function pruneGitHubCaches({
  repo,
  token,
  apiBase = 'https://api.github.com',
  dryRun = false,
  nowMs = Date.now(),
  keepMasterCas = 2,
  keepGoCaches = 6,
  maxStalePrCasAgeHours = 2,
  fetchImpl = globalThis.fetch,
  sleepImpl,
} = {}) {
  if (!repo) throw new Error('repo is required');
  if (!token) throw new Error('GITHUB_TOKEN is required');

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kb-labs-prune-gh-caches',
  };
  const base = apiBase.replace(/\/+$/, '');
  const caches = [];

  for (let page = 1; page <= 20; page += 1) {
    const res = await fetchWithRetry(
      `${base}/repos/${repo}/actions/caches?per_page=100&page=${page}`,
      { headers },
      { fetchImpl, sleepImpl },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GET actions/caches failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const payload = await res.json();
    const pageItems = Array.isArray(payload?.actions_caches) ? payload.actions_caches : [];
    caches.push(...pageItems);
    if (pageItems.length < 100) break;
  }

  const plan = selectCachesToPrune(caches, {
    nowMs,
    keepMasterCas,
    keepGoCaches,
    maxStalePrCasAgeHours,
  });

  const deleted = [];
  let alreadyEvicted = 0;
  if (!dryRun) {
    for (const item of plan) {
      const res = await fetchWithRetry(
        `${base}/repos/${repo}/actions/caches/${encodeURIComponent(String(item.id))}`,
        { method: 'DELETE', headers },
        { fetchImpl, sleepImpl },
      );
      if (res.status === 404) {
        alreadyEvicted += 1;
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`DELETE actions/caches/${item.id} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      deleted.push(item);
    }
  }

  const plannedBytes = plan.reduce((sum, item) => sum + item.sizeInBytes, 0);
  const deletedBytes = deleted.reduce((sum, item) => sum + item.sizeInBytes, 0);
  return {
    scanned: caches.length,
    planned: plan.length,
    plannedMb: Math.round(plannedBytes / 1_000_000),
    deleted: deleted.length,
    deletedMb: Math.round(deletedBytes / 1_000_000),
    alreadyEvicted,
    dryRun,
    items: plan,
  };
}

function parseArgs(argv) {
  const args = { repo: '', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo') {
      args.repo = argv[i + 1] ?? '';
      i += 1;
    } else if (argv[i] === '--dry-run') {
      args.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { repo, dryRun } = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  const result = await pruneGitHubCaches({ repo, token, apiBase, dryRun });
  console.log(
    JSON.stringify({
      scanned: result.scanned,
      planned: result.planned,
      plannedMb: result.plannedMb,
      deleted: result.deleted,
      deletedMb: result.deletedMb,
      alreadyEvicted: result.alreadyEvicted,
      dryRun: result.dryRun,
    }),
  );
}
