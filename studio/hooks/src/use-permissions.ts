import { useCallback, useMemo } from 'react';
import { usePageContext } from './page-context.js';
import { usePluginScope } from './plugin-scope-context.js';
import { browserPermissionSetAllows } from './permission-resolver.js';

export interface UsePermissionsReturn {
  /**
   * Check if the current caller holds `permission` inside the active plugin surface.
   *
   * - Short capability slugs (e.g. `'force-push'`) expand automatically to `plugin:<pluginId>:<slug>`.
   * - Canonical platform permissions (e.g. `'workflows:read'`) and own-plugin IDs work directly.
   * - Wildcard `'*'` (in `local` mode or for `system:owner`) returns `true` for valid inputs.
   * - Foreign `plugin:<otherPluginId>:*` or malformed checks throw `KB_RUNTIME_INPUT_INVALID`.
   */
  hasPermission: (permission: string) => boolean;
  /** All effective permissions available to this page/panel in the current project scope. */
  permissions: string[];
}

/**
 * Atomic permission checks inside a Studio plugin page or context panel (ADR-0063 §5.2).
 *
 * Page- and panel-level `requiredPermissions` are enforced by the Studio host before mounting.
 * This hook provides fine-grained capability gating inside the rendered plugin UI.
 *
 * @example
 * ```tsx
 * const { hasPermission } = usePermissions();
 * if (!hasPermission('force-push')) return null;
 * ```
 */
export function usePermissions(): UsePermissionsReturn {
  const { permissions, pluginId } = usePageContext();
  const pluginScope = usePluginScope();
  const effectivePluginId = pluginScope?.pluginId || pluginId;

  const permissionSet = useMemo(() => new Set(permissions), [permissions]);
  const selfPluginId = useMemo(() => {
    const trimmed = typeof effectivePluginId === 'string' ? effectivePluginId.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  }, [effectivePluginId]);

  const hasPermission = useCallback(
    (permission: string) => browserPermissionSetAllows(permissionSet, permission, selfPluginId),
    [permissionSet, selfPluginId],
  );

  return { hasPermission, permissions };
}
