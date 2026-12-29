import * as React from 'react';
import {
  UIAlert,
  UISkeletonDashboard, UIIcon,
  useData, useTheme, usePluginI18n,
} from '@kb-labs/sdk/studio';
import { CheckDetailDrawer } from './CheckDetailDrawer';
import { BaselineDiffCard } from './BaselineDiffCard';
import { ErrorGroupsPanel } from './ErrorGroupsPanel';
import type { RunSnapshot, StatsSnapshot, BaselineData } from '../../contracts/index.js';
import { QA_BASE_PATH, QA_ROUTES } from '../../contracts/index.js';
import styles from './OverviewTab.module.css';

type SummaryResponse = {
  latestRun: RunSnapshot | null;
  latestCheck: import('../../contracts/index.js').CheckSnapshot | null;
  latestStats: StatsSnapshot | null;
  baseline: BaselineData | null;
};

export function OverviewTab() {
  const { antdToken: token } = useTheme();
  const { t, locale } = usePluginI18n('@kb-labs/qa');

  const { data: summary, isLoading } = useData<SummaryResponse>(
    `${QA_BASE_PATH}${QA_ROUTES.SUMMARY}`,
  );

  const [drawerOpen, setDrawerOpen] = React.useState(false);

  if (isLoading) {
    return <UISkeletonDashboard metrics={4} chart={false} tableRows={5} />;
  }

  if (!summary) {
    return (
      <UIAlert
        variant="info"
        showIcon
        message={t('overview.noData', undefined, 'No QA data')}
        description={t('overview.noDataDesc', undefined, "Run 'kb qa run' to generate QA history.")}
        style={{ marginBottom: token.marginLG }}
      />
    );
  }

  const { latestRun, latestStats } = summary;

  const stats = latestStats?.raw;
  const run = latestRun?.raw;

  // Group run results by task
  const taskGroups = new Map<string, { passed: number; failed: number; cached: number }>();
  if (run?.results) {
    for (const r of run.results) {
      const existing = taskGroups.get(r.Task) ?? { passed: 0, failed: 0, cached: 0 };
      if (r.Cached) { existing.cached += 1; }
      else if (r.OK) { existing.passed += 1; }
      else { existing.failed += 1; }
      taskGroups.set(r.Task, existing);
    }
  }

  const overallOk = run?.ok ?? null;
  const grade = stats?.grade ?? null;
  const score = stats?.score ?? null;

  return (
    <div>
      {/* Monochrome hairline status header bar */}
      <div
        className={styles.statusBar}
        style={{
          marginBottom: token.marginLG,
          borderRadius: token.borderRadius,
          border: `1px solid ${overallOk === false ? 'var(--error)' : token.colorBorderSecondary}`,
          background: overallOk === false ? 'var(--error-bg, transparent)' : 'var(--bg-secondary)',
        }}
      >
        <div className={styles.statusLead}>
          <span
            className={styles.statusDot}
            style={{
              background: overallOk === true
                ? 'var(--success)'
                : overallOk === false
                  ? 'var(--error)'
                  : 'var(--text-tertiary)',
            }}
          />
          <span className={styles.statusLabel}>
            {overallOk === true
              ? t('overview.status.passing', undefined, 'Passing')
              : overallOk === false
                ? t('overview.status.failing', undefined, 'Failing')
                : t('overview.status.noData', undefined, 'No data')}
          </span>
          {(grade || score !== null) && (
            <span className={styles.statusSummary}>
              {[
                grade ? t('overview.grade', { grade }, `Grade ${grade}`) : '',
                score !== null ? t('overview.score', { score }, `Score ${score}`) : '',
              ].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>

        {latestRun && (
          <div className={styles.runMeta}>
            {latestRun.git && (
              <span className={styles.runCommit}>
                {latestRun.git.branch} ({latestRun.git.commit.slice(0, 7)})
              </span>
            )}
            <span>{new Date(latestRun.timestamp).toLocaleString(locale)}</span>
          </div>
        )}
      </div>

      {/* Latest run task strip — compact clickable pills, not a grid of centered cards */}
      {taskGroups.size > 0 && (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: token.marginLG }}>
          {[...taskGroups.entries()].map(([task, counts]) => {
            const hasFailed = counts.failed > 0;
            const parts = [t('common.passedCount', { count: counts.passed }, `${counts.passed} passed`)];
            if (counts.failed > 0) {
              parts.push(t('common.failedCount', { count: counts.failed }, `${counts.failed} failed`));
            }
            if (counts.cached > 0) {
              parts.push(t('common.cachedCount', { count: counts.cached }, `${counts.cached} cached`));
            }
            return (
              <div
                key={task}
                onClick={() => setDrawerOpen(true)}
                className={styles.taskPill}
                style={{
                  borderRadius: token.borderRadius,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <UIIcon
                  name={hasFailed ? 'CloseCircleOutlined' : 'CheckCircleOutlined'}
                  style={{ color: hasFailed ? token.colorError : token.colorSuccess }}
                />
                <span style={{ fontWeight: 600, fontSize: token.fontSize }}>{task}</span>
                <span style={{ color: token.colorTextTertiary, fontSize: token.fontSizeSM }}>
                  {parts.join(' · ')}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Baseline Diff */}
      <div style={{ marginBottom: token.marginLG }}>
        <BaselineDiffCard />
      </div>

      {/* Error Groups */}
      <div style={{ marginBottom: token.marginLG }}>
        <ErrorGroupsPanel />
      </div>

      <CheckDetailDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}
