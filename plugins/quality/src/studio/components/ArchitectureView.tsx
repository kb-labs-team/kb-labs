import * as React from 'react';
import {
  UIAccordion,
  UIButton,
  UICodeBlock,
  UIErrorState,
  UISkeletonList,
  UIStatusMark,
  UITable,
  UITag,
  formatErrorMessage,
  useData,
  usePluginI18n,
  type SupportedStudioLocale,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type ArchitectureResponse,
  type ArchitectureViolationItem,
  type ArchitectureZoneNode,
} from '../../contracts/index.js';
import { ArchitectureLayerStack } from './ArchitectureLayerStack';
import {
  getLocalizedViolationHint,
  getLocalizedViolationMessage,
  type QualityTabKey,
  type QualityUrlParams,
  type TranslateFn,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface ArchitectureViewProps {
  focusedZoneId: string | null;
  canManage: boolean;
  refreshToken?: number;
  onFocusZone: (zoneId: string | null) => void;
  onOpenSettings: () => void;
  onNavigateTab: (
    tab: QualityTabKey,
    extra?: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
}

const STARTER_ZONES_SNIPPET = JSON.stringify(
  {
    plugins: {
      quality: {
        zones: [
          { id: 'core', label: 'Core', layer: 0, globs: ['core/**'], allowOnly: [] },
          { id: 'sdk', label: 'SDK', layer: 1, globs: ['sdk/**'], allowOnly: ['core'] },
          {
            id: 'plugins',
            label: 'Plugins',
            layer: 2,
            globs: ['plugins/**'],
            allowOnly: ['sdk'],
            isolateSiblings: true,
          },
        ],
      },
    },
  },
  null,
  2,
);

function renderUnconfiguredCallout(
  canManage: boolean,
  onOpenSettings: () => void,
  t: TranslateFn,
): React.ReactNode {
  return (
    <section className={styles.calloutBanner}>
      <div className={styles.calloutTopRow}>
        <div className={styles.calloutTextGroup}>
          <span className={styles.calloutTitle}>
            {t(
              'architecture.unconfigured.title',
              undefined,
              'Zones inferred from top-level directories',
            )}
          </span>
          <p className={styles.calloutDesc}>
            {t(
              'architecture.unconfigured.desc',
              undefined,
              'Define explicit architectural layers and allowed import directions in kb.config.jsonc (plugins.quality) or devkit.yaml to enforce boundaries.',
            )}
          </p>
        </div>
        {canManage && (
          <UIButton variant="default" size="small" onClick={onOpenSettings}>
            {t('architecture.unconfigured.configureBtn', undefined, 'Configure zones')}
          </UIButton>
        )}
      </div>
      {!canManage && (
        <UIAccordion
          ghost
          size="small"
          items={[
            {
              key: 'starter-snippet',
              label: t(
                'architecture.unconfigured.snippetLabel',
                undefined,
                'Starter kb.config.jsonc (plugins.quality) zone policy',
              ),
              children: (
                <UICodeBlock
                  code={STARTER_ZONES_SNIPPET}
                  language="json"
                  copyable
                  wrappable
                />
              ),
            },
          ]}
        />
      )}
    </section>
  );
}

function buildArchitectureColumns(
  onNavigateTab: ArchitectureViewProps['onNavigateTab'],
  locale: SupportedStudioLocale,
  t: TranslateFn,
): UITableColumn<ArchitectureViolationItem>[] {
  return [
    {
      key: 'direction',
      title: t('architecture.col.direction', undefined, 'Boundary'),
      width: '24%',
      render: (_val, record) => (
        <div className={styles.cellStack}>
          <span className={styles.cellPrimary}>
            {`${record.fromZoneLabel} → ${record.toZoneLabel}`}
          </span>
          <span className={styles.cellSecondaryWrap}>
            {record.fromPackage && record.toPackage
              ? `${record.fromPackage} → ${record.toPackage}`
              : getLocalizedViolationMessage(record.message, locale, t)}
          </span>
        </div>
      ),
    },
    {
      key: 'file',
      title: t('architecture.col.file', undefined, 'Source file'),
      width: '34%',
      render: (_val, record) => {
        const localizedHint = getLocalizedViolationHint(record.hint, locale, t);
        return (
          <div className={styles.cellStack}>
            <span className={[styles.cellPrimary, styles.tableMonoWrap].join(' ')}>
              {record.line ? `${record.file}:${record.line}` : record.file}
            </span>
            {localizedHint && <span className={styles.cellSecondaryWrap}>{localizedHint}</span>}
          </div>
        );
      },
    },
    {
      key: 'specifier',
      title: t('architecture.col.specifier', undefined, 'Import specifier'),
      width: '22%',
      render: (_val, record) => (
        <span className={[styles.cellPrimary, styles.tableMonoWrap].join(' ')}>
          {record.specifier}
        </span>
      ),
    },
    {
      key: 'status',
      title: t('architecture.col.status', undefined, 'Governance status'),
      width: '20%',
      render: (_val, record) => (
        <div className={styles.zonePills}>
          <UITag variant={record.status === 'breached' ? 'error' : 'warning'}>
            {record.status === 'breached'
              ? t('architecture.status.breached', undefined, 'Active breach')
              : t('architecture.status.underCeiling', undefined, 'Under ceiling')}
          </UITag>
          {record.status === 'under-ceiling' && (
            <UIButton
              variant="link"
              size="small"
              onClick={(e) => {
                e.stopPropagation();
                onNavigateTab('standards', {
                  filter: 'under-ceiling',
                  standard: record.standardId || null,
                });
              }}
            >
              {t('architecture.status.viewStandards', undefined, 'Standards →')}
            </UIButton>
          )}
        </div>
      ),
    },
  ];
}

export function ArchitectureView({
  focusedZoneId,
  canManage,
  refreshToken,
  onFocusZone,
  onOpenSettings,
  onNavigateTab,
}: ArchitectureViewProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const { data, isLoading, isError, error, refetch } = useData<ArchitectureResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.ARCHITECTURE}`,
  );

  const lastRefreshTokenRef = React.useRef(refreshToken);
  React.useEffect(() => {
    if (refreshToken !== undefined && refreshToken !== lastRefreshTokenRef.current) {
      lastRefreshTokenRef.current = refreshToken;
      void refetch();
    }
  }, [refetch, refreshToken]);

  if (isLoading && !data) {
    return <UISkeletonList rows={4} sections={2} />;
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('architecture.loadErrorTitle', undefined, 'Could not load architectural topology')}
        description={formatErrorMessage(
          error,
          t(
            'architecture.loadErrorDesc',
            undefined,
            'The architecture boundary endpoint did not respond.',
          ),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void refetch()}
      />
    );
  }

  if (!data) {
    return <UISkeletonList rows={4} sections={2} />;
  }

  const orderedZones = [...data.zones].sort(
    (a, b) => a.layer - b.layer || a.label.localeCompare(b.label),
  );
  const zoneById = new Map<string, ArchitectureZoneNode>(orderedZones.map((z) => [z.id, z]));
  const focusedZone = focusedZoneId ? zoneById.get(focusedZoneId) ?? null : null;

  const filteredBreaches = focusedZone
    ? data.breaches.filter(
        (b) => b.fromZoneId === focusedZone.id || b.toZoneId === focusedZone.id,
      )
    : data.breaches;

  const focusedPackageSet = focusedZone ? new Set(focusedZone.packages) : null;
  const filteredCycles = focusedPackageSet
    ? data.cycles.filter((c) => c.packages.some((pkg) => focusedPackageSet.has(pkg)))
    : data.cycles;

  const columns = buildArchitectureColumns(onNavigateTab, locale, t);

  return (
    <div className={styles.viewStack}>
      {!data.configured && renderUnconfiguredCallout(canManage, onOpenSettings, t)}

      <ArchitectureLayerStack
        orderedZones={orderedZones}
        zoneById={zoneById}
        focusedZone={focusedZone}
        onFocusZone={onFocusZone}
      />

      {filteredBreaches.length === 0 && filteredCycles.length === 0 ? (
        <div className={styles.cleanStrip}>
          <UIStatusMark
            tone="success"
            label={
              focusedZone
                ? t('architecture.clean.focused', { zone: focusedZone.label })
                : t(
                    'architecture.clean.all',
                    undefined,
                    'All zone boundaries and dependency directions hold with zero circular dependencies.',
                  )
            }
          />
        </div>
      ) : (
        <>
          {filteredCycles.length > 0 && (
            <section className={styles.panelSurface}>
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>
                  {t('architecture.cycles.title', { count: filteredCycles.length })}
                </h2>
              </div>
              <div className={styles.cycleList}>
                {filteredCycles.map((cycle, idx) => (
                  <div key={`cycle-${idx}`} className={styles.cycleRow}>
                    <span className={[styles.cellPrimary, styles.tableMonoWrap].join(' ')}>
                      {[...cycle.packages, cycle.packages[0]].filter(Boolean).join(' → ')}
                    </span>
                    <UITag variant={cycle.status === 'breached' ? 'error' : 'warning'}>
                      {cycle.status === 'breached'
                        ? t('architecture.status.breached', undefined, 'Active breach')
                        : t('architecture.status.underCeiling', undefined, 'Under ceiling')}
                    </UITag>
                  </div>
                ))}
              </div>
            </section>
          )}

          {filteredBreaches.length > 0 && (
            <section className={[styles.panelSurface, styles.tablePanelSurface].join(' ')}>
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>
                  {t('architecture.violations.title', { count: filteredBreaches.length })}
                </h2>
              </div>
              <UITable
                ariaLabel={t('architecture.violations.title', {
                  count: filteredBreaches.length,
                })}
                columns={columns}
                dataSource={filteredBreaches}
                rowKey="id"
                pagination={filteredBreaches.length > 15 ? { pageSize: 15 } : false}
                mobileCardRender={(record) => (
                  <div className={styles.mobileCardStack}>
                    <div className={styles.mobileCardTop}>
                      <span className={styles.cellPrimary}>
                        {`${record.fromZoneLabel} → ${record.toZoneLabel}`}
                      </span>
                      <UITag variant={record.status === 'breached' ? 'error' : 'warning'}>
                        {record.status === 'breached'
                          ? t('architecture.status.breached', undefined, 'Active breach')
                          : t('architecture.status.underCeiling', undefined, 'Under ceiling')}
                      </UITag>
                    </div>
                    <span className={[styles.cellSecondaryWrap, styles.tableMonoWrap].join(' ')}>
                      {record.line ? `${record.file}:${record.line}` : record.file}
                    </span>
                    <span className={[styles.cellSecondaryWrap, styles.tableMonoWrap].join(' ')}>
                      {record.specifier}
                    </span>
                  </div>
                )}
              />
            </section>
          )}
        </>
      )}

      {orderedZones.length > 0 && (
        <section className={styles.panelSurface}>
          <UIAccordion
            ghost
            items={[
              {
                key: 'zone-rules',
                label: t('architecture.rules.disclosure', { count: orderedZones.length }),
                children: (
                  <div className={styles.rulesGrid}>
                    {orderedZones.map((zone) => {
                      const allowedText =
                        zone.allowedTargets.length > 0
                          ? zone.allowedTargets
                              .map((id) => zoneById.get(id)?.label ?? id)
                              .join(', ')
                          : t('architecture.rules.none', undefined, 'None');
                      const forbiddenText =
                        zone.forbiddenTargets.length > 0
                          ? zone.forbiddenTargets
                              .map((id) => zoneById.get(id)?.label ?? id)
                              .join(', ')
                          : t('architecture.rules.none', undefined, 'None');

                      return (
                        <div key={`rules-${zone.id}`} className={styles.ruleCard}>
                          <span className={styles.cellPrimary}>
                            {`${zone.label} (${t('architecture.stack.layerLabel', { layer: zone.layer })})`}
                          </span>
                          <span className={styles.proseSecondaryWrap}>
                            {`${t('architecture.rules.allowedLabel', undefined, 'Allowed targets')}: ${allowedText} · ${t('architecture.rules.forbiddenLabel', undefined, 'Forbidden targets')}: ${forbiddenText}`}
                          </span>
                          {zone.packages.length > 0 && (
                            <span className={[styles.proseSecondaryWrap, styles.tableMonoWrap].join(' ')}>
                              {`${t('architecture.rules.packagesLabel', undefined, 'Packages')}: ${zone.packages.join(', ')}`}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ),
              },
            ]}
          />
        </section>
      )}
    </div>
  );
}
