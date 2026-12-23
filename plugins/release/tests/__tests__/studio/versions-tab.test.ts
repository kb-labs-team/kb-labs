import { describe, it, expect } from 'vitest';
import en from '../../../locales/en.json' with { type: 'json' };
import ru from '../../../locales/ru.json' with { type: 'json' };
import {
  filterVersionsByChannel,
  canPromoteVersion,
} from '../../../src/studio/components/versions-logic.js';
import type { PublishedVersionRecord } from '../../../src/contracts/schema/versions.schema.js';

const SAMPLE_VERSIONS: PublishedVersionRecord[] = [
  {
    version: '2.120.1',
    channel: 'stable',
    scope: 'platform',
    smokeStatus: 'passed',
    publishedAt: '2026-10-15T10:00:00.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
    artifacts: { npm: true, binaries: true },
  },
  {
    version: '2.122.0-canary.39f6aa8b8',
    channel: 'canary',
    scope: 'platform',
    workflowRunId: '51224047962',
    smokeStatus: 'unknown',
    publishedAt: '2026-12-23T02:01:58.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
    artifacts: { npm: true },
  },
  {
    version: '2.121.0-rc.1',
    channel: 'rc',
    scope: 'platform',
    smokeStatus: 'pending',
    publishedAt: '2026-12-18T01:22:52.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
    artifacts: { binaries: true },
  },
];

describe('VersionsTab logic & i18n completeness (S-407.5)', () => {
  // case: S-407.5
  it('filters versions by channel and checks promotability', () => {
    expect(filterVersionsByChannel(SAMPLE_VERSIONS, 'all')).toHaveLength(3);
    expect(filterVersionsByChannel(SAMPLE_VERSIONS, 'canary')).toHaveLength(1);
    expect(filterVersionsByChannel(SAMPLE_VERSIONS, 'rc')[0]?.version).toBe('2.121.0-rc.1');

    expect(canPromoteVersion(SAMPLE_VERSIONS[0]!)).toBe(false); // already stable
    expect(canPromoteVersion(SAMPLE_VERSIONS[1]!)).toBe(true);
    expect(canPromoteVersion(SAMPLE_VERSIONS[2]!)).toBe(true);
  });

  // case: S-407.5
  it('has complete en and ru locale keys for VersionsTab', () => {
    const requiredKeys = [
      'page.tabs.versions',
      'versions.title',
      'versions.sync',
      'versions.channel.all',
      'versions.channel.stable',
      'versions.channel.canary',
      'versions.channel.rc',
      'versions.channel.candidate',
      'versions.action.smoke',
      'versions.action.promote',
      'versions.runs.title',
      'versions.promote.modalTitle',
    ];
    for (const key of requiredKeys) {
      expect(en.ui[key as keyof typeof en.ui]).toBeTruthy();
      expect(ru.ui[key as keyof typeof ru.ui]).toBeTruthy();
    }
  });
});
