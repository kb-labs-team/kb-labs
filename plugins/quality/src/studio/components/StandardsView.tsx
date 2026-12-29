import * as React from 'react';
import {
  UIButton,
  UICodeBlock,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UISegmented,
  UISkeletonList,
  UIStatusMark,
  UITag,
  UITimestamp,
  formatErrorMessage,
  formatShortSha,
  useAsyncAction,
  useData,
  useKeyboardList,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  matchesStandardRefId,
  type ProviderRefreshRequest,
  type ProviderRefreshResponse,
  type QualityStandardEntry,
  type RatchetMutationRequest,
  type RatchetMutationResponse,
  type StandardDomain,
  type StandardsResponse,
  type SyncRatchetExceptionsRequest,
  type SyncRatchetExceptionsResponse,
} from '../../contracts/index.js';
import { DebtCeilingMeter } from './DebtCeilingMeter';
import { RequestCeilingDrawer } from './RequestCeilingDrawer';
import { StandardViolationsDrawer } from './StandardViolationsDrawer';
import {
  getLocalizedProviderReason,
  getLocalizedStandardRationale,
  getLocalizedStandardTitle,
  getProviderLabel,
  resolveStandardsFilter,
  type QualityUrlParams,
  type StandardsFilterKind,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface StandardsViewProps {
  urlFilter: string | null;
  urlStandard: string | null;
  canManage: boolean;
  canTighten: boolean;
  refreshToken?: number;
  onUpdateParams: (
    patch: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
  onAfterMutate?: () => void;
}

const DOMAIN_ORDER: readonly StandardDomain[] = [
  'architecture',
  'modularity',
  'conventions',
  'hygiene',
];

export function StandardsView({
  urlFilter,
  urlStandard,
  canManage,
  canTighten,
  refreshToken,
  onUpdateParams,
  onAfterMutate,
}: StandardsViewProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const activeFilter = resolveStandardsFilter(urlFilter);
  const [readonlyPatch, setReadonlyPatch] = React.useState<string | null>(null);
  const [requestStandard, setRequestStandard] = React.useState<QualityStandardEntry | null>(null);

  const { data, isLoading, isError, error, refetch } = useData<StandardsResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.STANDARDS}`,
  );

  const syncRequestsMutation = useMutateData<
    SyncRatchetExceptionsRequest,
    SyncRatchetExceptionsResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.RATCHET_REQUESTS_SYNC}`, 'POST');
  const syncMutateRef = React.useRef(syncRequestsMutation.mutateAsync);
  syncMutateRef.current = syncRequestsMutation.mutateAsync;
  const refetchRef = React.useRef(refetch);
  refetchRef.current = refetch;
  const onAfterMutateRef = React.useRef(onAfterMutate);
  onAfterMutateRef.current = onAfterMutate;

  React.useEffect(() => {
    if (!canTighten) {
      return;
    }
    let cancelled = false;
    void syncMutateRef
      .current({})
      .then((res) => {
        if (!cancelled && res && res.approvedCount > 0) {
          const roOutcome = res.outcomes?.find(
            (item) => !item.isWorkspaceWritable && Boolean(item.patchJson),
          );
          if (roOutcome?.patchJson) {
            setReadonlyPatch(roOutcome.patchJson);
          }
          void refetchRef.current();
          onAfterMutateRef.current?.();
        }
      })
      .catch(() => {
        // Optional background reconciliation when Activity has no pending decisions
      });
    return () => {
      cancelled = true;
    };
  }, [canTighten, refreshToken]);

  const lastRefreshTokenRef = React.useRef(refreshToken);
  React.useEffect(() => {
    if (refreshToken !== undefined && refreshToken !== lastRefreshTokenRef.current) {
      lastRefreshTokenRef.current = refreshToken;
      void refetch();
    }
  }, [refetch, refreshToken]);

  const refreshProviderMutation = useMutateData<
    ProviderRefreshRequest,
    ProviderRefreshResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.PROVIDERS_REFRESH}`, 'POST');

  const ratchetMutation = useMutateData<
    RatchetMutationRequest,
    RatchetMutationResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.RATCHETS}`, 'POST');

  const refreshProviderAction = useAsyncAction(
    async (provider: 'devkit' | 'knip' | 'all') => {
      const res = await refreshProviderMutation.mutateAsync({ provider });
      await refetch();
      onAfterMutate?.();
      return res;
    },
    {
      successMessage: t('standards.provider.refreshSuccess', undefined, 'Provider scan refreshed'),
    },
  );

  const ratchetAction = useAsyncAction(
    async (req: RatchetMutationRequest) => {
      const res = await ratchetMutation.mutateAsync(req);
      if (!res.isWorkspaceWritable && res.patchJson) {
        setReadonlyPatch(res.patchJson);
      } else {
        setReadonlyPatch(null);
      }
      await refetch();
      onAfterMutate?.();
      return res;
    },
    {
      successMessage: (res) =>
        res.isWorkspaceWritable
          ? t('standards.action.updatedToast', undefined, 'Updated debt ceiling in .kb/quality.json')
          : null,
    },
  );

  const filteredStandards = React.useMemo(() => {
    if (!data) {
      return [];
    }
    return data.standards.filter((s) => {
      if (activeFilter === 'breached') {
        return s.status === 'breached' || s.newBreachCount > 0;
      }
      if (activeFilter === 'under-ceiling') {
        return s.enforcement === 'ceiling' || s.status === 'under-ceiling';
      }
      if (activeFilter === 'enforced') {
        return (s.enforcement === 'strict' && s.status === 'met') || s.status === 'diff-only';
      }
      return true;
    });
  }, [activeFilter, data]);

  const selectedStandard = React.useMemo(() => {
    if (!urlStandard || !data) {
      return null;
    }
    return data.standards.find((s) => matchesStandardRefId(s.id, urlStandard)) ?? null;
  }, [data, urlStandard]);

  const { onKeyDown } = useKeyboardList({
    count: filteredStandards.length,
    vimKeys: true,
    enabled: !selectedStandard,
    onSelect: (idx) => {
      const entry = filteredStandards[idx];
      if (entry) {
        onUpdateParams({ standard: entry.id });
      }
    },
    onEscape: () => {
      if (urlStandard) {
        onUpdateParams({ standard: null });
      }
    },
  });

  if (isLoading && !data) {
    return <UISkeletonList rows={4} sections={3} />;
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('standards.loadErrorTitle', undefined, 'Could not load engineering standards')}
        description={formatErrorMessage(
          error,
          t(
            'standards.loadErrorDesc',
            undefined,
            'The standards governance endpoint did not respond.',
          ),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void refetch()}
      />
    );
  }

  if (!data) {
    return <UISkeletonList rows={4} sections={3} />;
  }

  const knipProvider = data.providers.find((p) => p.id === 'knip');
  const devkitProvider = data.providers.find((p) => p.id === 'devkit');

  const getDomainTitle = (domain: StandardDomain): string => {
    switch (domain) {
      case 'architecture':
        return t('standards.domain.architecture', undefined, 'Architecture & boundaries');
      case 'modularity':
        return t('standards.domain.modularity', undefined, 'Modularity budgets');
      case 'conventions':
        return t('standards.domain.conventions', undefined, 'Code conventions');
      case 'hygiene':
        return t(
          'standards.domain.hygiene',
          undefined,
          'Dependencies & unused code (Knip)',
        );
    }
  };

  const getEnforcementLabel = (enforcement: QualityStandardEntry['enforcement']): string => {
    switch (enforcement) {
      case 'strict':
        return t('standards.enforcement.strict', undefined, 'Strict (0)');
      case 'ceiling':
        return t('standards.enforcement.ceiling', undefined, 'Debt ceiling');
      case 'diff-only':
        return t('standards.enforcement.diffOnly', undefined, 'New-code guard');
      case 'unavailable':
        return t('standards.enforcement.unavailable', undefined, 'Unavailable');
    }
  };

  const renderStandardStatus = (item: QualityStandardEntry) => {
    if (item.enforcement === 'ceiling' && item.ceilingCount !== null) {
      return (
        <div className={styles.standardStatusCol}>
          <DebtCeilingMeter
            currentCount={item.currentCount}
            ceilingCount={item.ceilingCount}
            initialCount={item.initialCount}
            locale={locale}
            t={t}
            compact
          />
          {item.newBreachCount > 0 && (
            <div className={styles.zonePills}>
              <UITag variant="error">
                {t('standards.status.newBreachesTag', { count: item.newBreachCount })}
              </UITag>
            </div>
          )}
        </div>
      );
    }

    if (item.status === 'met') {
      return (
        <UIStatusMark
          tone="success"
          label={t('standards.status.met', undefined, 'Enforced · 0 violations')}
        />
      );
    }
    if (item.status === 'breached') {
      return (
        <UIStatusMark
          tone="error"
          label={t('standards.status.breachedCount', { count: item.currentCount })}
        />
      );
    }
    if (item.status === 'diff-only') {
      return (
        <UIStatusMark
          tone="info"
          label={t('standards.status.diffOnly', undefined, 'Enforced on changed lines')}
        />
      );
    }
    if (item.status === 'not-scanned') {
      return (
        <UIStatusMark
          tone="default"
          muted
          label={t('standards.status.notScanned', undefined, 'Not scanned yet')}
        />
      );
    }
    if (item.status === 'error') {
      return (
        <UIStatusMark
          tone="error"
          label={
            item.errorMessage
              ? `${t('standards.status.error', undefined, 'Check error')} · ${item.errorMessage}`
              : t('standards.status.error', undefined, 'Check error')
          }
        />
      );
    }
    return (
      <UIStatusMark
        tone="warning"
        label={t('standards.status.unavailable', undefined, 'Provider unavailable')}
      />
    );
  };

  const renderStandardRow = (item: QualityStandardEntry) => {
    const showSetCeiling =
      canManage && item.canFreeze && item.currentCount > 0;
    const showRequestCeiling =
      !canManage && canTighten && item.canFreeze && item.currentCount > 0;
    const showTighten =
      canTighten &&
      item.canTighten &&
      item.ceilingCount !== null &&
      item.currentCount < item.ceilingCount &&
      item.currentCount > 0;
    const showLockStrict =
      canTighten && item.canLockStrict && item.currentCount === 0;

    const openDrawer = () => onUpdateParams({ standard: item.id });

    return (
      <div
        key={item.id}
        className={styles.standardRow}
        onClick={openDrawer}
      >
        <div
          role="button"
          tabIndex={0}
          className={styles.standardMain}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openDrawer();
            }
          }}
        >
          <span className={styles.standardTitle}>
            {getLocalizedStandardTitle(item, t)}
          </span>
          <p className={styles.standardRationale}>
            {getLocalizedStandardRationale(item, t)}
          </p>
          <div className={styles.standardProvenance}>
            <span className={styles.provenanceItem}>
              {getProviderLabel(item.provider, t)}
            </span>
            <span className={styles.provenanceItem}>
              {getEnforcementLabel(item.enforcement)}
            </span>
            {item.scannedSha && (
              <span className={[styles.provenanceItem, styles.monoText].join(' ')}>
                {formatShortSha(item.scannedSha)}
              </span>
            )}
            {item.lastCheckedAt && (
              <span className={styles.provenanceItem}>
                <UITimestamp value={item.lastCheckedAt} mode="relative" />
              </span>
            )}
          </div>
        </div>

        {renderStandardStatus(item)}

        <div
          className={styles.standardActionsCol}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {showSetCeiling && (
            <UIButton
              variant="default"
              size="small"
              loading={ratchetAction.isPending}
              onClick={() =>
                void ratchetAction.run({
                  action: 'freeze',
                  standardId: item.id,
                })
              }
            >
              {t('standards.action.setCeiling', {
                count: item.currentCount,
              })}
            </UIButton>
          )}

          {showRequestCeiling && (
            <UIButton
              variant="default"
              size="small"
              onClick={() => setRequestStandard(item)}
            >
              {t('standards.action.requestCeiling', {
                count: item.currentCount,
              })}
            </UIButton>
          )}

          {showTighten && item.ceilingCount !== null && (
            <UIButton
              variant="default"
              size="small"
              loading={ratchetAction.isPending}
              onClick={() =>
                void ratchetAction.run({
                  action: 'tighten',
                  standardId: item.id,
                })
              }
            >
              {t('standards.action.tighten', {
                from: item.ceilingCount,
                to: item.currentCount,
              })}
            </UIButton>
          )}

          {showLockStrict && (
            <UIButton
              variant="default"
              size="small"
              loading={ratchetAction.isPending}
              onClick={() =>
                void ratchetAction.run({
                  action: 'lock-strict',
                  standardId: item.id,
                })
              }
            >
              {t('standards.action.lockStrict', undefined, 'Lock strict (0)')}
            </UIButton>
          )}
        </div>
      </div>
    );
  };

  const renderKnipHeaderMeta = () => {
    if (!knipProvider) {
      return null;
    }
    return (
      <div className={styles.providerHeaderMeta}>
        {knipProvider.lastCheckedAt ? (
          <span>
            {`${t('standards.provider.lastChecked', undefined, 'Last checked')}: `}
            <UITimestamp value={knipProvider.lastCheckedAt} mode="relative" />
          </span>
        ) : (
          <UIStatusMark
            tone={knipProvider.status === 'unavailable' ? 'warning' : 'default'}
            muted={knipProvider.status === 'not-scanned'}
            label={
              knipProvider.status === 'unavailable'
                ? t('standards.status.unavailable', undefined, 'Provider unavailable')
                : t('standards.status.notScanned', undefined, 'Not scanned yet')
            }
          />
        )}
        {canTighten && knipProvider.available && (
          <UIButton
            variant="default"
            size="small"
            icon={<UIIcon name="refresh" />}
            loading={refreshProviderAction.isPending}
            onClick={() => void refreshProviderAction.run('knip')}
          >
            {t('standards.provider.refreshScan', undefined, 'Refresh scan')}
          </UIButton>
        )}
      </div>
    );
  };

  const resolveKnipEmptyNote = (): string => {
    if (!knipProvider) {
      return '';
    }
    const localizedKnipReason = getLocalizedProviderReason(knipProvider, t);
    if (knipProvider.status === 'unavailable' || knipProvider.status === 'error') {
      return t('standards.provider.unavailableNote', {
        provider: knipProvider.displayName,
        reason:
          localizedKnipReason ??
          t('standards.status.unavailable', undefined, 'Provider unavailable'),
      });
    }
    return (
      localizedKnipReason ??
      t('standards.provider.notScannedNote', {
        provider: knipProvider.displayName,
      })
    );
  };

  return (
    <div
      className={[styles.viewStack, styles.keyboardSurface].join(' ')}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <UIFilterBar
        primary={
          <UISegmented
            size="small"
            value={activeFilter}
            options={[
              { label: t('standards.filter.all', undefined, 'All'), value: 'all' },
              {
                label: t('standards.filter.breached', undefined, 'Breached'),
                value: 'breached',
              },
              {
                label: t('standards.filter.underCeiling', undefined, 'Under ceiling'),
                value: 'under-ceiling',
              },
              {
                label: t('standards.filter.enforced', undefined, 'Enforced'),
                value: 'enforced',
              },
            ]}
            onChange={(val) => {
              const next = String(val) as StandardsFilterKind;
              onUpdateParams({ filter: next === 'all' ? null : next });
            }}
          />
        }
        meta={t('standards.filter.count', { count: filteredStandards.length })}
      />

      {readonlyPatch && (
        <section className={styles.calloutBanner}>
          <div className={styles.calloutTopRow}>
            <span className={styles.calloutTitle}>
              {t(
                'standards.action.readonlyPatchTitle',
                undefined,
                'Workspace is read-only — apply this .kb/quality.json patch in Git',
              )}
            </span>
            <UIButton
              variant="text"
              size="small"
              onClick={() => setReadonlyPatch(null)}
            >
              {t('common.close', undefined, 'Close')}
            </UIButton>
          </div>
          <UICodeBlock code={readonlyPatch} language="json" copyable wrappable />
        </section>
      )}

      {filteredStandards.length === 0 &&
      !(activeFilter === 'all' && knipProvider) ? (
        <section className={styles.panelSurface}>
          <UIEmptyState
            title={t('standards.empty.title', undefined, 'No standards match this filter')}
            description={t(
              'standards.empty.desc',
              undefined,
              'Switch to All to review every active standard and check provider.',
            )}
          />
        </section>
      ) : (
        DOMAIN_ORDER.map((domain) => {
          const items = filteredStandards.filter((s) => s.domain === domain);
          const isHygieneSection = domain === 'hygiene';
          const showEmptyHygieneForKnip =
            isHygieneSection && activeFilter === 'all' && items.length === 0 && Boolean(knipProvider);

          if (items.length === 0 && !showEmptyHygieneForKnip) {
            return null;
          }

          const showDevkitHeaderNote =
            domain === 'architecture' &&
            devkitProvider &&
            (devkitProvider.status === 'error' ||
              (devkitProvider.status !== 'ready' && items.length === 0));

          const localizedDevkitReason = devkitProvider
            ? getLocalizedProviderReason(devkitProvider, t)
            : null;

          return (
            <section key={domain} className={styles.panelSurface}>
              <div className={styles.panelHeader}>
                <div className={styles.panelTitleGroup}>
                  <h2 className={styles.panelTitle}>{getDomainTitle(domain)}</h2>
                  {showDevkitHeaderNote && devkitProvider && (
                    <p
                      className={[styles.panelSubtitle, styles.domainProviderReason].join(' ')}
                    >
                      {localizedDevkitReason
                        ? t('standards.provider.unavailableNote', {
                            provider: devkitProvider.displayName,
                            reason: localizedDevkitReason,
                          })
                        : t('standards.provider.notScannedNote', {
                            provider: devkitProvider.displayName,
                          })}
                    </p>
                  )}
                </div>

                {isHygieneSection && renderKnipHeaderMeta()}
              </div>

              {showEmptyHygieneForKnip && knipProvider ? (
                <div className={styles.panelBody}>
                  <span className={styles.cellSecondaryWrap}>
                    {resolveKnipEmptyNote()}
                  </span>
                </div>
              ) : (
                <div className={styles.previewList}>
                  {items.map((item) => renderStandardRow(item))}
                </div>
              )}
            </section>
          );
        })
      )}

      <StandardViolationsDrawer
        standard={selectedStandard}
        canTighten={canTighten}
        onClose={() => onUpdateParams({ standard: null })}
      />

      <RequestCeilingDrawer
        standard={requestStandard}
        onClose={() => setRequestStandard(null)}
      />
    </div>
  );
}
