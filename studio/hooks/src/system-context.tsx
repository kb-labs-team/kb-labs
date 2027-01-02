import * as React from 'react';

export const STUDIO_SYSTEM_CLIENTS = ['claude', 'codex', 'gemini', 'agy'] as const;
export type StudioSystemExternalMcpClient = (typeof STUDIO_SYSTEM_CLIENTS)[number];

/**
 * Closed discriminated union of Studio system destinations reachable from plugins
 * (`ADR-0077`, `S-508.1`–`S-508.3`). Plugin ↔ Plugin navigation is forbidden.
 */
export type StudioSystemTarget =
  | {
      readonly kind: 'account.connections';
      readonly tab?: 'servers' | 'connect';
      readonly client?: StudioSystemExternalMcpClient;
    }
  | { readonly kind: 'account.tokens' }
  | { readonly kind: 'account.quotas' }
  | { readonly kind: 'admin.mcp' }
  | { readonly kind: 'admin.quotas' }
  | { readonly kind: 'marketplace.package'; readonly packageId: string }
  | { readonly kind: 'settings.general' };

export interface StudioSystemOpenOptions {
  /** Prefer host-owned in-place drawer when supported, or force full-page navigation. */
  readonly presentation?: 'drawer' | 'navigate';
}

export interface StudioSystemOpenResult {
  readonly opened: boolean;
  readonly mode: 'drawer' | 'navigate' | 'denied' | 'unavailable';
}

export interface StudioSystemBridge {
  /** Evaluate whether the current principal can open the given Studio system target. */
  canOpen: (target: StudioSystemTarget) => boolean;
  /** Open a typed Studio system target via host-owned drawer or canonical navigation. */
  open: (target: StudioSystemTarget, options?: StudioSystemOpenOptions) => StudioSystemOpenResult;
}

const VALID_CLIENT_SET = new Set<string>(STUDIO_SYSTEM_CLIENTS);
const VALID_PACKAGE_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/** Runtime allowlist guard preventing arbitrary paths, traversal, or plugin-to-plugin targets. */
export function isValidStudioSystemTarget(value: unknown): value is StudioSystemTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case 'account.connections': {
      if (candidate.tab !== undefined && candidate.tab !== 'servers' && candidate.tab !== 'connect') {
        return false;
      }
      if (candidate.client !== undefined && (typeof candidate.client !== 'string' || !VALID_CLIENT_SET.has(candidate.client))) {
        return false;
      }
      return true;
    }
    case 'account.tokens':
    case 'account.quotas':
    case 'admin.mcp':
    case 'admin.quotas':
    case 'settings.general':
      return true;
    case 'marketplace.package':
      return (
        typeof candidate.packageId === 'string' &&
        candidate.packageId.length > 0 &&
        candidate.packageId.length <= 160 &&
        !candidate.packageId.includes('..') &&
        VALID_PACKAGE_ID_RE.test(candidate.packageId)
      );
    default:
      return false;
  }
}

const UNAVAILABLE_BRIDGE: StudioSystemBridge = {
  canOpen: () => false,
  open: () => ({ opened: false, mode: 'unavailable' }),
};

const StudioSystemHostContext = React.createContext<StudioSystemBridge | null>(null);

export function StudioSystemHostProvider({
  bridge,
  children,
}: {
  bridge: StudioSystemBridge;
  children: React.ReactNode;
}) {
  return (
    <StudioSystemHostContext.Provider value={bridge}>
      {children}
    </StudioSystemHostContext.Provider>
  );
}

/**
 * Typed `Plugin → Studio System` bridge (`ADR-0077`).
 * Returns a safe unavailable fallback outside Studio's host provider so isolated
 * plugin tests and non-Studio renderers never throw.
 */
export function useStudioSystem(): StudioSystemBridge {
  return React.useContext(StudioSystemHostContext) ?? UNAVAILABLE_BRIDGE;
}
