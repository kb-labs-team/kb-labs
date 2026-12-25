/**
 * Resolve a meaningful current version for a release scope.
 *
 * Monorepo umbrella root `package.json` files commonly carry placeholder
 * versions (`0.0.1` / `0.0.0`) with `private: true`. For those scopes, fall
 * back to synced channel pointers, published versions, or the latest git tag.
 */

import { listChannelPointers, listPublishedVersions } from '../../core/versions-db.js';

export function isPlaceholderVersion(version: string | undefined, isPrivate?: boolean): boolean {
  if (!version) {
    return true;
  }
  const normalized = version.trim().replace(/^v/, '');
  if (!normalized || normalized === '0.0.0') {
    return true;
  }
  return Boolean(isPrivate && normalized === '0.0.1');
}

export function stripVersionPrefix(version: string | undefined): string | undefined {
  if (!version) {
    return undefined;
  }
  const normalized = version.trim().replace(/^v/, '');
  return normalized || undefined;
}

export async function resolveScopeCurrentVersion(input: {
  repoRoot: string;
  scope: string;
  packageVersion?: string;
  isPrivate?: boolean;
  lastTag?: string;
}): Promise<string | undefined> {
  const isRoot = input.scope === 'root';
  const treatAsPlaceholder = isPlaceholderVersion(input.packageVersion, isRoot || input.isPrivate);

  if (!treatAsPlaceholder) {
    return stripVersionPrefix(input.packageVersion);
  }

  try {
    const [chanRes, verRes] = await Promise.all([
      listChannelPointers({ repoRoot: input.repoRoot }),
      listPublishedVersions({ repoRoot: input.repoRoot }, { limit: 10 }),
    ]);

    const stablePointer = chanRes.pointers.find((c) => c.channel === 'stable');
    if (stablePointer && !isPlaceholderVersion(stablePointer.currentVersion, true)) {
      return stripVersionPrefix(stablePointer.currentVersion);
    }

    const canaryPointer = chanRes.pointers.find((c) => c.channel === 'canary');
    if (canaryPointer && !isPlaceholderVersion(canaryPointer.currentVersion, true)) {
      return stripVersionPrefix(canaryPointer.currentVersion);
    }

    const latestPublished = verRes.versions.find((v) => !isPlaceholderVersion(v.version, true));
    if (latestPublished) {
      return stripVersionPrefix(latestPublished.version);
    }
  } catch {
    // Registry store unavailable — continue to tag fallback
  }

  if (input.lastTag && !isPlaceholderVersion(input.lastTag, true)) {
    return stripVersionPrefix(input.lastTag);
  }

  return undefined;
}
