import * as React from 'react';
import {
  UIButton,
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
  useData,
  useKeyboardList,
  usePluginI18n,
  type UIStatusMarkTone,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type AuditDetectorId,
  type AuditDetectorSummary,
  type AuditResponse,
  type AuditSeverity,
} from '../../contracts/index.js';
import {
  AuditRuleDrawer,
  getAuditDetectorTitle,
  getAuditRuleGuidance,
  getAuditRuleTitle,
  type AuditRuleGroup,
} from './AuditRuleDrawer';
import {
  resolveAuditFilter,
  type AuditScopeFilter,
  type QualityUrlParams,
  type TranslateFn,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface AuditViewProps {
  urlFilter: string | null;
  urlRule: string | null;
  refreshToken?: number;
  onUpdateParams: (
    patch: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
}

const DETECTOR_ORDER: readonly AuditDetectorId[] = [
  'dead-checks',
  'uncovered-surface',
  'zone-drift',
  'ci-semantics',
];

const SEVERITY_RANK: Record<AuditSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

function localizeAuditReason(reason: string | undefined, t: TranslateFn): string {
  if (!reason) {
    return t(
      'audit.unavailable.desc',
      undefined,
      'Install kb-devkit with audit support and configure devkit.yaml in the repository root.',
    );
  }
  if (/no devkit\.yaml/i.test(reason)) {
    return t('provider.reason.noDevkitConfig', undefined, 'No devkit.yaml found in workspace root.');
  }
  if (/not installed/i.test(reason)) {
    return t('provider.reason.noDevkitBinary', undefined, 'kb-devkit binary is not installed in PATH.');
  }
  if (/does not support the audit command/i.test(reason)) {
    return t(
      'audit.unavailable.unsupported',
      undefined,
      'The installed kb-devkit binary does not include check audit support yet.',
    );
  }
  return reason;
}

function getOrderedDetectors(detectors: AuditDetectorSummary[]): AuditDetectorSummary[] {
  const byId = new Map<AuditDetectorId, AuditDetectorSummary>();
  for (const d of detectors) {
    byId.set(d.id, d);
  }
  return DETECTOR_ORDER.flatMap((id) => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
}

function groupAuditFindings(
  detectors: AuditDetectorSummary[],
  scopeFilter: AuditScopeFilter,
  selectedDetector: AuditDetectorId | null,
): AuditRuleGroup[] {
  const groups = new Map<string, AuditRuleGroup>();

  for (const detector of detectors) {
    if (selectedDetector && detector.id !== selectedDetector) {
      continue;
    }
    for (const finding of detector.findings) {
      if (scopeFilter === 'active' && finding.baselined) {
        continue;
      }
      if (scopeFilter === 'baselined' && !finding.baselined) {
        continue;
      }
      const key = `${detector.id}::${finding.id}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          id: finding.id,
          detector: detector.id,
          severity: finding.severity,
          findings: [],
          activeCount: 0,
          baselinedCount: 0,
        };
        groups.set(key, group);
      }
      group.findings.push(finding);
      if (finding.baselined) {
        group.baselinedCount += 1;
      } else {
        group.activeCount += 1;
      }
      if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[group.severity]) {
        group.severity = finding.severity;
      }
    }
  }

  return [...groups.values()].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const countDiff = b.findings.length - a.findings.length;
    if (countDiff !== 0) {
      return countDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function buildVerdict(
  data: AuditResponse,
  t: TranslateFn,
): { tone: UIStatusMarkTone; label: string } {
  if (data.summary.errors > 0) {
    return {
      tone: 'error',
      label: t('audit.verdict.errors', {
        errors: data.summary.errors,
        warnings: data.summary.warnings,
      }),
    };
  }
  if (data.summary.warnings > 0) {
    return {
      tone: 'warning',
      label: t('audit.verdict.warnings', { warnings: data.summary.warnings }),
    };
  }
  if (data.summary.baselined > 0) {
    return {
      tone: 'success',
      label: t('audit.verdict.cleanWithBaseline', {
        baselined: data.summary.baselined,
      }),
    };
  }
  return {
    tone: 'success',
    label: t('audit.verdict.clean', {
      clean: data.summary.detectorsClean,
      total: data.summary.detectorsTotal,
    }),
  };
}

function resolveDetectorStripItem(
  detector: AuditDetectorSummary,
  t: TranslateFn,
): { tone: UIStatusMarkTone; label: string; muted: boolean } {
  const activeCount = detector.errors + detector.warnings + detector.info;
  if (detector.status === 'error') {
    return {
      tone: 'error',
      label: t('audit.detector.statusCount', { count: activeCount }),
      muted: false,
    };
  }
  if (detector.status === 'warning') {
    return {
      tone: 'warning',
      label: t('audit.detector.statusCount', { count: activeCount }),
      muted: false,
    };
  }
  if (detector.baselined > 0) {
    return {
      tone: 'default',
      label: t('audit.detector.statusBaselined', { count: detector.baselined }),
      muted: true,
    };
  }
  return {
    tone: 'success',
    label: t('audit.detector.statusClean', undefined, 'No issues'),
    muted: false,
  };
}

function resolveRuleStatusMark(
  group: AuditRuleGroup,
  t: TranslateFn,
): {
  tone: UIStatusMarkTone;
  label: string;
  muted: boolean;
  secondaryLabel?: string;
} {
  const baseTone: UIStatusMarkTone =
    group.severity === 'error'
      ? 'error'
      : group.severity === 'warning'
        ? 'warning'
        : 'info';

  if (group.activeCount > 0) {
    return {
      tone: baseTone,
      label: t('audit.rule.activeCount', { count: group.activeCount }),
      muted: false,
      secondaryLabel:
        group.baselinedCount > 0
          ? t('audit.rule.plusBaselined', { count: group.baselinedCount })
          : undefined,
    };
  }
  return {
    tone: baseTone,
    label: t('audit.rule.baselinedCount', { count: group.baselinedCount }),
    muted: true,
  };
}

function renderEmptyAuditState(
  scopeFilter: AuditScopeFilter,
  selectedDetector: AuditDetectorId | null,
  baselinedTotal: number,
  onSwitchToBaselined: () => void,
  onClearDetector: () => void,
  t: TranslateFn,
) {
  if (selectedDetector) {
    return (
      <section className={styles.panelSurface}>
        <UIEmptyState
          title={t('audit.empty.detectorCleanTitle', undefined, 'No findings in this category')}
          description={t(
            'audit.empty.detectorCleanDesc',
            undefined,
            'Clear the category filter or switch scope to review other audit checks.',
          )}
          action={
            <UIButton variant="default" size="small" onClick={onClearDetector}>
              {t('audit.filter.clearCategory', undefined, 'Show all categories')}
            </UIButton>
          }
        />
      </section>
    );
  }
  if (scopeFilter === 'active' && baselinedTotal > 0) {
    return (
      <section className={styles.panelSurface}>
        <UIEmptyState
          title={t('audit.empty.activeCleanTitle', undefined, 'No new regressions')}
          description={t('audit.empty.activeCleanWithBaseline', { count: baselinedTotal })}
          action={
            <UIButton variant="default" size="small" onClick={onSwitchToBaselined}>
              {t('audit.empty.viewBaselined', { count: baselinedTotal })}
            </UIButton>
          }
        />
      </section>
    );
  }
  return (
    <section className={styles.panelSurface}>
      <UIEmptyState
        title={t('audit.empty.allCleanTitle', undefined, 'All checks look healthy')}
        description={t(
          'audit.empty.allCleanDesc',
          undefined,
          'No unused checks, coverage gaps, zone drift, or CI mismatches detected.',
        )}
      />
    </section>
  );
}

export function AuditView({
  urlFilter,
  urlRule,
  refreshToken,
  onUpdateParams,
}: AuditViewProps) {
  const { t } = usePluginI18n('@kb-labs/quality');
  const scopeFilter = resolveAuditFilter(urlFilter);
  const [selectedDetector, setSelectedDetector] = React.useState<AuditDetectorId | null>(null);
  const [forceRefresh, setForceRefresh] = React.useState(false);

  const includeBaselined = scopeFilter === 'baselined' || scopeFilter === 'all';

  const queryParams = React.useMemo(() => {
    const next: Record<string, string> = {};
    if (includeBaselined) {
      next.includeBaselined = 'true';
    }
    if (forceRefresh) {
      next.refresh = 'true';
    }
    return Object.keys(next).length > 0 ? next : undefined;
  }, [forceRefresh, includeBaselined]);

  const { data, isLoading, isError, isFetching, error, refetch } = useData<AuditResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.AUDIT}`,
    queryParams ? { params: queryParams } : undefined,
  );

  const lastRefreshTokenRef = React.useRef(refreshToken);
  React.useEffect(() => {
    if (refreshToken !== undefined && refreshToken !== lastRefreshTokenRef.current) {
      lastRefreshTokenRef.current = refreshToken;
      void refetch();
    }
  }, [refetch, refreshToken]);

  const handleHardRetry = React.useCallback(() => {
    if (forceRefresh) {
      void refetch();
    } else {
      setForceRefresh(true);
    }
  }, [forceRefresh, refetch]);

  const orderedDetectors = React.useMemo(
    () => (data ? getOrderedDetectors(data.detectors) : []),
    [data],
  );

  const ruleGroups = React.useMemo(
    () => groupAuditFindings(orderedDetectors, scopeFilter, selectedDetector),
    [orderedDetectors, scopeFilter, selectedDetector],
  );

  const selectedGroup = React.useMemo(() => {
    if (!urlRule) {
      return null;
    }
    return ruleGroups.find((g) => g.id === urlRule || g.key === urlRule) ?? null;
  }, [ruleGroups, urlRule]);

  const { onKeyDown } = useKeyboardList({
    count: ruleGroups.length,
    vimKeys: true,
    enabled: !selectedGroup,
    onSelect: (idx) => {
      const target = ruleGroups[idx];
      if (target) {
        onUpdateParams({ rule: target.id });
      }
    },
    onEscape: () => {
      if (urlRule) {
        onUpdateParams({ rule: null });
      }
    },
  });

  if (isLoading && !data) {
    return <UISkeletonList rows={4} sections={2} />;
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('audit.loadErrorTitle', undefined, 'Could not load check audit')}
        description={formatErrorMessage(
          error,
          t('audit.loadErrorDesc', undefined, 'The audit endpoint did not respond.'),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={handleHardRetry}
      />
    );
  }

  if (!data) {
    return <UISkeletonList rows={4} sections={2} />;
  }

  if (data.status === 'unavailable') {
    return (
      <section className={styles.panelSurface}>
        <UIEmptyState
          title={t('audit.unavailable.title', undefined, 'Check audit is unavailable')}
          description={localizeAuditReason(data.reason, t)}
          action={
            <UIButton
              variant="default"
              size="small"
              icon={<UIIcon name="refresh" />}
              loading={isFetching}
              onClick={handleHardRetry}
            >
              {t('common.refresh', undefined, 'Refresh')}
            </UIButton>
          }
        />
      </section>
    );
  }

  if (data.status === 'error') {
    return (
      <UIErrorState
        layout="panel"
        title={t('audit.loadErrorTitle', undefined, 'Could not load check audit')}
        description={localizeAuditReason(data.reason, t)}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={handleHardRetry}
      />
    );
  }

  const verdict = buildVerdict(data, t);
  const activeTotal = data.summary.total;
  const baselinedTotal = data.summary.baselined;
  const allTotal = activeTotal + baselinedTotal;
  const totalItems = ruleGroups.reduce((sum, g) => sum + g.findings.length, 0);

  const segmentedOptions = [
    {
      label: t('audit.filter.active', { count: activeTotal }),
      value: 'active',
    },
    ...(baselinedTotal > 0
      ? [
          {
            label: t('audit.filter.baselined', { count: baselinedTotal }),
            value: 'baselined',
          },
          {
            label: t('audit.filter.all', { count: allTotal }),
            value: 'all',
          },
        ]
      : []),
  ];

  const handleDetectorClick = (detector: AuditDetectorSummary) => {
    setSelectedDetector((prev) => {
      if (prev === detector.id) {
        return null;
      }
      return detector.id;
    });
    const activeCount = detector.errors + detector.warnings + detector.info;
    if (scopeFilter === 'active' && activeCount === 0 && detector.baselined > 0) {
      onUpdateParams({ filter: 'baselined', rule: null });
    } else if (urlRule) {
      onUpdateParams({ rule: null });
    }
  };

  return (
    <div
      className={[styles.viewStack, styles.keyboardSurface].join(' ')}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <section className={styles.panelSurface}>
        <div className={styles.verdictStrip}>
          <div className={styles.verdictMain}>
            <UIStatusMark tone={verdict.tone} label={verdict.label} />
          </div>
          <div className={styles.verdictMeta}>
            {data.scannedSha && (
              <span className={styles.shaChip}>{formatShortSha(data.scannedSha)}</span>
            )}
            <UITimestamp value={data.checkedAt} mode="relative" />
          </div>
        </div>
        {orderedDetectors.length > 0 && (
          <div className={styles.auditDetectorStrip}>
            {orderedDetectors.map((detector) => {
              const stripItem = resolveDetectorStripItem(detector, t);
              const isSelected = selectedDetector === detector.id;
              return (
                <button
                  key={detector.id}
                  type="button"
                  aria-pressed={isSelected}
                  className={[
                    styles.auditDetectorButton,
                    isSelected && styles.auditDetectorButtonActive,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => handleDetectorClick(detector)}
                >
                  <span className={styles.auditDetectorName}>
                    {getAuditDetectorTitle(detector.id, t)}
                  </span>
                  <UIStatusMark
                    tone={stripItem.tone}
                    muted={stripItem.muted}
                    label={stripItem.label}
                  />
                </button>
              );
            })}
          </div>
        )}
      </section>

      <UIFilterBar
        primary={
          <UISegmented
            size="small"
            value={scopeFilter}
            options={segmentedOptions}
            onChange={(val) => {
              const next = String(val) as AuditScopeFilter;
              onUpdateParams({ filter: next === 'active' ? null : next, rule: null });
            }}
          />
        }
        meta={
          <span className={styles.auditFilterMeta}>
            {selectedDetector && (
              <UITag
                variant="neutral"
                closable
                onClose={() => setSelectedDetector(null)}
              >
                {getAuditDetectorTitle(selectedDetector, t)}
              </UITag>
            )}
            <span>
              {t('audit.filter.summaryCount', {
                rules: ruleGroups.length,
                items: totalItems,
              })}
            </span>
          </span>
        }
      />

      {ruleGroups.length === 0 ? (
        renderEmptyAuditState(
          scopeFilter,
          selectedDetector,
          baselinedTotal,
          () => onUpdateParams({ filter: 'baselined', rule: null }),
          () => setSelectedDetector(null),
          t,
        )
      ) : (
        <section className={styles.panelSurface}>
          <div className={styles.previewList}>
            {ruleGroups.map((group) => {
              const statusMark = resolveRuleStatusMark(group, t);
              return (
                <div
                  key={group.key}
                  role="button"
                  tabIndex={0}
                  className={styles.auditRuleRow}
                  onClick={() => onUpdateParams({ rule: group.id })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onUpdateParams({ rule: group.id });
                    }
                  }}
                >
                  <div className={styles.standardMain}>
                    <span className={styles.standardTitle}>
                      {getAuditRuleTitle(group.id, t)}
                    </span>
                    <p className={styles.auditRuleRationale}>
                      {getAuditRuleGuidance(group.id, t)}
                    </p>
                    <div className={styles.auditRuleProvenance}>
                      <span>{getAuditDetectorTitle(group.detector, t)}</span>
                    </div>
                  </div>
                  <div className={styles.auditRuleStatusCol}>
                    <UIStatusMark
                      tone={statusMark.tone}
                      muted={statusMark.muted}
                      label={statusMark.label}
                    />
                    {statusMark.secondaryLabel && (
                      <span className={styles.auditRuleSecondaryCount}>
                        {statusMark.secondaryLabel}
                      </span>
                    )}
                  </div>
                  <span className={styles.auditRuleChevron} aria-hidden="true">
                    <UIIcon name="chevron-right" size="xs" />
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <AuditRuleDrawer
        group={selectedGroup}
        onClose={() => onUpdateParams({ rule: null })}
      />
    </div>
  );
}
