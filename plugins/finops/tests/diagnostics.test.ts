import { describe, expect, it } from 'vitest';
import { FinopsConfigSchema } from '../src/contracts/config.js';
import type { CiRepoSnapshot } from '../src/contracts/models.js';
import { evaluateAnomalies } from '../src/core/diagnostics.js';
import { evaluateRenewals } from '../src/core/ledger.js';

describe('finops diagnostics', () => {
  // case: S-405.4
  it('detects overdue renewals, budget breach, macOS share, wasted CI, red crons, and cache pressure', () => {
    const config = FinopsConfigSchema.parse({
      baseCurrency: 'USD',
      budget: { monthlyLimit: 50, warnPct: 80 },
      items: [
        {
          id: 'vps',
          name: 'Main VPS',
          category: 'infra',
          amount: 60,
          currency: 'USD',
          cycle: 'monthly',
          nextDueDate: '2026-12-20',
        },
      ],
      githubActions: [
        {
          id: 'kb-labs',
          repo: 'kb-labs-team/kb-labs',
          thresholds: {
            dailyRunnerHoursWarn: 5,
            macosShareWarnPct: 25,
            wastedShareWarnPct: 35,
            redCronStreakWarn: 3,
            cacheWarnBytes: 8 * 1024 ** 3,
          },
        },
      ],
    });
    const now = new Date('2026-12-23T12:00:00Z');
    const renewals = evaluateRenewals(config, [], now);
    const ciSnap: CiRepoSnapshot = {
      repoId: 'kb-labs',
      label: 'kb-labs',
      repo: 'kb-labs-team/kb-labs',
      windowDays: 7,
      collectedAt: now.toISOString(),
      sourceStatus: { status: 'ok', checkedAt: now.toISOString() },
      runsAnalyzed: 10,
      jobsAnalyzed: 20,
      totalWallMinutes: 100,
      totalBillableMinutes: 200,
      wastedWallMinutes: 60,
      wastedBillableMinutes: 120,
      wastedSharePct: 60,
      macosSharePct: 50,
      dailyRunnerHours: 8,
      cacheUsageBytes: 9 * 1024 ** 3,
      byOs: {
        linux: { jobs: 15, wallMinutes: 90, billableMinutes: 100, wastedBillableMinutes: 60, multiplier: 1 },
        windows: { jobs: 0, wallMinutes: 0, billableMinutes: 0, wastedBillableMinutes: 0, multiplier: 2 },
        macos: { jobs: 5, wallMinutes: 10, billableMinutes: 100, wastedBillableMinutes: 60, multiplier: 10 },
      },
      workflows: [
        {
          workflow: 'nightly.yml',
          name: 'Nightly',
          runs: 3,
          successRuns: 0,
          failedRuns: 3,
          cancelledRuns: 0,
          wallMinutes: 30,
          billableMinutes: 60,
          wastedBillableMinutes: 60,
          macosSharePct: 0,
          consecutiveScheduledFailures: 3,
        },
      ],
      topJobs: [],
    };

    const anomalies = evaluateAnomalies({ config, renewals, ciSnapshots: [ciSnap], now });
    const kinds = new Set(anomalies.map((a) => a.kind));
    expect(kinds.has('renewal_overdue')).toBe(true);
    expect(kinds.has('budget_exceeded')).toBe(true);
    expect(kinds.has('ci_heavy_usage')).toBe(true);
    expect(kinds.has('ci_macos_share')).toBe(true);
    expect(kinds.has('ci_wasted_minutes')).toBe(true);
    expect(kinds.has('ci_red_cron')).toBe(true);
    const cacheWarning = anomalies.find((a) => a.entityId === 'ci:kb-labs:cache');
    expect(cacheWarning?.severity).toBe('warn');
    expect(cacheWarning?.title).toContain('nearing 10 GB cap');
    expect(anomalies.every((a) => a.entityId && a.evidence && a.nextTools.length > 0)).toBe(true);

    const exceededAnomalies = evaluateAnomalies({
      config,
      renewals,
      ciSnapshots: [{ ...ciSnap, cacheUsageBytes: 10.5 * 1024 ** 3 }],
      now,
    });
    const cacheExceeded = exceededAnomalies.find((a) => a.entityId === 'ci:kb-labs:cache');
    expect(cacheExceeded?.severity).toBe('critical');
    expect(cacheExceeded?.title).toContain('exceeded 10 GB cap');
  });
});
