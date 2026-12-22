import type { ShellBackConfig } from '@kb-labs/studio-hooks';
import type { NavigationItem } from './kb-sidebar';

export interface ResolvedShellBack {
  to?: string;
  onBack?: () => void;
  label: string;
}

export interface ResolvedShellBackLabels {
  back?: string;
  backTo?: (label: string) => string;
}

/**
 * Resolve the shared shell top-bar back button.
 *
 * Precedence:
 * 1. Explicit `{ hidden: true }` hides the control.
 * 2. Explicit `useShellBack({ to, onBack, label })` overrides destination/behavior.
 * 3. Automatic sub-route fallback when `currentPath` is nested under `currentLeaf.path`.
 */
export function resolveShellBack(
  activeBack: ShellBackConfig | null,
  currentPath: string,
  currentLeaf?: NavigationItem,
  labels?: ResolvedShellBackLabels,
): ResolvedShellBack | null {
  if (activeBack?.hidden) {
    return null;
  }

  if (activeBack && (activeBack.onBack || activeBack.to)) {
    return {
      ...(activeBack.to !== undefined ? { to: activeBack.to } : {}),
      ...(activeBack.onBack !== undefined ? { onBack: activeBack.onBack } : {}),
      label: activeBack.label || labels?.back || 'Back',
    };
  }

  const leafPath = currentLeaf?.path;
  if (
    leafPath &&
    leafPath !== '/' &&
    currentPath !== leafPath &&
    currentPath.startsWith(`${leafPath}/`)
  ) {
    return {
      to: leafPath,
      label: labels?.backTo ? labels.backTo(currentLeaf.label) : `Back to ${currentLeaf.label}`,
    };
  }

  return null;
}
