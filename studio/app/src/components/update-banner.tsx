import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowUpCircle, RotateCw, X } from 'lucide-react';
import { useLocale, useNativeAppUpdate } from '@kb-labs/studio-hooks';
import { useHealthStatus, usePlatformUpdates, useReadyStatus } from '@kb-labs/studio-data-client';
import { UIButton, UIModal } from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { useDataSources } from '@/providers/data-sources-provider';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import styles from './update-banner.module.css';

function platformDismissStorageKey(): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'default';
  return `kb-studio-update-dismissed:${origin}`;
}

export function UpdateBanner() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const sources = useDataSources();

  const { data: healthRaw, error: healthError } = useHealthStatus(sources.system);
  const { data: ready } = useReadyStatus(sources.system);
  const { data: updates } = usePlatformUpdates(sources.platform, access.canViewPlatform);
  const nativeUpdate = useNativeAppUpdate();

  const [nativeModalOpen, setNativeModalOpen] = React.useState(false);

  const [dismissedPlatformVersion, setDismissedPlatformVersion] = React.useState<string | null>(() => {
    try {
      return localStorage.getItem(platformDismissStorageKey());
    } catch {
      return null;
    }
  });

  const healthSnapshot = (healthRaw as Record<string, unknown> | undefined)?.snapshot as
    | { status?: string; state?: string }
    | undefined;
  const readyStatus = ready?.ready ?? true;
  const isHealthActive =
    Boolean(healthError) ||
    !readyStatus ||
    healthSnapshot?.status === 'degraded' ||
    healthSnapshot?.state === 'partial_observability';

  const op = updates?.activeOperation ?? null;
  const isPendingRestart = Boolean(updates?.pendingRestart || op?.phase === 'pendingRestart');
  const isRolledBack = op?.phase === 'rolledBack';
  const isFailed = op?.phase === 'failed';

  // Critical lifecycle states are NEVER suppressed by HealthBanner or dismissal (ADR-0073).
  if (access.canViewPlatform && (isPendingRestart || isRolledBack || isFailed)) {
    const isError = isFailed;
    const targetVersion =
      updates?.pendingRestart?.installedVersion ?? op?.targetVersion ?? updates?.currentVersion ?? '';
    const message = isPendingRestart
      ? t('shell.updateBanner.pendingRestart', { version: targetVersion }, 'Restart required to finish updating to {version}')
      : isRolledBack
        ? t('shell.updateBanner.rolledBack', { version: op?.targetVersion ?? '' }, 'Update to {version} rolled back to previous version')
        : t('shell.updateBanner.failed', { version: op?.targetVersion ?? '' }, 'Update to {version} failed');

    return (
      <div
        role="status"
        data-testid="update-banner"
        data-state={isPendingRestart ? 'pendingRestart' : isRolledBack ? 'rolledBack' : 'failed'}
        className={`${styles.strip} ${isError ? styles.stripError : styles.stripWarning}`}
      >
        <span className={styles.icon}>
          {isPendingRestart ? <RotateCw size={14} /> : <AlertCircle size={14} />}
        </span>
        <span className={styles.message}>{message}</span>
        <span className={styles.spacer} />
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => navigate(PLATFORM_ADMIN_PATHS.UPDATES)}
        >
          {t('shell.updateBanner.openUpdates', undefined, 'Review & act')}
        </button>
      </div>
    );
  }

  // Quiet availability banners yield to HealthBanner and dev mode.
  if (isHealthActive) {
    return null;
  }

  const platformAvailable =
    access.canViewPlatform &&
    updates &&
    updates.deploymentMode !== 'dev' &&
    updates.availableUpdate &&
    updates.availableUpdate.targetVersion !== dismissedPlatformVersion
      ? updates.availableUpdate
      : null;

  const nativeAvailable = nativeUpdate.updateAvailable ? nativeUpdate.status : null;

  if (!platformAvailable && !nativeAvailable) {
    return null;
  }

  // Combined banner when both platform and Tauri are outdated for a local admin;
  // modal-backed banner when only Tauri is outdated (works for non-admin remote users).
  const isNativeOnly = !platformAvailable && Boolean(nativeAvailable);
  const displayVersion = platformAvailable?.targetVersion ?? nativeAvailable?.latestVersion ?? '';
  const isMajor = platformAvailable?.upgradeClass === 'breaking-migration';
  const hasBlocker = Boolean(updates?.preflight && updates.preflight.blockingAdapters.length > 0);

  const handleDismiss = () => {
    if (platformAvailable) {
      try {
        localStorage.setItem(platformDismissStorageKey(), platformAvailable.targetVersion);
      } catch {
        // Ignore storage errors.
      }
      setDismissedPlatformVersion(platformAvailable.targetVersion);
    }
    if (nativeAvailable) {
      nativeUpdate.dismiss();
    }
  };

  const handlePrimaryClick = () => {
    if (isNativeOnly) {
      setNativeModalOpen(true);
    } else {
      navigate(PLATFORM_ADMIN_PATHS.UPDATES);
    }
  };

  return (
    <>
      <div
        role="status"
        data-testid="update-banner"
        data-state="available"
        className={styles.strip}
      >
        <span className={styles.icon}>
          <ArrowUpCircle size={14} />
        </span>
        <span className={styles.message}>
          {isNativeOnly
            ? t('shell.updateBanner.nativeAvailable', { version: displayVersion }, 'KB Labs Studio {version} is available')
            : t('shell.updateBanner.available', { version: displayVersion }, 'Version {version} is available')}
        </span>
        {isMajor && (
          <span className={styles.pill}>
            {hasBlocker
              ? t('shell.updateBanner.attentionRequired', undefined, 'Action required')
              : t('shell.updateBanner.majorUpdate', undefined, 'Major update')}
          </span>
        )}
        <span className={styles.spacer} />
        <button type="button" className={styles.actionBtn} onClick={handlePrimaryClick}>
          {isNativeOnly
            ? t('shell.updateBanner.viewAndUpdateApp', undefined, 'What’s new / Update app')
            : t('shell.updateBanner.whatsNew', undefined, 'What’s new / Update')}
        </button>
        <button
          type="button"
          className={styles.dismissBtn}
          aria-label={t('shell.updateBanner.dismiss', undefined, 'Dismiss update banner')}
          onClick={handleDismiss}
        >
          <X size={14} />
        </button>
      </div>

      {nativeAvailable && (
        <UIModal
          open={nativeModalOpen}
          title={t('shell.updateBanner.nativeModalTitle', { version: nativeAvailable.latestVersion ?? '' }, 'KB Labs Studio {version}')}
          onCancel={() => setNativeModalOpen(false)}
          footer={[
            <UIButton key="close" onClick={() => setNativeModalOpen(false)}>
              {t('common.close', undefined, 'Close')}
            </UIButton>,
            nativeAvailable.canInstall ? (
              <UIButton
                key="install"
                variant="primary"
                onClick={() => {
                  void nativeUpdate.requestUpdate();
                  setNativeModalOpen(false);
                }}
              >
                {t('shell.updateBanner.installNativeApp', undefined, 'Update app')}
              </UIButton>
            ) : nativeAvailable.downloadUrl ? (
              <UIButton
                key="download"
                variant="primary"
                onClick={() => {
                  void nativeUpdate.openDownload();
                }}
              >
                {t('shell.updateBanner.downloadRelease', undefined, 'Download release')}
              </UIButton>
            ) : null,
          ]}
        >
          <p>
            {t(
              'shell.updateBanner.nativeCurrentToLatest',
              { current: nativeAvailable.currentVersion, latest: nativeAvailable.latestVersion ?? '' },
              'Installed: {current} → Available: {latest}',
            )}
          </p>
          {nativeAvailable.notes && (
            <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: '12px 0' }}>
              {nativeAvailable.notes}
            </pre>
          )}
          {!nativeAvailable.canInstall && nativeAvailable.fallbackReason && (
            <p>{nativeAvailable.fallbackReason}</p>
          )}
        </UIModal>
      )}
    </>
  );
}
