import { describe, expect, it } from 'vitest';
import en from '../../../locales/en.json' with { type: 'json' };
import ru from '../../../locales/ru.json' with { type: 'json' };
import {
  buildInspectCliCommand,
  channelSemanticVariant,
  deriveChannelSlots,
  extractPendingApprovalBanner,
  filterTimelineEntries,
  formatArtifactLabels,
  formatHistoryRowLabel,
  formatReleaseDuration,
  formatVersionDisplay,
  mergeTimelineEntries,
  parseChangelogGroups,
  resolveDisplayCurrentVersion,
  resolveLatestChannelRecord,
  resolveReleaseTab,
  smokeSemanticVariant,
} from '../../../src/studio/components/release-ui-logic.js';
import type {
  ChannelPointerRecord,
  GitTimelineResponse,
  PublishedVersionRecord,
  ReleaseHistoryItem,
  StatusResponse,
  TrainStatusResponse,
} from '../../../src/contracts/index.js';

const SAMPLE_VERSIONS: PublishedVersionRecord[] = [
  {
    version: '2.120.1',
    channel: 'stable',
    scope: 'platform',
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    npmDistTag: 'latest',
    githubReleaseTag: 'v2.120.1',
    githubReleaseUrl: 'https://github.com/kb-labs-team/kb-labs/releases/tag/v2.120.1',
    workflowRunId: '51000000001',
    workflowRunUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/51000000001',
    smokeStatus: 'passed',
    publishedAt: '2026-12-20T10:00:00.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
    artifacts: { npm: true, binaries: true, images: true },
  },
  {
    version: '2.122.0-canary.39f6aa8b8',
    channel: 'canary',
    scope: 'platform',
    npmDistTag: 'canary',
    smokeStatus: 'unknown',
    publishedAt: '2026-12-23T02:01:58.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
    artifacts: { npm: true, native: true },
  },
];

const SAMPLE_CHANNELS: ChannelPointerRecord[] = [
  {
    channel: 'stable',
    currentVersion: '2.120.1',
    npmDistTag: 'latest',
    updatedAt: '2026-12-20T10:00:00.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
  },
  {
    channel: 'canary',
    currentVersion: '2.122.0-canary.39f6aa8b8',
    npmDistTag: 'canary',
    updatedAt: '2026-12-23T02:01:58.000Z',
    syncedAt: '2026-12-24T00:00:00.000Z',
  },
];

const SAMPLE_HISTORY: ReleaseHistoryItem[] = [
  {
    id: '2026-12-23T02-01-58Z',
    timestamp: '2026-12-23T02:01:58.000Z',
    scope: 'root',
    version: '2.122.0-canary.39f6aa8b8',
    packages: ['@kb-labs/release'],
    success: true,
    stage: 'publishing',
    channel: 'canary',
  },
  {
    id: '2026-12-20T10-00-00Z',
    timestamp: '2026-12-20T10:00:00.000Z',
    scope: 'root',
    version: '2.120.1',
    packages: ['@kb-labs/cli', '@kb-labs/sdk'],
    success: true,
    stage: 'publishing',
    channel: 'stable',
  },
  {
    id: '2026-12-18T08-00-00Z',
    timestamp: '2026-12-18T08:00:00.000Z',
    scope: 'root',
    version: '2.119.0',
    packages: [],
    success: false,
    stage: 'publishing',
  },
];

