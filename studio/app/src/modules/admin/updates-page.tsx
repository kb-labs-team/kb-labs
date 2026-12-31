import * as React from 'react';
import { Link } from 'react-router-dom';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICheckbox,
  UIConfirmModal,
  UIPage,
  UIPageHeader,
  UISkeletonList,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import {
  KBError,
  useApplyPlatformUpdate,
  useCheckPlatformUpdates,
  usePlatformUpdates,
  useRestartHost,
  useRestartOperation,
  useUpdateOperation,
} from '@kb-labs/studio-data-client';
import { useLocale, useNativeAppUpdate, useShellBack } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './updates-page.module.css';

const INLINE_COMPAT_LIMIT = 5;
const INLINE_COMPAT_PREVIEW = 3;

function formatBytes(bytes: number | undefined): string | null {
  if (!bytes || bytes <= 0) {
    return null;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UpdatesPageProps {
  onReloadAssets?: () => void;
}

export function UpdatesPage({ onReloadAssets }: UpdatesPageProps = {}) {
  useShellBack({ hidden: true });
  const { t } = useLocale();
  const sources = useDataSources();
  const nativeUpdate = useNativeAppUpdate();

  const updatesQuery = usePlatformUpdates(sources.platform, true);
  const checkMutation = useCheckPlatformUpdates(sources.platform);
  const applyMutation = useApplyPlatformUpdate(sources.platform);
  const restartMutation = useRestartHost(sources.platform);

  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [ackChecked, setAckChecked] = React.useState(false);
  const [activeOpId, setActiveOpId] = React.useState<string | null>(null);
  const [restartOpId, setRestartOpId] = React.useState<string | null>(null);
  const [inFlightWork, setInFlightWork] = React.useState<{
    items: Array<{ kind: string; id: string; owningService: string }>;
    interruptCommand: string;
  } | null>(null);
  const [actionError, setActionError] = React.useState<{ code?: string; message: string; hint?: string } | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const handledRestartOpRef = React.useRef<string | null>(null);

  const data = updatesQuery.data;
  const opQuery = useUpdateOperation(
    sources.platform,
    activeOpId,
    Boolean(activeOpId),
  );
  const restartOpQuery = useRestartOperation(
    sources.platform,
    restartOpId,
    Boolean(restartOpId),
  );

  React.useEffect(() => {
    const phase = opQuery.data?.phase;
    if (
      phase === 'pendingRestart' ||
      phase === 'blocked' ||
      phase === 'failed' ||
      phase === 'rolledBack' ||
      phase === 'succeeded'
    ) {
      setActiveOpId(null);
      void updatesQuery.refetch();
    }
  }, [opQuery.data?.phase, updatesQuery]);

  React.useEffect(() => {
    const op = restartOpQuery.data;
    const status = op?.status;
    if (!status) {
      return;
    }
    if (status === 'rolled-back' || status === 'failed') {
      setRestartOpId(null);
      void updatesQuery.refetch();
      return;
    }
    if (status !== 'succeeded') {
      return;
    }
    if (handledRestartOpRef.current === op.operationId) {
      return;
    }
    handledRestartOpRef.current = op.operationId;
    setRestartOpId(null);

    const expectedTarget = op.targetVersion?.trim();
    const expectedPriorBoot = op.priorBootId?.trim();
    if (expectedTarget && op.runningVersion !== expectedTarget) {
      setActionError({
        code: 'KB_UPDATE_VERIFY_FAILED',
        message: op.runningVersion
          ? `Restart finished running ${op.runningVersion} instead of ${expectedTarget}.`
          : `Restart finished without reporting running version ${expectedTarget}.`,
      });
      void updatesQuery.refetch();
      return;
    }
    if ((expectedTarget || expectedPriorBoot) && !op.newBootId) {
      setActionError({
        code: 'KB_UPDATE_VERIFY_FAILED',
        message: 'Restart did not produce a new host boot identity.',
      });
      void updatesQuery.refetch();
      return;
    }
    if (expectedPriorBoot && op.newBootId === expectedPriorBoot) {
      setActionError({
        code: 'KB_UPDATE_VERIFY_FAILED',
        message: 'Restart did not produce a new host boot identity.',
      });
      void updatesQuery.refetch();
      return;
    }

    const completeReload = () => {
      void updatesQuery.refetch();
      if (onReloadAssets) {
        onReloadAssets();
      } else if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
        window.location.reload();
      }
    };

    if (!sources.platform.probeFreshHealth) {
      setActionError({
        code: 'KB_UPDATE_VERIFY_FAILED',
        message: 'Fresh gateway health probe is unavailable to verify restart completion.',
      });
      void updatesQuery.refetch();
      return;
    }
    void sources.platform
      .probeFreshHealth()
      .then((health) => {
        if (!health.bootId) {
          setActionError({
            code: 'KB_UPDATE_VERIFY_FAILED',
            message: 'Gateway health probe did not return a boot identity after restart.',
          });
          void updatesQuery.refetch();
          return;
        }
        if (expectedPriorBoot && health.bootId === expectedPriorBoot) {
          setActionError({
            code: 'KB_UPDATE_VERIFY_FAILED',
            message: 'Gateway health probe did not confirm a new boot identity after restart.',
          });
          void updatesQuery.refetch();
          return;
        }
        if (op.newBootId && health.bootId !== op.newBootId) {
          setActionError({
            code: 'KB_UPDATE_VERIFY_FAILED',
            message: 'Gateway health boot identity did not match the verified restart operation.',
          });
          void updatesQuery.refetch();
          return;
        }
        if (expectedTarget && (!health.platformVersion || health.platformVersion !== expectedTarget)) {
          setActionError({
            code: 'KB_UPDATE_VERIFY_FAILED',
            message: health.platformVersion
              ? `Gateway health reported ${health.platformVersion} instead of ${expectedTarget}.`
              : `Gateway health probe did not report platformVersion ${expectedTarget}.`,
          });
          void updatesQuery.refetch();
          return;
        }
        completeReload();
      })
      .catch(() => {
        setActionError({
          code: 'KB_UPDATE_VERIFY_FAILED',
          message: 'Could not verify gateway health after restart.',
        });
        void updatesQuery.refetch();
      });
  }, [restartOpQuery.data, sources.platform, updatesQuery, onReloadAssets]);

  const copyCommand = async (key: string, cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      setCopiedKey(null);
    }
  };

  if (updatesQuery.isLoading) {
    return (
      <UIPage width="narrow">
        <UIPageHeader
          title={t('admin.updates.title', undefined, 'Updates')}
          description={t('admin.updates.description', undefined, 'Track platform releases, compatibility, and desktop app updates.')}
        />
        <UISkeletonList rows={3} />
      </UIPage>
    );
  }

  if (updatesQuery.isError || !data) {
    return (
      <UIPage width="narrow">
        <UIPageHeader
          title={t('admin.updates.title', undefined, 'Updates')}
          description={t('admin.updates.description', undefined, 'Track platform releases, compatibility, and desktop app updates.')}
        />
        <UIAlert
          variant="error"
          showIcon
          message={t('admin.updates.loadError', undefined, 'Could not load update status.')}
          description={
            <UIButton size="small" onClick={() => void updatesQuery.refetch()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      </UIPage>
    );
  }

  const available = data.availableUpdate;
  const preflight = data.preflight;
  const hasBlockers = Boolean(preflight && preflight.blockingAdapters.length > 0);
  const hasPausedPlugins = Boolean(preflight && preflight.pausablePlugins.length > 0);
  const hasAutoUpdatable = Boolean(preflight && preflight.autoUpdatable.length > 0);
  const requiresUnsupportedPluginOps = hasPausedPlugins || hasAutoUpdatable;
  const isMajor = available?.upgradeClass === 'breaking-migration';
  const needsAck = isMajor || hasPausedPlugins;
  const downloadSize = formatBytes(available?.downloadBytes);

  const handleApply = async () => {
    if (!available) {
      return;
    }
    setActionError(null);
    try {
      const result = await applyMutation.mutateAsync({
        targetVersion: available.targetVersion,
        channel: available.channel,
        catalogDigest: available.catalogDigest,
        pauseIncompatiblePlugins: preflight?.pausablePlugins.map((p) => p.id) ?? [],
      });
      setConfirmOpen(false);
      setAckChecked(false);
      setActiveOpId(result.operationId);
    } catch (error) {
      if (error instanceof KBError) {
        setActionError({ code: error.code, message: error.message, hint: error.hint });
      } else {
        setActionError({ message: error instanceof Error ? error.message : String(error) });
      }
      setConfirmOpen(false);
    }
  };

  const handleRestart = async (interrupt = false) => {
    setActionError(null);
    const pendingOpId = data.activeOperation?.phase === 'pendingRestart'
      ? data.activeOperation.operationId
      : undefined;
    try {
      const result = await restartMutation.mutateAsync({
        interrupt,
        targetVersion: data.pendingRestart?.installedVersion ?? data.activeOperation?.targetVersion,
        ...(pendingOpId ? { operationId: pendingOpId } : {}),
      });
      setInFlightWork(null);
      setRestartOpId(result.operationId);
    } catch (error) {
      if (error instanceof KBError && (error.code === 'KB_RESTART_WORK_IN_FLIGHT' || error.code === 'KB_HOST_ACTIVE_WORK')) {
        const details = error.envelope?.details as { items?: Array<{ kind: string; id: string; owningService: string }>; interruptCommand?: string } | undefined;
        setInFlightWork({
          items: details?.items ?? [],
          interruptCommand: details?.interruptCommand ?? 'kb-create restart --interrupt',
        });
        return;
      }
      if (error instanceof KBError) {
        setActionError({ code: error.code, message: error.message, hint: error.hint });
      } else {
        setActionError({ message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const modeLabel =
    data.deploymentMode === 'local-managed'
      ? t('admin.updates.modeLocal', undefined, 'Local installation')
      : data.deploymentMode === 'container'
        ? t('admin.updates.modeContainer', undefined, 'Docker / Self-hosted')
        : t('admin.updates.modeDev', undefined, 'Development checkout');

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('admin.updates.title', undefined, 'Updates')}
        description={t('admin.updates.description', undefined, 'Track platform releases, compatibility, and desktop app updates.')}
      />

      {/* Tier 1: Quiet context metadata */}
      <div className={styles.metaRow}>
        <span>
          {t('admin.updates.currentVersion', undefined, 'Current:')}{' '}
          <span className={styles.versionMono}>{data.currentVersion}</span>
        </span>
        <span className={styles.pill}>{data.channel}</span>
        <span>{modeLabel}</span>
        {data.lastSuccessfulCheckAt && (
          <span>
            {t('admin.updates.lastChecked', undefined, 'Checked')}{' '}
            <UITimestamp value={data.lastSuccessfulCheckAt} />
          </span>
        )}
        {!(data.lastError && !available && !data.pendingRestart) && (
          <UIButton
            className={styles.checkBtn}
            size="small"
            disabled={!data.checkEnabled}
            loading={checkMutation.isPending}
            onClick={() => void checkMutation.mutateAsync()}
          >
            {t('admin.updates.checkNow', undefined, 'Check now')}
          </UIButton>
        )}
      </div>

      {data.lastError && (available || data.pendingRestart) && (
        <UIAlert
          variant="warning"
          showIcon
          className={styles.alertSpaced}
          message={data.lastError.message}
          description={data.lastError.hint}
        />
      )}

      {actionError && (
        <UIAlert
          variant="error"
          showIcon
          className={styles.alertSpaced}
          message={actionError.code ? `${actionError.code}: ${actionError.message}` : actionError.message}
          description={actionError.hint}
        />
      )}

      {/* Tier 2: Single dominant inset decision card */}
      {data.activeOperation?.phase === 'rolledBack' && (
        <div className={styles.panel} data-testid="updates-rolled-back-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {t('admin.updates.rolledBackTitle', { version: data.activeOperation.targetVersion }, 'Update to {version} rolled back')}
              </h2>
              <p className={styles.panelDesc}>
                {data.activeOperation.failureReason ?? t('admin.updates.rolledBackDesc', undefined, 'Health verification failed; the previous version and Marketplace lock were restored.')}
              </p>
            </div>
            <span className={`${styles.pill} ${styles.pillWarning}`}>
              {t('admin.updates.badgeRolledBack', undefined, 'Rolled back')}
            </span>
          </div>
        </div>
      )}

      {(data.activeOperation?.phase === 'failed' || data.activeOperation?.phase === 'blocked') && (
        <div className={styles.panel} data-testid="updates-failed-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {data.activeOperation.phase === 'blocked'
                  ? t('admin.updates.blockedTitle', { version: data.activeOperation.targetVersion }, 'Update to {version} blocked')
                  : t('admin.updates.failedTitle', { version: data.activeOperation.targetVersion }, 'Update to {version} failed')}
              </h2>
              <p className={styles.panelDesc}>
                {data.activeOperation.failureCode ? `${data.activeOperation.failureCode}: ` : ''}
                {data.activeOperation.failureReason ?? t('admin.updates.failedDesc', undefined, 'The previous version remains active and untouched.')}
              </p>
            </div>
            <span className={`${styles.pill} ${styles.pillError}`}>
              {data.activeOperation.phase === 'blocked'
                ? t('admin.updates.badgeBlocked', undefined, 'Blocked')
                : t('admin.updates.badgeFailed', undefined, 'Failed')}
            </span>
          </div>
          {data.activeOperation.nextCommand && (
            <div className={styles.commandBlock}>
              <code className={styles.commandCode}>{data.activeOperation.nextCommand}</code>
            </div>
          )}
        </div>
      )}

      {data.pendingRestart ? (
        <div className={styles.panel} data-testid="updates-pending-restart-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {t('admin.updates.pendingRestartTitle', { version: data.pendingRestart.installedVersion }, 'Restart required to finish {version}')}
              </h2>
              <p className={styles.panelDesc}>
                {t('admin.updates.pendingRestartDesc', { running: data.pendingRestart.runningVersion }, 'Staged and verified beside running {running}. Services have not been interrupted.')}
              </p>
            </div>
            {data.canSelfUpdate && (
              <UIButton
                variant="primary"
                loading={restartMutation.isPending || Boolean(restartOpId)}
                onClick={() => void handleRestart(false)}
              >
                {t('admin.updates.restartServices', undefined, 'Restart services')}
              </UIButton>
            )}
          </div>
        </div>
      ) : available ? (
        <div className={styles.panel} data-testid="updates-available-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {data.currentVersion} → {available.targetVersion}
                {downloadSize ? ` · ${downloadSize}` : ''}
              </h2>
              <p className={styles.panelDesc}>
                {isMajor
                  ? t('admin.updates.majorDesc', undefined, 'Major update. Review extension compatibility below before applying.')
                  : t('admin.updates.minorDesc', undefined, 'Compatible release ready to review and apply.')}
              </p>
            </div>
            {data.canSelfUpdate ? (
              <UIButton
                variant="primary"
                disabled={hasBlockers || requiresUnsupportedPluginOps || Boolean(activeOpId)}
                loading={applyMutation.isPending || Boolean(activeOpId)}
                onClick={() => {
                  setAckChecked(false);
                  setConfirmOpen(true);
                }}
              >
                {t('admin.updates.applyUpdate', { version: available.targetVersion }, 'Update to {version}')}
              </UIButton>
            ) : available.operatorCommands?.container && data.deploymentMode === 'container' ? (
              <UIButton
                variant="primary"
                onClick={() => void copyCommand('container', available.operatorCommands!.container)}
              >
                {copiedKey === 'container'
                  ? t('admin.updates.copied', undefined, 'Copied')
                  : t('admin.updates.copyCommand', undefined, 'Copy command')}
              </UIButton>
            ) : null}
          </div>

          {data.deploymentMode === 'container' && available.operatorCommands?.container && (
            <div className={styles.commandBlock}>
              <code className={styles.commandCode}>{available.operatorCommands.container}</code>
            </div>
          )}

          {data.canSelfUpdate && requiresUnsupportedPluginOps && !hasBlockers && (
            <UIAlert
              variant="warning"
              showIcon
              className={styles.alertSpacedSm}
              data-testid="updates-plugin-ops-blocked-alert"
              message={t(
                'admin.updates.pluginOpsUnsupportedTitle',
                undefined,
                'Self-update unavailable for affected plugins',
              )}
              description={t(
                'admin.updates.pluginOpsUnsupportedDesc',
                undefined,
                'Coordinated plugin updates and automatic pausing are not enabled yet. Update or disable the listed plugins in Marketplace first.',
              )}
            />
          )}

          {/* Compatibility preflight — 3 buckets */}
          {preflight && (() => {
            const visibleBlockers =
              preflight.blockingAdapters.length > INLINE_COMPAT_LIMIT
                ? preflight.blockingAdapters.slice(0, INLINE_COMPAT_PREVIEW)
                : preflight.blockingAdapters;
            const hiddenBlockers =
              preflight.blockingAdapters.length > INLINE_COMPAT_LIMIT
                ? preflight.blockingAdapters.slice(INLINE_COMPAT_PREVIEW)
                : [];
            const visiblePausable =
              preflight.pausablePlugins.length > INLINE_COMPAT_LIMIT
                ? preflight.pausablePlugins.slice(0, INLINE_COMPAT_PREVIEW)
                : preflight.pausablePlugins;
            const hiddenPausable =
              preflight.pausablePlugins.length > INLINE_COMPAT_LIMIT
                ? preflight.pausablePlugins.slice(INLINE_COMPAT_PREVIEW)
                : [];

            const renderBlockerRow = (item: typeof preflight.blockingAdapters[number]) => (
              <div key={item.id} className={styles.row} data-testid="preflight-blocker-row">
                <div className={styles.rowLead}>
                  <span className={styles.rowTitle}>
                    <span className={`${styles.marker} ${styles.markerError}`} />
                    {item.name} · {item.version}
                  </span>
                  <span className={styles.rowSub}>
                    {t('admin.updates.blockerReason', { reason: item.reason }, 'Blocks update: {reason}')}
                  </span>
                </div>
                <Link to={PLATFORM_ADMIN_PATHS.ADAPTERS}>
                  {t('admin.updates.openAdapters', undefined, 'Open Adapters →')}
                </Link>
              </div>
            );

            const renderPausableRow = (item: typeof preflight.pausablePlugins[number]) => (
              <div key={item.id} className={styles.row} data-testid="preflight-pause-row">
                <div className={styles.rowLead}>
                  <span className={styles.rowTitle}>
                    <span className={`${styles.marker} ${styles.markerWarning}`} />
                    {item.name} · {item.version}
                  </span>
                  <span className={styles.rowSub}>
                    {t('admin.updates.pauseDesc', undefined, 'Will be paused (data and settings preserved) until a compatible version is released.')}
                  </span>
                </div>
                <span className={`${styles.pill} ${styles.pillWarning}`}>
                  {t('admin.updates.willPause', undefined, 'Will pause')}
                </span>
              </div>
            );

            return (
              <>
                {visibleBlockers.map(renderBlockerRow)}
                {hiddenBlockers.length > 0 && (
                  <div className={styles.row}>
                    <UIAccordion
                      items={[
                        {
                          key: 'more-blockers',
                          label: t(
                            'admin.updates.moreBlockers',
                            { count: hiddenBlockers.length },
                            'Show {count} more blocking adapters',
                          ),
                          children: <div>{hiddenBlockers.map(renderBlockerRow)}</div>,
                        },
                      ]}
                    />
                  </div>
                )}

                {visiblePausable.map(renderPausableRow)}
                {hiddenPausable.length > 0 && (
                  <div className={styles.row}>
                    <UIAccordion
                      items={[
                        {
                          key: 'more-pausable',
                          label: t(
                            'admin.updates.morePausable',
                            { count: hiddenPausable.length },
                            'Show {count} more paused plugins',
                          ),
                          children: <div>{hiddenPausable.map(renderPausableRow)}</div>,
                        },
                      ]}
                    />
                  </div>
                )}

                {preflight.autoUpdatable.map((item) => (
                  <div key={item.id} className={styles.row} data-testid="preflight-auto-row">
                    <div className={styles.rowLead}>
                      <span className={styles.rowTitle}>
                        <span className={styles.marker} />
                        {item.name}
                      </span>
                      <span className={styles.rowSub}>
                        {item.fromVersion} → {item.toVersion}
                      </span>
                    </div>
                    <span className={styles.pill}>
                      {t('admin.updates.updatesWithPlatform', undefined, 'Updates with platform')}
                    </span>
                  </div>
                ))}

                {preflight.compatible.length > 0 && (
                  <div className={styles.row}>
                    <UIAccordion
                      items={[
                        {
                          key: 'compatible',
                          label: t('admin.updates.compatibleCollapsed', { count: preflight.compatible.length }, '{count} extensions compatible'),
                          children: (
                            <div>
                              {preflight.compatible.map((item) => (
                                <div key={item.id} className={styles.rowSub}>
                                  {item.name} · {item.version}
                                </div>
                              ))}
                            </div>
                          ),
                        },
                      ]}
                    />
                  </div>
                )}
              </>
            );
          })()}
        </div>
      ) : !data.checkEnabled ? (
        <div className={styles.panel} data-testid="updates-disabled-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {t('admin.updates.checksDisabledTitle', undefined, 'Remote update checks disabled')}
              </h2>
              <p className={styles.panelDesc}>
                {t('admin.updates.checksDisabled', undefined, 'Update checks are disabled by configuration.')}
              </p>
            </div>
          </div>
        </div>
      ) : data.lastError ? (
        <div className={styles.panel} data-testid="updates-unavailable-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                <span className={`${styles.marker} ${styles.markerWarning}`} />
                {t('admin.updates.unavailableTitle', undefined, 'Update status unavailable')}
              </h2>
              <p className={styles.panelDesc}>
                {data.lastError.message}
                {data.lastError.hint ? ` ${data.lastError.hint}` : ''}
              </p>
            </div>
            <UIButton size="small" onClick={() => void checkMutation.mutateAsync()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          </div>
        </div>
      ) : (
        <div className={styles.panel} data-testid="updates-up-to-date-card">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>
                {data.deploymentMode === 'dev'
                  ? t('admin.updates.devTitle', undefined, 'Development source checkout')
                  : t('admin.updates.upToDateTitle', undefined, 'You’re up to date')}
              </h2>
              <p className={styles.panelDesc}>
                {data.deploymentMode === 'dev'
                  ? t('admin.updates.devDesc', undefined, 'Self-update and top update banners are disabled in development checkouts.')
                  : t('admin.updates.upToDateDesc', { version: data.currentVersion }, 'Running the latest available release ({version}).')}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Tier 3: Artifacts & Marketplace boundary */}
      <h3 className={styles.sectionHeading}>{t('admin.updates.artifactsHeading', undefined, 'Components')}</h3>
      <div className={styles.panel}>
        <div className={styles.row}>
          <div className={styles.rowLead}>
            <span className={styles.rowTitle}>{t('admin.updates.artifactPlatform', undefined, 'Platform')}</span>
            <span className={styles.rowSub}>{data.currentVersion} · {modeLabel}</span>
          </div>
          <span className={styles.pill}>{data.channel}</span>
        </div>
        {nativeUpdate.supported && (
          <div className={styles.row}>
            <div className={styles.rowLead}>
              <span className={styles.rowTitle}>{t('admin.updates.artifactDesktop', undefined, 'Desktop app (KB Labs Studio)')}</span>
              <span className={styles.rowSub}>{nativeUpdate.appVersion ?? '—'}</span>
            </div>
            <UIButton size="small" onClick={() => void nativeUpdate.requestUpdate()}>
              {t('admin.updates.checkDesktop', undefined, 'Check app update')}
            </UIButton>
          </div>
        )}
        <div className={styles.row}>
          <div className={styles.rowLead}>
            <span className={styles.rowTitle}>{t('admin.updates.artifactMarketplace', undefined, 'Plugins & adapters')}</span>
            <span className={styles.rowSub}>
              {t('admin.updates.marketplaceSeparate', undefined, 'Managed and updated independently in Marketplace.')}
            </span>
          </div>
          <Link to="/marketplace">{t('admin.updates.openMarketplace', undefined, 'Open Marketplace →')}</Link>
        </div>
      </div>

      {/* Release Notes */}
      {available && available.releaseNotes.length > 0 && (
        <>
          <h3 className={styles.sectionHeading}>{t('admin.updates.releaseNotesHeading', undefined, 'Release notes')}</h3>
          <div className={styles.panel}>
            <div className={styles.notesBody}>
              {available.releaseNotes.map((entry) => (
                <div key={entry.version} className={styles.notesEntry}>
                  <span className={styles.versionMono}>{entry.version}</span>
                  {entry.breaking && (
                    <span className={`${styles.pill} ${styles.pillWarning} ${styles.pillInline}`}>
                      {t('admin.updates.badgeBreaking', undefined, 'Breaking')}
                    </span>
                  )}
                  <pre className={styles.notesText}>{entry.notes}</pre>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {/* Tier 4: Progressive disclosure technical details */}
      {available && (
        <UIAccordion
          items={[
            {
              key: 'tech',
              label: t('admin.updates.technicalDetails', undefined, 'Technical details'),
              children: (
                <div className={styles.rowSub}>
                  <div>catalogDigest: {available.catalogDigest}</div>
                  {available.operatorCommands?.local && <div>CLI: {available.operatorCommands.local}</div>}
                </div>
              ),
            },
          ]}
        />
      )}

      {/* Single confirm modal for applying updates */}
      {available && (
        <UIConfirmModal
          open={confirmOpen}
          title={t('admin.updates.confirmTitle', { version: available.targetVersion }, 'Update platform to {version}?')}
          description={
            <div>
              <p>
                {t('admin.updates.confirmPlatform', { from: data.currentVersion, to: available.targetVersion }, 'Platform: {from} → {to}')}
              </p>
              {preflight && preflight.autoUpdatable.length > 0 && (
                <p>
                  {t('admin.updates.confirmAuto', { count: preflight.autoUpdatable.length }, 'Will update together: {count}')}
                </p>
              )}
              {preflight && preflight.pausablePlugins.length > 0 && (
                <p>
                  {t('admin.updates.confirmPaused', { count: preflight.pausablePlugins.length }, 'Will be paused (data preserved): {count}')}
                </p>
              )}
              {needsAck && (
                <div className={styles.checkboxRow}>
                  <UICheckbox checked={ackChecked} onChange={setAckChecked}>
                    {t('admin.updates.confirmAck', undefined, 'I understand the breaking changes and paused plugins listed above.')}
                  </UICheckbox>
                </div>
              )}
            </div>
          }
          confirmLabel={t('admin.updates.applyUpdate', { version: available.targetVersion }, 'Update to {version}')}
          cancelLabel={t('common.cancel', undefined, 'Cancel')}
          disabled={needsAck && !ackChecked}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => void handleApply()}
        />
      )}

      {/* In-flight work conflict modal */}
      <UIConfirmModal
        open={inFlightWork !== null}
        title={t('admin.updates.inFlightTitle', undefined, 'Active work in progress')}
        description={
          <div>
            <p>{t('admin.updates.inFlightDesc', undefined, 'Interrupting now will stop the active tasks listed below:')}</p>
            <ul>
              {inFlightWork?.items.map((item) => (
                <li key={`${item.owningService}:${item.id}`}>
                  {item.kind} · {item.id} ({item.owningService})
                </li>
              ))}
            </ul>
          </div>
        }
        confirmLabel={t('admin.updates.interruptAndRestart', undefined, 'Interrupt and restart')}
        cancelLabel={t('admin.updates.deferRestart', undefined, 'Defer')}
        danger
        onCancel={() => setInFlightWork(null)}
        onConfirm={() => void handleRestart(true)}
      />
    </UIPage>
  );
}
