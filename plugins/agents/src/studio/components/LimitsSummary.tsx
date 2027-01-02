import React from 'react';
import {
  UIButton,
  UIIcon,
  UIProgress,
  UISkeleton,
  UITag,
  UITypographyText,
  usePluginI18n,
  useUITheme,
} from '@kb-labs/sdk/studio';
import { formatResetRelative, type AgentLimitsResponse, type UsageLimitSnapshot } from '../hooks/useAgentLimits';
import styles from './LimitsSummary.module.css';

interface LimitsSummaryProps {
  limits: AgentLimitsResponse | null | undefined;
  title?: string;
  variant?: 'compact' | 'section' | 'card';
  isLoading?: boolean;
  isRefreshing?: boolean;
  refreshError?: string | null;
  onRefresh?: () => void;
  showWhenUnsupported?: boolean;
}

function groupLabel(
  snap: UsageLimitSnapshot,
  t: ReturnType<typeof usePluginI18n>['t'],
): string {
  if (snap.scope === 'tenant') { return t('limits.scopeTenant', undefined, 'Organization'); }
  if (snap.scope === 'project') { return t('limits.scopeProject', undefined, 'Project'); }
  if (snap.scope === 'user') { return t('limits.scopeUser', undefined, 'Personal'); }
  if (snap.modelGroup === 'gemini') { return 'Gemini'; }
  if (snap.modelGroup === 'claude-gpt') { return 'Claude & GPT'; }
  return snap.modelGroup ?? snap.source;
}

function windowLabel(
  id: string,
  t: ReturnType<typeof usePluginI18n>['t'],
): string {
  if (id === 'five-hour') { return t('limits.windowFiveHour', undefined, '5h'); }
  if (id === 'weekly') { return t('limits.windowWeekly', undefined, 'Week'); }
  if (id === 'daily') { return t('limits.windowDaily', undefined, 'Day'); }
  if (id === 'monthly') { return t('limits.windowMonthly', undefined, 'Month'); }
  return id;
}

/**
 * Unified 3-level usage limits display (`S-492.14`) using UI Kit `UIProgress` and `UITag`.
 * - Monochrome graphite bars when healthy (`> 20%`).
 * - Semantic amber at `<= 20%`, red at `0%`.
 * - Honest `unknown` / `stale` / `not checked` states (never fakes `0%`).
 */
export function LimitsSummary({
  limits,
  title,
  variant = 'compact',
  isLoading = false,
  isRefreshing = false,
  refreshError = null,
  onRefresh,
  showWhenUnsupported = true,
}: LimitsSummaryProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const snapshots = limits?.snapshots ?? [];

  const withWindows = snapshots.filter((s) => s.windows.length > 0);
  const onlyUnsupported = snapshots.length > 0 && snapshots.every((s) => s.status === 'unsupported');
  const onlyNotChecked = snapshots.length > 0 && snapshots.every((s) => s.code === 'limits_not_checked');
  const anyStale = withWindows.some((s) => s.stale);

  if (onlyUnsupported && !isLoading && !showWhenUnsupported) {
    return null;
  }
  if (onlyUnsupported && !isLoading && !onRefresh && !refreshError) {
    return (
      <UITypographyText type="secondary" className={styles.unsupportedInline}>
        {t('limits.unsupported', undefined, 'Provider does not report remaining quota.')}
      </UITypographyText>
    );
  }
  if (snapshots.length === 0 && !isLoading && !isRefreshing && !onRefresh && !refreshError) {
    return null;
  }

  const rootVariantClass = variant === 'card'
    ? styles.rootCard
    : variant === 'section'
      ? styles.rootSection
      : styles.rootCompact;

  return (
    <section
      className={`${styles.root} ${rootVariantClass}`}
      aria-label={title ?? t('limits.title', undefined, 'Usage limits')}
    >
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <span className={variant === 'section' ? styles.titleSection : styles.title}>
            {title ?? t('limits.title', undefined, 'Usage limits')}
          </span>
          {anyStale && (
            <UITag variant="warning" className={styles.staleTag}>
              {t('limits.stale', undefined, 'Stale')}
            </UITag>
          )}
        </div>
        {onRefresh && (
          <UIButton
            size="small"
            variant="text"
            className={styles.refreshBtn}
            loading={isRefreshing}
            aria-label={t('limits.refreshAria', undefined, 'Refresh usage limits')}
            onClick={onRefresh}
            icon={<UIIcon name="ReloadOutlined" size="xs" />}
          >
            {variant !== 'compact' ? t('limits.refresh', undefined, 'Refresh') : undefined}
          </UIButton>
        )}
      </header>

      {refreshError && (
        <div className={styles.noteError} role="alert">
          {refreshError}
        </div>
      )}

      {withWindows.length > 0 ? (
        <div className={`${styles.groups} ${variant === 'section' ? styles.groupsGrid : ''}`}>
          {withWindows.map((snap, idx) => (
            <div key={`${snap.source}-${snap.scope}-${snap.modelGroup ?? idx}`} className={styles.group}>
              <div className={styles.groupName}>{groupLabel(snap, t)}</div>
              <div className={styles.windows}>
                {snap.windows.map((win) => {
                  const pct = win.balance.kind === 'percentage'
                    ? win.balance.remainingPercent
                    : win.balance.limit > 0
                      ? Math.max(0, Math.min(100, Math.round((win.balance.remaining / win.balance.limit) * 100)))
                      : null;
                  const tone = pct === null
                    ? 'unknown'
                    : pct <= 0
                      ? 'exhausted'
                      : pct <= 20
                        ? 'low'
                        : 'ok';
                  const reset = formatResetRelative(win.resetAt, locale);
                  const valueText = win.balance.kind === 'percentage'
                    ? `${Math.round(win.balance.remainingPercent)}%`
                    : `${win.balance.remaining.toLocaleString(locale)} / ${win.balance.limit.toLocaleString(locale)}`;
                  const strokeColor = tone === 'exhausted'
                    ? token.colorError
                    : tone === 'low'
                      ? token.colorWarning
                      : token.colorTextSecondary;
                  return (
                    <div key={win.id} className={styles.windowRow}>
                      <span className={styles.windowLabel}>{windowLabel(win.id, t)}</span>
                      <div className={styles.progressSlot} aria-hidden="true">
                        {pct !== null && (
                          <UIProgress
                            percent={Math.max(0, Math.min(100, pct))}
                            size="small"
                            showInfo={false}
                            strokeColor={strokeColor}
                            trailColor={token.colorFillTertiary}
                            className={styles.progressBar}
                          />
                        )}
                      </div>
                      <span className={styles.windowValue} data-tone={tone}>{valueText}</span>
                      <span className={styles.windowReset}>{reset ?? ''}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (isLoading || isRefreshing) ? (
        <div className={styles.loadingSkeleton} aria-busy="true">
          <UISkeleton active lines={2} />
        </div>
      ) : onlyUnsupported ? (
        <UITypographyText type="secondary" className={styles.note}>
          {t('limits.unsupported', undefined, 'Provider does not report remaining quota.')}
        </UITypographyText>
      ) : onlyNotChecked ? (
        <UITypographyText type="secondary" className={styles.note}>
          {t('limits.notChecked', undefined, 'Limits have not been checked yet.')}
        </UITypographyText>
      ) : (
        <UITypographyText type="secondary" className={styles.note}>
          {t('limits.unavailable', undefined, 'Usage limits are temporarily unavailable.')}
        </UITypographyText>
      )}
    </section>
  );
}