describe('Release Manager product UI logic', () => {
  it('resolves tabs cleanly while preserving legacy deep links', () => {
    expect(resolveReleaseTab(null)).toBe('overview');
    expect(resolveReleaseTab('overview')).toBe('overview');
    expect(resolveReleaseTab('history')).toBe('overview');
    expect(resolveReleaseTab('versions')).toBe('versions');
    expect(resolveReleaseTab('reliability')).toBe('reliability');
    expect(resolveReleaseTab('prepare')).toBe('prepare');
    expect(resolveReleaseTab('flow')).toBe('prepare');
    expect(resolveReleaseTab('settings')).toBe('settings');
  });

  it('uses honest green dot for live Production and consistent newest-timestamp Canary selection', () => {
    const liveUnknownSmoke: PublishedVersionRecord = {
      version: '2.120.1',
      channel: 'stable',
      scope: 'platform',
      smokeStatus: 'unknown',
      publishedAt: '2026-12-20T10:00:00.000Z',
      syncedAt: '2026-12-24T00:00:00.000Z',
      artifacts: { npm: true },
    };
    const slots = deriveChannelSlots({ versions: [liveUnknownSmoke] });
    expect(slots[0]?.tone).toBe('success');
    expect(slots[0]?.statusKey).toBe('live');

    const olderCanary: PublishedVersionRecord = {
      version: '2.121.0-canary.1',
      channel: 'canary',
      scope: 'platform',
      smokeStatus: 'unknown',
      publishedAt: '2026-12-10T10:00:00.000Z',
      syncedAt: '2026-12-24T00:00:00.000Z',
      artifacts: { npm: true },
    };
    const newerCanary: PublishedVersionRecord = {
      version: '2.122.0-canary.2',
      channel: 'canary',
      scope: 'platform',
      smokeStatus: 'unknown',
      publishedAt: '2026-12-22T10:00:00.000Z',
      syncedAt: '2026-12-24T00:00:00.000Z',
      artifacts: { npm: true },
    };
    expect(resolveLatestChannelRecord([olderCanary, newerCanary], [], 'canary')?.version).toBe(
      '2.122.0-canary.2',
    );
    expect(
      formatHistoryRowLabel(
        { id: '2026-12-20T10-00-00Z', stage: 'publishing' },
        'Release',
      ),
    ).toBe('Release · 2026-12-20 10-00');
  });

  it('derives honest 3-channel slots without faking green health for missing or unknown states', () => {
    const slots = deriveChannelSlots({
      versions: SAMPLE_VERSIONS,
      channels: SAMPLE_CHANNELS,
      history: SAMPLE_HISTORY,
    });

    expect(slots.map((s) => s.key)).toEqual(['production', 'canary', 'preparing']);
    expect(slots[0]).toMatchObject({
      key: 'production',
      version: '2.120.1',
      tone: 'success',
      statusKey: 'smokePassed',
      meta: 'npm · CLI · GHCR',
    });
    // Unknown smoke status on canary MUST NOT report success/green
    expect(slots[1]).toMatchObject({
      key: 'canary',
      version: '2.122.0-canary.39f6aa8b8',
      tone: 'info',
      statusKey: 'unknown',
      meta: 'npm · macOS',
    });
    expect(slots[2]).toMatchObject({
      key: 'preparing',
      version: null,
      tone: 'default',
      statusKey: 'idle',
      metaKey: 'idleHint',
    });
  });

  it('shows preparing channel honestly for empty state, git-only RC, plan, and unreleased commits', () => {
    const emptySlots = deriveChannelSlots({});
    expect(emptySlots[0]?.statusKey).toBe('notPublished');
    expect(emptySlots[1]?.statusKey).toBe('notPublished');
    expect(emptySlots[2]?.statusKey).toBe('idle');

    const rcSlots = deriveChannelSlots({
      gitRc: {
        source: 'git',
        tag: 'v2.121.0-rc.1',
        commit: 'a'.repeat(40),
        validation: 'unknown',
        stableDecision: 'unknown',
      },
    });
    expect(rcSlots[2]).toMatchObject({
      version: 'v2.121.0-rc.1',
      tone: 'default',
      statusKey: 'rcObserved',
      metaKey: 'gitOnly',
    });

    const timeline: GitTimelineResponse = {
      scope: 'root',
      currentVersion: '2.120.1',
      suggestedVersion: '2.121.0',
      suggestedBump: 'minor',
      unreleased: 4,
      hasUnreleasedChanges: true,
      commits: [
        {
          sha: 'b'.repeat(40),
          shortSha: 'bbbbbbb',
          message: 'feat: add timeline reader',
          type: 'feat',
          bump: 'minor',
          author: 'Dev',
          date: '2026-12-24T08:00:00.000Z',
        },
      ],
    };
    const unreleasedSlots = deriveChannelSlots({ timeline });
    expect(unreleasedSlots[2]).toMatchObject({
      version: '2.121.0',
      tone: 'info',
      statusKey: 'unreleased',
      metaKey: 'unreleasedChanges',
      metaCount: 4,
    });
  });

  it('merges history entries with published version metadata, adds version-only entries, and filters by channel', () => {
    const merged = mergeTimelineEntries(SAMPLE_HISTORY, SAMPLE_VERSIONS);
    const stableEntry = merged.find((e) => e.version === '2.120.1');
    expect(stableEntry?.commitSha).toBe('1234567890abcdef1234567890abcdef12345678');
    expect(stableEntry?.npmDistTag).toBe('latest');
    expect(stableEntry?.artifacts).toEqual(['npm', 'CLI', 'GHCR']);

    expect(filterTimelineEntries(merged, 'all')).toHaveLength(3);
    expect(filterTimelineEntries(merged, 'stable')).toHaveLength(1);
    expect(filterTimelineEntries(merged, 'canary')).toHaveLength(1);
    expect(filterTimelineEntries(merged, 'other')).toHaveLength(1);

    const extraVersion: PublishedVersionRecord = {
      version: '2.125.0-canary.abc1234',
      channel: 'canary',
      scope: 'platform',
      smokeStatus: 'passed',
      publishedAt: '2026-12-27T10:00:00.000Z',
      syncedAt: '2026-12-27T10:05:00.000Z',
      artifacts: { npm: true, images: true },
    };
    const mergedWithExtra = mergeTimelineEntries(SAMPLE_HISTORY, [...SAMPLE_VERSIONS, extraVersion]);
    expect(mergedWithExtra).toHaveLength(4);
    expect(mergedWithExtra[0]?.id).toBe('version-2.125.0-canary.abc1234');
    expect(mergedWithExtra[0]?.artifacts).toEqual(['npm', 'GHCR']);
    expect(mergedWithExtra[0]?.smokeStatus).toBe('passed');
    expect(filterTimelineEntries(mergedWithExtra, 'canary')).toHaveLength(2);
  });

  it('parses markdown changelog into readable groups and detects breaking changes', () => {
    const breakingMd = [
      '## 2.0.0',
      '### Breaking Changes',
      '- Removed legacy manifest v2 format (abc1234)',
      '### Features',
      '- Added Release reading drawer (def5678)',
      '### Bug Fixes',
      '- Fixed canary version sorting',
      '| target | status |',
      '| --- | --- |',
      '| platform | requires-update |',
    ].join('\n');

    const parsedBreaking = parseChangelogGroups(breakingMd);
    expect(parsedBreaking.compatibility).toBe('breaking-migration');
    expect(parsedBreaking.groups).toEqual([
      { kind: 'breaking', items: ['Removed legacy manifest v2 format'] },
      { kind: 'new', items: ['Added Release reading drawer'] },
      { kind: 'fixes', items: ['Fixed canary version sorting'] },
    ]);

    const ruMd = [
      '### Новое',
      '- Добавлена новая панель релизов',
      '### Исправления',
      '- Исправлен расчёт относительного времени',
    ].join('\n');
    const parsedRu = parseChangelogGroups(ruMd);
    expect(parsedRu.compatibility).toBe('compatible');
    expect(parsedRu.groups.map((g) => g.kind)).toEqual(['new', 'fixes']);

    expect(parseChangelogGroups('')).toEqual({
      groups: [],
      compatibility: 'unknown',
      totalItems: 0,
    });
  });

  it('extracts pending approval banner strictly from real sources and returns null otherwise', () => {
    expect(extractPendingApprovalBanner({})).toBeNull();

    const statusReady: StatusResponse = {
      scope: 'root',
      hasPlan: true,
      hasReport: false,
      hasChangelog: true,
      planStatus: 'ready',
      packagesInPlan: 3,
    };
    expect(extractPendingApprovalBanner({ status: statusReady })).toMatchObject({
      source: 'plan',
      packagesCount: 3,
      compatibility: 'unknown',
    });

    const plannedTrain: TrainStatusResponse = {
      trainId: 'platform-2.122.0-stable-aaaaaaa',
      state: 'planned',
      channel: 'stable',
      version: '2.122.0',
      commit: 'a'.repeat(40),
      planSha256: 'b'.repeat(64),
      upgradeClass: 'breaking-migration',
      breakingChangesCount: 1,
      tracks: [],
      marketplaceSummary: { published: 1, reused: 2 },
      rollbackReceipts: [],
      updatedAt: '2026-12-24T10:00:00.000Z',
    };
    expect(
      extractPendingApprovalBanner({ activeTrain: plannedTrain, status: statusReady }),
    ).toMatchObject({
      source: 'train',
      version: '2.122.0',
      channel: 'stable',
      compatibility: 'breaking-migration',
      trainId: plannedTrain.trainId,
    });

    // Workflow approval wins priority when present
    expect(
      extractPendingApprovalBanner({
        workflowApproval: {
          runId: 'wf-123',
          jobId: 'job-1',
          stepId: 'approve-prod',
          stepName: 'Approve production release',
          context: { version: '2.122.0', channel: 'stable', upgradeClass: 'drop-in' },
          waitingSince: '2026-12-24T11:00:00.000Z',
        },
        activeTrain: plannedTrain,
      }),
    ).toMatchObject({
      source: 'workflow',
      runId: 'wf-123',
      jobId: 'job-1',
      stepId: 'approve-prod',
      version: '2.122.0',
      channel: 'stable',
      compatibility: 'compatible',
    });
  });

  it('formats artifacts, versions, semantic variants, and CLI inspection command', () => {
    expect(formatArtifactLabels({ npm: true, binaries: true, images: true, native: true })).toEqual([
      'npm',
      'CLI',
      'GHCR',
      'macOS',
    ]);
    expect(formatVersionDisplay('2.120.1')).toBe('v2.120.1');
    expect(formatVersionDisplay('v2.120.1')).toBe('v2.120.1');
    expect(formatVersionDisplay(null)).toBe('—');
    expect(channelSemanticVariant('stable')).toBe('success');
    expect(channelSemanticVariant('canary')).toBe('info');
    expect(smokeSemanticVariant('passed')).toBe('success');
    expect(smokeSemanticVariant('failed')).toBe('error');
    expect(smokeSemanticVariant('unknown')).toBe('default');
    expect(
      buildInspectCliCommand({ scope: 'root', id: '2026-12-20T10-00-00Z', version: '2.120.1' }),
    ).toBe('kb release report show --scope root --id 2026-12-20T10-00-00Z');
  });

  it('formats release duration cleanly in EN and RU', () => {
    expect(formatReleaseDuration(198869, 'en')).toBe('3m 19s');
    expect(formatReleaseDuration(198869, 'ru')).toBe('3 мин 19 с');
    expect(formatReleaseDuration(198869, 'ru-RU')).toBe('3 мин 19 с');
    expect(formatReleaseDuration(120000, 'en')).toBe('2m');
    expect(formatReleaseDuration(120000, 'ru')).toBe('2 мин');
    expect(formatReleaseDuration(420, 'en')).toBe('420ms');
    expect(formatReleaseDuration(420, 'ru')).toBe('420 мс');
    expect(formatReleaseDuration(5400, 'en')).toBe('5s');
    expect(formatReleaseDuration(5400, 'ru')).toBe('5 с');
    expect(formatReleaseDuration(undefined, 'en')).toBe('—');
  });

  it('avoids displaying placeholder 0.0.1 for root scope and resolves real published version', () => {
    expect(
      resolveDisplayCurrentVersion({
        scopeVersion: '0.0.1',
        scopeType: 'root',
        versions: SAMPLE_VERSIONS,
        channels: SAMPLE_CHANNELS,
      }),
    ).toBe('2.120.1');

    expect(
      resolveDisplayCurrentVersion({
        scopeVersion: '0.0.1',
        scopeType: 'root',
        versions: [],
        channels: [],
      }),
    ).toBeUndefined();

    expect(
      resolveDisplayCurrentVersion({
        scopeVersion: '0.0.1',
        scopeType: 'package',
        versions: SAMPLE_VERSIONS,
        channels: SAMPLE_CHANNELS,
      }),
    ).toBe('0.0.1');

    expect(
      resolveDisplayCurrentVersion({
        scopeVersion: 'v2.121.0',
        scopeType: 'root',
        versions: SAMPLE_VERSIONS,
        channels: SAMPLE_CHANNELS,
      }),
    ).toBe('2.121.0');
  });
});

