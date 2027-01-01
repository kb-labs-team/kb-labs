/**
 * @module @kb-labs/studio-app/pages/account-quotas-page
 *
 * Read-only self quota status (`/account/quotas`, ADR-0076 Rev 10):
 *   - Caller's own numeric Settled · Reserved · Available bars (tabular-nums)
 *   - Redacted qualitative `parentHealth` badge (Healthy / Approaching limit / Exhausted)
 *     + UTC reset window — zero company USD figures leaked!
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeletonTable,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  computeBarSegments,
  extractQuotaErrorMessage,
  fetchAccountQuotas,
  formatCanonicalValue,
  formatUtcResetShort,
  getQuotaMetricMeta,
  safeBigInt,
  type AccountQuotasResponseDto,
  type ParentQuotaHealth,
  type QuotaWindow,
} from '@/modules/admin/quotas-api';
import styles from './quotas.module.css';

const WINDOW_FALLBACKS: Record<QuotaWindow, string> = {
  minute: 'Per minute',
  hour: 'Per hour',
  day: 'Daily (UTC)',
  calendar_month: 'Monthly (UTC)',
  per_call: 'Per request',
  per_execution: 'Per execution',
  gauge: 'Current total',
};

function healthTagVariant(health: ParentQuotaHealth): 'success' | 'warning' | 'error' {
  if (health === 'exhausted') {
    return 'error';
  }
  if (health === 'approaching') {
    return 'warning';
  }
  return 'success';
}

export function AccountQuotasPage() {
  const { t } = useLocale();
  const [data, setData] = React.useState<AccountQuotasResponseDto | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchAccountQuotas();
      setData(response);
    } catch (err) {
      setError(
        extractQuotaErrorMessage(
          err,
          t('admin.quotas.account.loadError', undefined, 'Failed to load your usage and limits.'),
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const parentHealthLabel = (health: ParentQuotaHealth): string => {
    if (health === 'exhausted') {
      return t('admin.quotas.parentHealth.exhausted', undefined, 'Exhausted');
    }
    if (health === 'approaching') {
      return t('admin.quotas.parentHealth.approaching', undefined, 'Approaching limit');
    }
    return t('admin.quotas.parentHealth.healthy', undefined, 'Healthy');
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('admin.quotas.account.title', undefined, 'My usage & limits')}
        description={t(
          'admin.quotas.account.description',
          undefined,
          'Read-only view of your personal quotas and current organization health.',
        )}
      />

      <div className={styles.root}>
        {data?.volatileKvWarning && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'admin.quotas.degradedVolatileKv',
              undefined,
              'Rate-limit counters are running in volatile memory mode. Durable spend caps remain active, but burst RPM counters reset on restart.',
            )}
          />
        )}

        {loading && <UISkeletonTable columns={['2fr', '2fr', '100px']} rows={4} />}

        {!loading && error && (
          <div className={styles.calmEmptyCard}>
            <UIAlert variant="error" showIcon message={error} />
            <div className={styles.calmActions}>
              <UIButton icon={<UIIcon name="refresh" size="sm" />} onClick={() => void load()}>
                {t('admin.quotas.retry', undefined, 'Retry')}
              </UIButton>
            </div>
          </div>
        )}

        {!loading && !error && data && (
          <>
            {/* Redacted qualitative parentHealth badge (zero company USD figures!) */}
            <div className={styles.healthBanner} data-testid="parent-health-banner">
              <div>
                <div className={styles.healthTitle}>
                  {t('admin.quotas.account.orgHealthTitle', undefined, 'Organization capacity')}
                </div>
                <div className={styles.healthDesc}>
                  {t(
                    'admin.quotas.account.orgHealthDesc',
                    undefined,
                    'Shared organization budgets are summarized qualitatively without exposing billing totals.',
                  )}
                </div>
              </div>
              <UITag variant={healthTagVariant(data.parentHealth)}>
                {parentHealthLabel(data.parentHealth)}
              </UITag>
            </div>

            {data.items.length === 0 ? (
              <div className={styles.groupList}>
                <UIEmptyState
                  title={t('admin.quotas.account.emptyTitle', undefined, 'No personal limits assigned')}
                  description={t(
                    'admin.quotas.account.emptyDescription',
                    undefined,
                    'You currently have no active per-account quota caps.',
                  )}
                />
              </div>
            ) : (
              <section className={styles.group}>
                <h2 className={styles.groupTitle}>
                  {t('admin.quotas.account.sectionTitle', undefined, 'Your active limits')}
                </h2>
                <div className={styles.groupList}>
                  {data.items.map((item) => {
                    const meta = getQuotaMetricMeta(item.metric);
                    const segs = computeBarSegments(item);
                    const isExhausted = item.percentUsed >= 100;
                    const isApproaching = !isExhausted && item.percentUsed >= 80;
                    return (
                      <div
                        key={`${item.scopeType}:${item.scopeId}:${item.metric}`}
                        className={`${styles.policyRow} ${styles.policyRowReadonly}`}
                      >
                        <div className={styles.rowMain}>
                          <div className={styles.rowTitleLine}>
                            <span className={styles.rowTitle}>
                              {t(meta.labelKey, undefined, meta.fallbackLabel)}
                            </span>
                            <UITag variant={item.mode === 'hard' ? 'default' : 'warning'}>
                              {item.mode === 'hard'
                                ? t('admin.quotas.modeHard', undefined, 'Hard')
                                : t('admin.quotas.modeWarn', undefined, 'Warn')}
                            </UITag>
                          </div>
                          <span className={styles.rowSubline}>
                            {t(`admin.quotas.windows.${item.window}`, undefined, WINDOW_FALLBACKS[item.window])}
                          </span>
                        </div>

                        <div className={styles.rowMeter}>
                          <div className={styles.barTrack} aria-hidden="true">
                            <div
                              className={`${styles.barSettled} ${
                                isExhausted
                                  ? styles.barSettledError
                                  : isApproaching
                                    ? styles.barSettledWarning
                                    : ''
                              }`}
                              style={{ width: `${segs.settledPct}%` }}
                            />
                            {segs.heldPct > 0 && (
                              <div className={styles.barHeld} style={{ width: `${segs.heldPct}%` }} />
                            )}
                          </div>
                          <div className={styles.barLegend}>
                            <span>
                              <span
                                className={`${styles.barDot} ${
                                  safeBigInt(item.settled) > 0n ? styles.dotSettled : styles.dotMuted
                                }`}
                              />
                              {t('admin.quotas.legendSettled', undefined, 'Settled')}{' '}
                              <span className={styles.barLegendPrimary}>
                                {formatCanonicalValue(item.metric, item.settled)}
                              </span>
                            </span>
                            <span>
                              <span
                                className={`${styles.barDot} ${
                                  safeBigInt(item.held) > 0n ? styles.dotHeld : styles.dotMuted
                                }`}
                              />
                              {t('admin.quotas.legendReserved', undefined, 'Reserved')}{' '}
                              {formatCanonicalValue(item.metric, item.held)}
                            </span>
                            <span className={styles.barLegendItemEnd}>
                              <span className={`${styles.barDot} ${styles.dotAvailable}`} />
                              {t('admin.quotas.legendAvailable', undefined, 'Available')}{' '}
                              {formatCanonicalValue(item.metric, item.available)}
                            </span>
                          </div>
                        </div>

                        <div className={styles.rowMetaRight}>
                          <span className={styles.rowPct}>{item.percentUsed}%</span>
                          <span className={styles.rowReset}>
                            {formatUtcResetShort(
                              item.resetsAt,
                              t('admin.quotas.noResetShort', undefined, 'no reset'),
                            )}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </UIPage>
  );
}
