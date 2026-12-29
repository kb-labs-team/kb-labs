import * as React from 'react';
import { useHostBridge, type NativeAppUpdateStatus } from './use-host-bridge.js';

const NATIVE_DISMISS_STORAGE_KEY = 'kb-studio-native-update-dismissed';

export interface UseNativeAppUpdateResult {
  /** True only when running inside a native shell (e.g. Tauri macOS/iOS). */
  supported: boolean;
  /** Version of the native shell bundle, or `null` on web. */
  appVersion: string | null;
  /** Latest update status returned by the native shell, or `null` on web/unavailable. */
  status: NativeAppUpdateStatus | null;
  /** True when a newer native version is available and has not been dismissed on this device. */
  updateAvailable: boolean;
  /** Dismiss the currently advertised native version on this device only. */
  dismiss: () => void;
  /** Ask the native shell to open its own confirmation dialog (no WebView args forwarded). */
  requestUpdate: () => Promise<void>;
  /** Open the pinned release download URL when in-place updates are unavailable. */
  openDownload: () => Promise<void>;
}

const noopAsync = async () => {};
const noop = () => {};

/**
 * Encapsulates native desktop update discovery and dismissal behind a single
 * platform-agnostic hook so web Studio components never inspect `window.__KB_HOST__`
 * or branch on `isNative` directly (ADR-0073 §5).
 */
export function useNativeAppUpdate(): UseNativeAppUpdateResult {
  const bridge = useHostBridge();
  const supported = bridge.isNative;

  const [status, setStatus] = React.useState<NativeAppUpdateStatus | null>(null);
  const [dismissedVersion, setDismissedVersion] = React.useState<string | null>(() => {
    if (!supported) {
      return null;
    }
    try {
      return localStorage.getItem(NATIVE_DISMISS_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  React.useEffect(() => {
    if (!supported || !bridge.getAppUpdateStatus) {
      return;
    }
    let active = true;
    void bridge
      .getAppUpdateStatus()
      .then((next) => {
        if (active) {
          setStatus(next);
        }
      })
      .catch(() => {
        // Silent: native update checks must never interrupt Studio.
      });
    return () => {
      active = false;
    };
  }, [supported, bridge]);

  const dismiss = React.useCallback(() => {
    if (!supported || !status?.latestVersion) {
      return;
    }
    try {
      localStorage.setItem(NATIVE_DISMISS_STORAGE_KEY, status.latestVersion);
    } catch {
      // Ignore storage errors.
    }
    setDismissedVersion(status.latestVersion);
  }, [supported, status?.latestVersion]);

  const requestUpdate = React.useCallback(async () => {
    if (!supported || !bridge.requestAppUpdate) {
      return;
    }
    await bridge.requestAppUpdate();
  }, [supported, bridge]);

  const openDownload = React.useCallback(async () => {
    if (!supported || !status?.downloadUrl) {
      return;
    }
    await bridge.openExternal(status.downloadUrl);
  }, [supported, bridge, status?.downloadUrl]);

  if (!supported) {
    return {
      supported: false,
      appVersion: null,
      status: null,
      updateAvailable: false,
      dismiss: noop,
      requestUpdate: noopAsync,
      openDownload: noopAsync,
    };
  }

  const updateAvailable = Boolean(
    status?.available &&
      status.latestVersion &&
      status.latestVersion !== dismissedVersion,
  );

  return {
    supported: true,
    appVersion: bridge.appVersion ?? status?.currentVersion ?? null,
    status,
    updateAvailable,
    dismiss,
    requestUpdate,
    openDownload,
  };
}
