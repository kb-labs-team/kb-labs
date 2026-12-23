/**
 * Pure logic helpers for the Studio Versions & Channels tab.
 * Kept React-free so unit tests can verify filtering, promotability,
 * and browser approval digest computation without a DOM.
 */

import type {
  PublishedVersionChannel,
  PublishedVersionRecord,
} from '../../contracts/schema/versions.schema.js';

export type VersionChannelFilter = 'all' | PublishedVersionChannel;

export function filterVersionsByChannel(
  versions: PublishedVersionRecord[],
  filter: VersionChannelFilter,
): PublishedVersionRecord[] {
  if (filter === 'all') {
    return versions;
  }
  return versions.filter((item) => item.channel === filter);
}

export function canPromoteVersion(record: PublishedVersionRecord): boolean {
  return record.channel !== 'stable';
}

export function channelTagColor(channel: PublishedVersionChannel): string {
  switch (channel) {
    case 'stable':
      return 'success';
    case 'canary':
      return 'processing';
    case 'rc':
      return 'warning';
    case 'candidate':
      return 'default';
  }
}

export function smokeTagColor(status: PublishedVersionRecord['smokeStatus']): string {
  switch (status) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'error';
    case 'pending':
      return 'processing';
    case 'unknown':
    default:
      return 'default';
  }
}

function canonicalizeSimple(value: Record<string, string>): string {
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(value[k])}`).join(',')}}`;
}

export async function computeBrowserPromoteDigest(input: {
  version: string;
  target: 'canary' | 'stable';
  candidateRunId: string;
  candidateId: string;
  commit: string;
  expectedDigest: string;
}): Promise<string> {
  const canonical = canonicalizeSimple({
    candidateId: input.candidateId,
    candidateRunId: input.candidateRunId,
    commit: input.commit,
    expectedDigest: input.expectedDigest,
    target: input.target,
    version: input.version,
  });
  const encoded = new TextEncoder().encode(canonical);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
