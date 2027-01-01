import React, { useRef, useState } from 'react';
import {
  UIButton,
  UIIcon,
  UITypographyText,
  useMutateData,
  usePluginI18n,
  useUITheme,
} from '@kb-labs/sdk/studio';
import {
  formatMetricValue,
  formatParentHealthLabel,
  formatResetTime,
  formatResourceLabel,
  isRuLocale,
  suggestBoostDeltaCanonical,
  type BoostRequestResponse,
  type QuotaExceededInfo,
} from '../quota-display.js';
import { StorageCleanupDrawer } from './StorageCleanupDrawer.js';
import styles from './QuotaRecoveryCard.module.css';

export interface QuotaRecoveryCardProps {
  projectId?: string | null;
  info: QuotaExceededInfo;
  policyId?: string;
  onResume?: () => void;
  onQuotaRefresh?: () => void;
}

interface BoostRequestPayload {
  policyId: string;
  requestedDeltaCanonical: string;
  reason: string;
}

export function QuotaRecoveryCard({
  projectId,
  info,
  policyId,
  onResume,
  onQuotaRefresh,
}: QuotaRecoveryCardProps) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const ru = isRuLocale(locale);

  const [boostState, setBoostState] = useState<'idle' | 'pending' | 'error'>('idle');
  const [boostError, setBoostError] = useState<string | null>(null);
  const [coalesced, setCoalesced] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const boostSubmittingRef = useRef(false);

  const encodedProjectId = projectId ? encodeURIComponent(projectId) : '';
  const boostMutation = useMutateData<BoostRequestPayload, BoostRequestResponse>(
    projectId ? `/api/v1/projects/${encodedProjectId}/quotas/boost-requests` : '',
    'POST',
  );

  const resourceLabel = formatResourceLabel(info.details.resource, info.details.metric, locale);
  const resetLabel = formatResetTime(info.details.resetsAt, locale);

  // SECURITY INVARIANT: Never expose company/ancestor USD figures when the
  // bottleneck is an ancestor scope (tenant / project / installation).
  const showOwnMetrics = !info.isAncestorBottleneck && (
    info.details.settled !== undefined ||
    info.details.held !== undefined ||
    info.details.available !== undefined
  );

  const resolvedPolicyId =
    policyId ??
    info.policyId ??
    `${info.details.scopeType ?? 'user'}:${info.details.resource ?? 'llm'}:${info.details.metric ?? 'ai.cost_nano_usd'}`;

  const handleRequestBoost = async () => {
    if (!projectId || boostState === 'pending' || boostSubmittingRef.current) {
      return;
    }
    boostSubmittingRef.current = true;
    setBoostError(null);
    try {
      const response = await boostMutation.mutateAsync({
        policyId: resolvedPolicyId,
        requestedDeltaCanonical: suggestBoostDeltaCanonical(info),
        reason: ru
          ? `Запрос временного увеличения лимита из чата агента (${resourceLabel})`
          : `Temporary quota boost requested from Agent Chat (${resourceLabel})`,
      });
      setCoalesced(Boolean(response?.coalesced));
      setBoostState('pending');
      onQuotaRefresh?.();
    } catch (err) {
      setBoostState('error');
      setBoostError(
        err instanceof Error
          ? err.message
          : t(
              'quota.recovery.boostError',
              undefined,
              ru ? 'Не удалось отправить запрос на увеличение лимита' : 'Could not request a temporary boost',
            ),
      );
    } finally {
      boostSubmittingRef.current = false;
    }
  };

  const title = info.isAncestorBottleneck
    ? t(
        'quota.recovery.parentTitle',
        { resource: resourceLabel },
        ru ? `Лимит проекта/организации исчерпан · ${resourceLabel}` : `Project/Org limit reached · ${resourceLabel}`,
      )
    : t(
        'quota.recovery.ownTitle',
        { resource: resourceLabel },
        ru ? `Ваш лимит исчерпан · ${resourceLabel}` : `Personal quota reached · ${resourceLabel}`,
      );

  const description = info.isAncestorBottleneck
    ? t(
        'quota.recovery.parentDescription',
        undefined,
        ru
          ? 'Выполнение остановлено: общий пул проекта или организации временно исчерпан. Запросите временное увеличение или дождитесь сброса окна.'
          : 'Execution paused because the shared project or organization pool is exhausted. Request a temporary boost or wait for the quota window to reset.',
      )
    : t(
        'quota.recovery.ownDescription',
        undefined,
        ru
          ? 'Выполнение остановлено по достижении вашего лимита. Запросите временное увеличение или продолжите после сброса окна.'
          : 'Execution paused because your personal limit has been reached. Request a temporary boost or resume after the window resets.',
      );

  return (
    <div
      role="alert"
      className={styles.card}
      style={{
        background: token.colorWarningBg,
        borderColor: token.colorWarningBorder,
        color: token.colorText,
      }}
    >
      <div className={styles.header}>
        <UIIcon
          name="alert-circle"
          className={styles.icon}
          style={{ color: token.colorWarning }}
        />
        <div className={styles.headerBody}>
          <div className={styles.title}>{title}</div>
          <div className={styles.subtitle} style={{ color: token.colorTextSecondary }}>
            {description}
          </div>
        </div>
      </div>

      {showOwnMetrics && (
        <div
          className={styles.metricsRow}
          style={{
            background: token.colorBgContainer,
            border: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <span className={styles.metricItem}>
            <span style={{ color: token.colorTextSecondary }}>
              {t('quota.recovery.settled', undefined, ru ? 'Списано' : 'Settled')}
            </span>
            <span className={styles.metricValue}>
              {formatMetricValue(info.details.metric, info.details.settled, locale)}
            </span>
          </span>
          <span aria-hidden="true" style={{ color: token.colorTextTertiary }}>·</span>
          <span className={styles.metricItem}>
            <span style={{ color: token.colorTextSecondary }}>
              {t('quota.recovery.reserved', undefined, ru ? 'Зарезервировано' : 'Reserved')}
            </span>
            <span className={styles.metricValue}>
              {formatMetricValue(info.details.metric, info.details.held, locale)}
            </span>
          </span>
          <span aria-hidden="true" style={{ color: token.colorTextTertiary }}>·</span>
          <span className={styles.metricItem}>
            <span style={{ color: token.colorTextSecondary }}>
              {t('quota.recovery.available', undefined, ru ? 'Доступно' : 'Available')}
            </span>
            <span className={styles.metricValue}>
              {formatMetricValue(info.details.metric, info.details.available, locale)}
            </span>
          </span>
        </div>
      )}

      {info.isAncestorBottleneck && (
        <div className={styles.resetMeta} style={{ color: token.colorTextSecondary }}>
          {t(
            'quota.recovery.parentHealth',
            { health: formatParentHealthLabel(info.parentHealth, locale) },
            ru
              ? `Состояние пула: ${formatParentHealthLabel(info.parentHealth, locale)}`
              : `Pool health: ${formatParentHealthLabel(info.parentHealth, locale)}`,
          )}
        </div>
      )}

      {resetLabel && (
        <div className={styles.resetMeta} style={{ color: token.colorTextSecondary }}>
          {t(
            'quota.recovery.resetsAt',
            { time: resetLabel },
            ru ? `Сброс лимита: ${resetLabel}` : `Resets at: ${resetLabel}`,
          )}
        </div>
      )}

      {boostState === 'pending' && (
        <div
          role="status"
          aria-live="polite"
          className={styles.statusNotice}
          style={{
            background: token.colorBgContainer,
            border: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <UIIcon name="clock" style={{ color: token.colorPrimary }} />
          <span>
            {coalesced
              ? t(
                  'quota.recovery.boostPendingCoalesced',
                  undefined,
                  ru
                    ? 'Запрос на увеличение уже отправлен — ожидает проверки (Activity)'
                    : 'Boost requested — pending review (merged with existing request in Activity)',
                )
              : t(
                  'quota.recovery.boostPending',
                  undefined,
                  ru
                    ? 'Запрос на увеличение отправлен — ожидает проверки (Activity)'
                    : 'Boost requested — pending review (tracked in Activity)',
                )}
          </span>
        </div>
      )}

      {boostState === 'error' && boostError && (
        <div role="alert">
          <UITypographyText type="danger">{boostError}</UITypographyText>
        </div>
      )}

      <div className={styles.actions}>
        {projectId && (
          <UIButton
            size="small"
            variant="primary"
            className={styles.actionButton}
            disabled={boostState === 'pending' || boostMutation.isLoading}
            loading={boostMutation.isLoading}
            onClick={() => void handleRequestBoost()}
          >
            {boostState === 'pending'
              ? t('quota.recovery.boostPendingButton', undefined, ru ? 'Ожидает проверки' : 'Pending review')
              : t('quota.recovery.requestBoost', undefined, ru ? 'Запросить временное увеличение' : 'Request temporary boost')}
          </UIButton>
        )}

        {info.resumable && onResume && (
          <UIButton
            size="small"
            className={styles.actionButton}
            icon={<UIIcon name="play-circle" size="sm" />}
            onClick={onResume}
          >
            {t('quota.recovery.resume', undefined, ru ? 'Продолжить' : 'Resume')}
          </UIButton>
        )}

        {info.isStorageHit && projectId && (
          <UIButton
            size="small"
            className={styles.actionButton}
            icon={<UIIcon name="folder-open" size="sm" />}
            onClick={() => setCleanupOpen(true)}
          >
            {t(
              'quota.recovery.manageFiles',
              undefined,
              ru ? 'Управление файлами / освободить место' : 'Manage files / Free space',
            )}
          </UIButton>
        )}
      </div>

      {info.isStorageHit && (
        <StorageCleanupDrawer
          open={cleanupOpen}
          projectId={projectId}
          onClose={() => setCleanupOpen(false)}
          onCleaned={onQuotaRefresh}
        />
      )}
    </div>
  );
}
