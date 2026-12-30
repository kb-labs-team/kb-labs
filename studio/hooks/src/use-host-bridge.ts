import type { SupportedStudioLocale } from '@kb-labs/plugin-contracts/i18n';

export type StudioHostPlatform = 'web' | 'macos' | 'ios' | 'windows' | 'linux';

export interface StudioHostNotification {
  title: string;
  body?: string;
}

export interface NativeAppUpdateStatus {
  available: boolean;
  currentVersion: string;
  latestVersion?: string;
  notes?: string;
  canInstall: boolean;
  fallbackReason?: string;
  downloadUrl?: string;
}

export interface StudioHostBridge {
  platform: StudioHostPlatform;
  isNative: boolean;
  /** Preferred primary shortcut modifier for the host platform. */
  modKey?: 'meta' | 'ctrl';
  /** System locale hint reported by a native shell (e.g. `ru-RU`, `en-US`). */
  locale?: string;
  /** Version string reported by the native shell (e.g. Tauri Cargo package version). */
  appVersion?: string;
  /** Optional native menu localization hook. Receives only an allowlisted locale ID. */
  setLocale?: (locale: SupportedStudioLocale) => Promise<void> | void;
  openExternal: (url: string) => Promise<void> | void;
  copyText: (text: string) => Promise<boolean>;
  notify?: (options: StudioHostNotification) => Promise<void> | void;
  haptics?: (style?: 'light' | 'medium' | 'selection') => void;
  openServerSwitcher?: () => void;
  serverUrl?: string;
  /** Read-only update availability query handled inside the native shell. */
  getAppUpdateStatus?: () => Promise<NativeAppUpdateStatus>;
  /** Requests a native-owned confirmation dialog to install an update (takes zero WebView args). */
  requestAppUpdate?: () => Promise<void | string>;
}

declare global {
  interface Window {
    /* eslint-disable-next-line @typescript-eslint/naming-convention -- injected host global */
    __KB_HOST__?: StudioHostBridge;
  }
}

const webHostBridge: StudioHostBridge = {
  platform: 'web',
  isNative: false,
  openExternal(url: string) {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  },
  async copyText(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  },
};

/**
 * Resolve the active host bridge injected by a native shell (e.g. Tauri macOS/iOS)
 * or fall back to standard browser capabilities.
 */
export function getStudioHostBridge(): StudioHostBridge {
  if (typeof window !== 'undefined' && window.__KB_HOST__) {
    return window.__KB_HOST__;
  }
  return webHostBridge;
}

/**
 * Access platform-agnostic host capabilities from Studio and plugin pages.
 */
export function useHostBridge(): StudioHostBridge {
  return getStudioHostBridge();
}
