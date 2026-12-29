/**
 * Baseline diff card — shows new issues, fixed issues, score delta and grade delta.
 */

import * as React from 'react';
import {
  UICard,
  UITag,
  UITypographyText,
  UIAlert,
  UISpace,
  UIIcon,
  UISkeletonKeyValue,
  useData,
  useTheme,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { QABaselineDiffResponse, BaselineCheckDiff, CheckIssueDiff } from '../../contracts/index.js';
import { QA_BASE_PATH, QA_ROUTES } from '../../contracts/index.js';
import styles from './BaselineDiffCard.module.css';

function isError(data: QABaselineDiffResponse): data is { error: 'no-baseline' | 'no-check' | 'no-stats' } {
  return 'error' in data;
}

function IssueList({ issues, color }: { issues: CheckIssueDiff[]; color: 'error' | 'success' | 'warning' }) {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const shown = issues.slice(0, 5);
  return (
    <div>
      {shown.map((issue, idx) => (
        <div key={idx} style={{ marginBottom: token.marginXXS }}>
          <UITag variant={issue.severity === 'error' ? 'error' : issue.severity === 'warning' ? 'warning' : 'neutral'} style={{ fontSize: token.fontSizeSM }}>
            {issue.check}
          </UITag>
          <UITag style={{ fontSize: token.fontSizeSM }}>{issue.pkg}</UITag>
          <span style={{ fontSize: token.fontSizeSM, color: token.colorTextSecondary }}>{issue.message.slice(0, 60)}{issue.message.length > 60 ? '…' : ''}</span>
        </div>
      ))}
      {issues.length > 5 && (
        <UITypographyText type="secondary" style={{ fontSize: token.fontSizeSM }}>
          {t('common.moreCount', { count: issues.length - 5 }, `+${issues.length - 5} more`)}
        </UITypographyText>
      )}
    </div>
  );
}

function DiffContent({ diff }: { diff: BaselineCheckDiff }) {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const hasNewIssues = diff.newIssueCount > 0;
  const hasFixed = diff.fixedIssueCount > 0;

  const scoreDeltaColor = diff.scoreDelta < 0
    ? token.colorError
    : diff.scoreDelta > 0
      ? token.colorSuccess
      : token.colorTextSecondary;

  return (
    <UICard
      title={
        <UISpace>
          <span>{t('baselineDiff.title', undefined, 'Baseline Diff')}</span>
          {hasNewIssues && <UITag variant="error">{t('common.newIssuesCount', { count: diff.newIssueCount }, `+${diff.newIssueCount} new issues`)}</UITag>}
          {hasFixed && <UITag variant="success">{t('common.fixedCount', { count: diff.fixedIssueCount }, `${diff.fixedIssueCount} fixed`)}</UITag>}
          <span className={styles.scoreDelta} style={{ color: scoreDeltaColor }}>
            {diff.scoreDelta > 0 ? <UIIcon name="arrow-up" size="xs" /> : diff.scoreDelta < 0 ? <UIIcon name="arrow-down" size="xs" /> : '–'}{' '}
            {t('baselineDiff.score', { value: Math.abs(diff.scoreDelta) }, `${Math.abs(diff.scoreDelta)} score`)}
            {diff.gradeDelta ? ` (${diff.gradeDelta})` : ''}
          </span>
        </UISpace>
      }
    >
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        {/* New issues */}
        {diff.newIssues.length > 0 && (
          <div style={{ flex: '1 1 260px' }}>
            <UITypographyText type="danger" strong>
              {t('common.newIssuesTitle', { count: diff.newIssues.length }, `New Issues (${diff.newIssues.length})`)}
            </UITypographyText>
            <div style={{ marginTop: token.marginXS }}>
              <IssueList issues={diff.newIssues} color="error" />
            </div>
          </div>
        )}

        {/* Fixed issues */}
        {diff.fixedIssues.length > 0 && (
          <div style={{ flex: '1 1 260px' }}>
            <UITypographyText type="success" strong>
              {t('common.fixedIssuesTitle', { count: diff.fixedIssues.length }, `Fixed Issues (${diff.fixedIssues.length})`)}
            </UITypographyText>
            <div style={{ marginTop: token.marginXS }}>
              <IssueList issues={diff.fixedIssues} color="success" />
            </div>
          </div>
        )}
      </div>
    </UICard>
  );
}

export function BaselineDiffCard() {
  const { t } = usePluginI18n('@kb-labs/qa');
  const { data: diffData, isLoading } = useData<QABaselineDiffResponse>(`${QA_BASE_PATH}${QA_ROUTES.BASELINE_DIFF}`);

  if (isLoading) { return <UISkeletonKeyValue rows={4} bordered={false} />; }

  if (!diffData) { return null; }

  if (isError(diffData)) {
    if (diffData.error === 'no-baseline') {
      return (
        <UIAlert
          variant="warning"
          showIcon
          message={t('baselineDiff.noBaseline', undefined, 'No baseline set')}
          description={t('baselineDiff.noBaselineDesc', undefined, 'Run QA checks and save a baseline to enable diff tracking.')}
        />
      );
    }
    if (diffData.error === 'no-check') {
      return (
        <UIAlert
          variant="info"
          showIcon
          message={t('baselineDiff.noCheck', undefined, 'No check snapshot')}
          description={t('baselineDiff.noCheckDesc', undefined, "Run 'kb qa check run --save' to generate a check snapshot.")}
        />
      );
    }
    return (
      <UIAlert
        variant="info"
        showIcon
        message={t('baselineDiff.noStats', undefined, 'No stats snapshot')}
        description={t('baselineDiff.noStatsDesc', undefined, "Run 'kb qa stats show --save' to generate a stats snapshot.")}
      />
    );
  }

  const hasChanges = diffData.newIssueCount > 0 || diffData.fixedIssueCount > 0;

  if (!hasChanges) {
    const delta = `${diffData.scoreDelta >= 0 ? '+' : ''}${diffData.scoreDelta}`;
    return (
      <UIAlert
        variant="success"
        showIcon
        icon={<UIIcon name="CheckCircleOutlined" />}
        message={t('baselineDiff.noChanges', undefined, 'No changes since baseline')}
        description={
          diffData.gradeDelta
            ? t('baselineDiff.scoreDeltaWithGrade', { delta, grade: diffData.gradeDelta }, `Score delta: ${delta} (grade: ${diffData.gradeDelta})`)
            : t('baselineDiff.scoreDelta', { delta }, `Score delta: ${delta}`)
        }
      />
    );
  }

  return <DiffContent diff={diffData} />;
}
