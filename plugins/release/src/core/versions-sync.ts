/**
 * External registry & CI collector for the Release Manager Control Plane.
 *
 * Pulls read-only state from:
 *  - npm dist-tags & publish timestamps (`registry.npmjs.org/@kb-labs%2fcli-bin`)
 *  - GitHub Releases (`gh release list`)
 *  - GitHub Actions release workflow runs (`gh run list`)
 *
 * Merges and persists normalized records via `versions-db.ts`.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ChannelPointerRecord,
  PublishedVersionChannel,
  PublishedVersionRecord,
  ReleaseCiRunRecord,
  VersionsSyncResponse,
} from '../contracts/schema/versions.schema.js';
import {
  upsertChannelPointers,
  upsertCiRuns,
  upsertPublishedVersions,
  type RegistryStoreOptions,
} from './versions-db.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_RELEASE_REPO = 'kb-labs-team/kb-labs' as const;
export const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org' as const;
export const DEFAULT_PLATFORM_PACKAGE = '@kb-labs/cli-bin' as const;

export interface ReleaseRepoConfigLike {
  repository?: string;
  controlPlane?: {
    repository?: string;
    platformPackage?: string;
  };
}

/** Resolve the release GitHub repository from config with backwards-compatible default. */
export function resolveReleaseRepo(config?: ReleaseRepoConfigLike): string {
  const configured = config?.controlPlane?.repository?.trim() || config?.repository?.trim();
  return configured || DEFAULT_RELEASE_REPO;
}

/** Resolve the primary platform package name from config with backwards-compatible default. */
export function resolvePlatformPackage(config?: ReleaseRepoConfigLike): string {
  const configured = config?.controlPlane?.platformPackage?.trim();
  return configured || DEFAULT_PLATFORM_PACKAGE;
}

export const RELEASE_WORKFLOW_FILES = [
  'release-build-candidate.yml',
  'release-deliver-candidate.yml',
  'release-deliver-canary.yml',
  'release-train.yml',
  'release-public-canary.yml',
  'release-promote-stage.yml',
] as const;

export const RELEASE_WORKFLOW_NAMES = new Set<string>([
  'Release — build immutable candidate',
  'Release — deliver immutable candidate',
  'Release — deliver immutable canary',
  'Release train',
  'Release — public registry canary',
  'Release — promote verified RC images to stage',
  'Publish platform images',
  'Publish Studio native macOS',
]);

export type GhExecFn = (args: string[]) => Promise<string>;
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface SyncPublishedVersionsInput {
  repo?: string;
  registryUrl?: string;
  packageName?: string;
  limit?: number;
  fetchFn?: FetchFn;
  execGh?: GhExecFn;
  now?: Date;
}

interface NpmPackument {
  'dist-tags'?: Record<string, string>;
  time?: Record<string, string>;
}

interface GhReleaseRow {
  tagName: string;
  name?: string;
  isPrerelease?: boolean;
  publishedAt?: string;
}

interface GhRunRow {
  databaseId: number;
  workflowName: string;
  status: string;
  conclusion: string | null;
  headSha?: string;
  displayTitle?: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export async function defaultExecGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function inferChannelFromVersion(version: string, distTag?: string): PublishedVersionChannel {
  if (distTag === 'latest') {
    return 'stable';
  }
  if (distTag === 'canary' || version.includes('-canary')) {
    return 'canary';
  }
  if (version.includes('-rc.')) {
    return 'rc';
  }
  if (distTag?.startsWith('candidate-')) {
    return 'candidate';
  }
  return 'stable';
}

function parseVersionFromReleaseTag(tagName: string): string {
  return tagName
    .replace(/^platform-v/, '')
    .replace(/^v/, '')
    .replace(/-binaries$/, '');
}

function extractVersionFromRunTitle(title?: string): {
  version?: string;
  candidateId?: string;
  channel?: PublishedVersionChannel;
} {
  if (!title) {
    return {};
  }
  const candMatch = /^release-candidate-([a-zA-Z0-9._-]+)$/.exec(title.trim());
  if (candMatch) {
    const candidateId = candMatch[1]!;
    const channel: PublishedVersionChannel | undefined = candidateId.includes('canary')
      ? 'canary'
      : candidateId.includes('-rc.')
        ? 'rc'
        : candidateId.includes('stable')
          ? 'stable'
          : 'candidate';
    const verMatch = /([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.]+)?)/.exec(candidateId);
    return {
      candidateId,
      channel,
      ...(verMatch ? { version: verMatch[1] } : {}),
    };
  }
  const verMatch = /([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.]+)?)/.exec(title);
  return verMatch ? { version: verMatch[1] } : {};
}

