/**
 * Regressions tab — detect and display new failures since the previous run snapshot.
 */

import * as React from 'react';
import { UIAlert, UICard, UITag, UISkeletonList, UISpace, UIEmptyState, UIIcon, UIFlex, useData, useTheme, usePluginI18n } from '@kb-labs/sdk/studio';
import type { RegressionDetection } from '../../contracts/index.js';
import { QA_BASE_PATH, QA_ROUTES } from '../../contracts/index.js';
import styles from './RegressionsTab.module.css';

export function RegressionsTab() {
  const { antdToken: token } = useTheme();
  const { t, locale } = usePluginI18n('@kb-labs/qa');
  const { data, isLoading } = useData<RegressionDetection>(`${QA_BASE_PATH}${QA_ROUTES.REGRESSIONS}`);

  if (isLoading) {
    return <UISkeletonList rows={4} trailing="badge" />;
  }

  if (!data) {
    return (
      <UIAlert
        variant="info"
        showIcon
        message={t('regressions.notEnoughData', undefined, 'Not enough data for regression detection')}
        description={t('regressions.notEnoughDataDesc', undefined, "Need at least 2 history entries. Run 'kb qa run --save' multiple times.")}
      />
    );
  }

  const previous = new Date(data.comparedAt.previous).toLocaleString(locale);
  const current = new Date(data.comparedAt.current).toLocaleString(locale);

  if (!data.hasRegressions) {
    return (
      <div>
        <UIAlert
          variant="success"
          showIcon
          icon={<UIIcon name="CheckCircleOutlined" />}
          message={t('regressions.noneDetected', undefined, 'No regressions detected')}
          description={
            <UISpace direction="vertical" size={0}>
              <span>{t('regressions.noneDetectedDesc', undefined, 'All tasks show the same or fewer failures compared to the previous run.')}</span>
              <span style={{ color: token.colorTextSecondary, fontSize: token.fontSizeSM }}>
                {t('regressions.compared', { previous, current }, `Compared: ${previous} → ${current}`)}
              </span>
            </UISpace>
          }
          style={{ marginBottom: token.marginLG }}
        />
        <UIEmptyState description={t('regressions.empty', undefined, 'No regressions to display')} />
      </div>
    );
  }

  return (
    <div>
      <UIAlert
        variant="error"
        showIcon
        icon={<UIIcon name="WarningOutlined" />}
        message={t(
          'regressions.detectedCount',
          { count: data.regressions.length },
          `${data.regressions.length} regression${data.regressions.length > 1 ? 's' : ''} detected`,
        )}
        description={
          <UISpace direction="vertical" size={0}>
            <span>{t('regressions.detectedDesc', undefined, 'The following tasks have new failures compared to the previous run.')}</span>
            <span style={{ fontSize: token.fontSizeSM, color: token.colorTextSecondary }}>
              {t('regressions.compared', { previous, current }, `Compared: ${previous} → ${current}`)}
            </span>
          </UISpace>
        }
        style={{ marginBottom: token.marginLG }}
      />

      {data.regressions.map((reg, idx) => (
        <UICard
          key={idx}
          title={
            <UISpace>
              <span>{reg.task}</span>
              <UITag variant="error">
                {t(
                  'regressions.newFailuresDelta',
                  { count: reg.delta },
                  `+${reg.delta} new failure${reg.delta > 1 ? 's' : ''}`,
                )}
              </UITag>
            </UISpace>
          }
          style={{ marginBottom: token.marginMD }}
        >
          <div>
            <strong>{t('regressions.newFailuresLabel', undefined, 'New failures:')}</strong>
            <UIFlex wrap="wrap" gap={1} style={{ marginTop: token.marginXS }}>
              {reg.newFailures.map((pkg) => (
                <UITag key={pkg} variant="error">
                  {pkg}
                </UITag>
              ))}
            </UIFlex>
          </div>
        </UICard>
      ))}

      <UIAlert
        variant="warning"
        showIcon
        message={t('regressions.actionRequired', undefined, 'Action required')}
        description={
          <div>
            <p>{t('regressions.actionRequiredDesc', undefined, 'Fix the regressions above before merging. Recommendations:')}</p>
            <ol className={styles.stepsList}>
              <li>
                {t('regressions.step1Prefix', undefined, 'Run ')}
                <code>kb qa run</code>
                {t('regressions.step1Suffix', undefined, ' to see detailed error output')}
              </li>
              <li>{t('regressions.step2', undefined, 'Fix the failing packages')}</li>
              <li>
                {t('regressions.step3Prefix', undefined, 'Re-run ')}
                <code>kb qa run --save</code>
                {t('regressions.step3Suffix', undefined, ' to verify fixes')}
              </li>
            </ol>
          </div>
        }
        style={{ marginTop: token.marginMD }}
      />
    </div>
  );
}