describe('Release Manager EN/RU localization parity & craft', () => {
  it('keeps identical UI key sets across EN and RU locales with non-empty values', () => {
    const enKeys = Object.keys(en.ui).sort();
    const ruKeys = Object.keys(ru.ui).sort();
    expect(ruKeys).toEqual(enKeys);
    for (const key of enKeys) {
      expect(en.ui[key as keyof typeof en.ui].trim().length).toBeGreaterThan(0);
      expect(ru.ui[key as keyof typeof ru.ui].trim().length).toBeGreaterThan(0);
    }
  });

  it('uses proper 3-form Slavic pluralization on all Russian plural keys', () => {
    const pluralKeys = [
      'approval.descPlan',
      'channels.meta.packagesReady',
      'channels.meta.unreleasedChanges',
      'timeline.count',
      'timeline.packagesCount',
      'history.releasedPackages',
      'plan.packageCount',
      'plan.commitsCount',
      'preview.fileCount',
      'release.published.subtitle',
      'versions.syncSuccess',
    ] as const;

    for (const key of pluralKeys) {
      const value = ru.ui[key];
      expect(value).toContain('one {');
      expect(value).toContain('few {');
      expect(value).toContain('many {');
      expect(value).not.toMatch(/пакет\(ов\)|релиз\(ов\)|файл\(ов\)/i);
    }
  });

  it('preserves canonical engineering terms and avoids leaking literal calques in Russian UI', () => {
    expect(ru.ui['channels.canary.label']).toBe('Canary');
    expect(ru.ui['timeline.filter.canary']).toBe('Canary');
    expect(ru.ui['timeline.filter.stable']).toBe('Stable');
    expect(ru.ui['drawer.openRun']).toContain('GitHub Actions');
    expect(ru.ui['drawer.tech.cliTitle']).toContain('CLI');
    expect(ru.ui['reliability.denominatorsLineClean']).toContain('Сбои релизов');
    expect(ru.ui['reliability.denominatorsLineClean']).not.toContain('Ошибки изменений');
    expect(ru.ui['page.title']).toBe('Релизы');
    expect(en.ui['page.title']).toBe('Releases');

    for (const value of Object.values(ru.ui)) {
      expect(value).not.toMatch(/канареечн/i);
      expect(value).not.toMatch(/веб-крюч|вебхук/i);
      expect(value).not.toMatch(/!/);
    }
  });
});