export async function syncPublishedVersions(
  input: SyncPublishedVersionsInput,
  storeOpts: RegistryStoreOptions,
): Promise<VersionsSyncResponse> {
  const repo = input.repo ?? DEFAULT_RELEASE_REPO;
  const registryUrl = (input.registryUrl ?? DEFAULT_NPM_REGISTRY_URL).replace(/\/+$/, '');
  const packageName = input.packageName ?? DEFAULT_PLATFORM_PACKAGE;
  const limit = input.limit ?? 30;
  const fetchFn: FetchFn = input.fetchFn ?? fetch;
  const execGh: GhExecFn = input.execGh ?? defaultExecGh;
  const syncedAt = (input.now ?? new Date()).toISOString();

  const warnings: string[] = [];
  const versionMap = new Map<string, PublishedVersionRecord>();
  const channelMap = new Map<'stable' | 'canary', ChannelPointerRecord>();
  const runs: ReleaseCiRunRecord[] = [];

  // 1. npm dist-tags & publish timestamps
  try {
    const encodedPkg = encodeURIComponent(packageName);
    const res = await fetchFn(`${registryUrl}/${encodedPkg}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      warnings.push(`npm registry returned HTTP ${res.status} for ${packageName}`);
    } else {
      const packument = (await res.json()) as NpmPackument;
      const distTags = packument['dist-tags'] ?? {};
      const times = packument.time ?? {};

      for (const [tag, ver] of Object.entries(distTags)) {
        const channel = inferChannelFromVersion(ver, tag);
        const publishedAt = times[ver] ?? syncedAt;
        const existing = versionMap.get(ver);
        const preferredTag =
          tag === 'latest' || tag === 'canary'
            ? tag
            : existing?.npmDistTag ?? tag;

        versionMap.set(ver, {
          version: ver,
          channel:
            existing?.channel === 'stable' || tag === 'latest'
              ? 'stable'
              : existing?.channel ?? channel,
          scope: 'platform',
          npmDistTag: preferredTag,
          smokeStatus: existing?.smokeStatus ?? 'unknown',
          publishedAt,
          syncedAt,
          artifacts: { ...(existing?.artifacts ?? {}), npm: true },
        });

        if (tag === 'latest') {
          channelMap.set('stable', {
            channel: 'stable',
            currentVersion: ver,
            npmDistTag: 'latest',
            updatedAt: publishedAt,
            syncedAt,
          });
        } else if (tag === 'canary') {
          channelMap.set('canary', {
            channel: 'canary',
            currentVersion: ver,
            npmDistTag: 'canary',
            updatedAt: publishedAt,
            syncedAt,
          });
        }
      }
    }
  } catch (err) {
    warnings.push(`npm registry sync failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. GitHub Releases (binaries)
  try {
    const raw = await execGh([
      'release',
      'list',
      '-R',
      repo,
      '--limit',
      String(limit),
      '--json',
      'tagName,name,isPrerelease,publishedAt',
    ]);
    const releases = JSON.parse(raw) as GhReleaseRow[];
    for (const rel of releases) {
      const ver = parseVersionFromReleaseTag(rel.tagName);
      if (!ver) {
        continue;
      }
      const existing = versionMap.get(ver);
      const channel: PublishedVersionChannel =
        existing?.channel ?? inferChannelFromVersion(ver);
      const releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(rel.tagName)}`;
      versionMap.set(ver, {
        ...(existing ?? {
          version: ver,
          channel,
          scope: 'platform',
          smokeStatus: 'unknown' as const,
          publishedAt: rel.publishedAt ?? syncedAt,
          syncedAt,
          artifacts: {},
        }),
        githubReleaseTag: rel.tagName,
        githubReleaseUrl: releaseUrl,
        publishedAt: existing?.publishedAt ?? rel.publishedAt ?? syncedAt,
        syncedAt,
        artifacts: { ...(existing?.artifacts ?? {}), binaries: true },
      });

      const stablePtr = channelMap.get('stable');
      if (stablePtr && stablePtr.currentVersion === ver && !stablePtr.binaryTag) {
        stablePtr.binaryTag = rel.tagName;
      }
      const canaryPtr = channelMap.get('canary');
      if (canaryPtr && canaryPtr.currentVersion === ver && !canaryPtr.binaryTag) {
        canaryPtr.binaryTag = rel.tagName;
      }
    }
  } catch (err) {
    warnings.push(`GitHub Releases sync failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. GitHub Actions release workflow runs (queried per workflow so PR CI never crowds them out)
  const seenRunIds = new Set<string>();
  const workflowResults = await Promise.allSettled(
    RELEASE_WORKFLOW_FILES.map((workflowFile) =>
      execGh([
        'run',
        'list',
        '-R',
        repo,
        '--workflow',
        workflowFile,
        '--limit',
        '10',
        '--json',
        'databaseId,workflowName,status,conclusion,headSha,displayTitle,url,createdAt,updatedAt',
      ]).then((raw) => ({ workflowFile, rows: JSON.parse(raw) as GhRunRow[] })),
    ),
  );
  for (const result of workflowResults) {
    if (result.status === 'rejected') {
      const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
      warnings.push(`GitHub Actions runs sync failed: ${msg}`);
      continue;
    }
    for (const row of result.value.rows) {
      const runId = String(row.databaseId);
      if (seenRunIds.has(runId) || !RELEASE_WORKFLOW_NAMES.has(row.workflowName)) {
        continue;
      }
      seenRunIds.add(runId);
      const parsed = extractVersionFromRunTitle(row.displayTitle);
      const runRecord: ReleaseCiRunRecord = {
        runId,
        workflow: row.workflowName,
        ...(parsed.candidateId ? { candidateId: parsed.candidateId } : {}),
        ...(parsed.version ? { version: parsed.version } : {}),
        ...(parsed.channel ? { channel: parsed.channel } : {}),
        ...(row.headSha ? { headSha: row.headSha } : {}),
        status: row.status,
        conclusion: row.conclusion ?? null,
        runUrl: row.url,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      runs.push(runRecord);

      if (parsed.version) {
        const existing = versionMap.get(parsed.version);
        if (existing && !existing.workflowRunId) {
          existing.workflowRunId = runRecord.runId;
          existing.workflowRunUrl = runRecord.runUrl;
          if (!existing.commitSha && runRecord.headSha) {
            existing.commitSha = runRecord.headSha.slice(0, 9);
          }
        }
        if (existing && row.workflowName === 'Release — public registry canary') {
          existing.smokeRunUrl = row.url;
          if (row.status === 'completed') {
            existing.smokeStatus = row.conclusion === 'success' ? 'passed' : 'failed';
          } else {
            existing.smokeStatus = 'pending';
          }
        }
      }
    }
  }

  const versions = Array.from(versionMap.values()).sort((a, b) =>
    a.publishedAt < b.publishedAt ? 1 : -1,
  );
  const channels = Array.from(channelMap.values()).sort((a, b) =>
    a.channel.localeCompare(b.channel),
  );

  const verRes = await upsertPublishedVersions(storeOpts, versions);
  const chanRes = await upsertChannelPointers(storeOpts, channels);
  const runRes = await upsertCiRuns(storeOpts, runs);

  return {
    ok: true,
    syncedAt,
    source: verRes.source,
    versionsSynced: verRes.count,
    channelsSynced: chanRes.count,
    runsSynced: runRes.count,
    warnings,
    versions,
    channels,
  };
}
