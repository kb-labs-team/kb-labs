import React from 'react';
import {
  UIButton,
  UIIcon,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { formatResetRelative, type AgentLimitsResponse, type UsageLimitSnapshot } from '../hooks/useAgentLimits';
import styles from './LimitsSummary.module.css';

interface LimitsSummaryProps {
  limits: AgentLimitsResponse | null | undefined;
  title?: string;
  variant?: 'compact' | 'card';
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
 * Unified 3-level usage limits display (`S-492.14`).
 * - Monochrome graphite bars when healthy (`> 20%`).
 * - Semantic amber at `<= 20%`, red at `0%`.
 * - Honest `unknown` / `stale` / `not checked` states (never fakes `0%`).
 */
export function LimitsSummary({
  limits,
  title,
  variant = 'compact',
  isRefreshing = false,
  refreshError = null,
  onRefresh,
  showWhenUnsupported = true,
}: LimitsSummaryProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const snapshots = limits?.snapshots ?? [];

  const withWindows = snapshots.filter((s) => s.windows.length > 0);
  const onlyUnsupported = snapshots.length > 0 && snapshots.every((s) => s.status === 'unsupported');
  const onlyNotChecked = snapshots.length > 0 && snapshots.every((s) => s.code === 'KB_LIMITS_NOT_CHECKED');
  const anyStale = withWindows.some((s) => s.stale);

  if (onlyUnsupported && !showWhenUnsupported) {
    return null;
  }
  if (onlyUnsupported && !onRefresh && !refreshError) {
    return (
      <div className={styles.unsupportedInline}>
        {t('limits.unsupported', undefined, 'Provider does not report remaining quota.')}
      </div>
    );
  }
  if (snapshots.length === 0 && !onRefresh && !refreshError) {
    return null;
  }

  return (
    <section
      className={`${styles.root} ${variant === 'card' ? styles.rootCard : styles.rootCompact}`}
      aria-label={title ?? t('limits.title', undefined, 'Usage limits')}
    >
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <span className={styles.title}>{title ?? t('limits.title', undefined, 'Usage limits')}</span>
          {anyStale && (
            <span className={styles.stalePill}>
              {t('limits.stale', undefined, 'Stale')}
            </span>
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
            {variant === 'card' ? t('limits.refresh', undefined, 'Refresh') : undefined}
          </UIButton>
        )}
      </header>

      {refreshError && (
        <div className={styles.noteError} role="alert">
          {refreshError}
        </div>
      )}

      {withWindows.length > 0 ? (
        <div className={styles.groups}>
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
                  return (
                    <div key={win.id} className={styles.windowRow}>
                      <span className={styles.windowLabel}>{windowLabel(win.id, t)}</span>
                      <div className={styles.barTrack} aria-hidden="true">
                        {pct !== null && (
                          <div
                            className={styles.barFill}
                            data-tone={tone}
                            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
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
      ) : onlyUnsupported ? (
        <div className={styles.note}>
          {t('limits.unsupported', undefined, 'Provider does not report remaining quota.')}
        </div>
      ) : onlyNotChecked ? (
        <div className={styles.note}>
          {t('limits.notChecked', undefined, 'Limits have not been checked yet.')}
        </div>
      ) : (
        <div className={styles.note}>
          {t('limits.unavailable', undefined, 'Usage limits are temporarily unavailable.')}
        </div>
      )}
    </section>
  );
}
