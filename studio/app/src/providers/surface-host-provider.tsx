import * as React from 'react';
import { SurfaceContainer } from '@kb-labs/studio-federation';
import {
  StudioSurfaceHostProvider as HooksSurfaceHostProvider,
  useLocale,
  type StudioSurfaceSlotProps,
} from '@kb-labs/studio-hooks';
import { UISkeleton, UITypographyText } from '@kb-labs/studio-ui-kit';
import { useAuth } from '../auth/auth-provider';
import { useProjectContext } from './project-context-provider';
import { useRegistryV2 } from './registry-v2-provider';
import { canOpenPluginSurface } from '../utils/plugin-access';
import styles from './surface-host-provider.module.css';

/**
 * Data-free fallback rendered when a plugin surface is missing, forbidden,
 * version-incompatible, or crashes at runtime (`ADR-0075 §4`, `S-495.4`–`S-495.6`).
 * Intentionally omits `descriptor.props` and `descriptor.fallback.summary`.
 */
function SurfaceFallbackCard({ label }: { label: string }) {
  return (
    <div
      role="status"
      data-kb-surface-fallback="true"
      className={styles.fallbackCard}
    >
      <UITypographyText type="secondary" className={styles.fallbackText}>
        {label}
      </UITypographyText>
    </div>
  );
}

/**
 * Connects `<UISurfaceSlot>` inside any plugin/host view to Studio's live
 * registry, Trust Gate, and RBAC permissions without coupling plugins together.
 */
export function StudioSurfaceHostProvider({ children }: { children: React.ReactNode }) {
  const { registry, loading } = useRegistryV2();
  const { projectId } = useProjectContext();
  const auth = useAuth();
  const { t } = useLocale();

  const livePermissions = React.useMemo(
    () => Array.from(auth.permissions),
    [auth.permissions],
  );

  const renderSurface = React.useCallback(
    ({ descriptor, bridge, placement }: StudioSurfaceSlotProps): React.ReactNode => {
      if (loading || auth.isProjectPermissionsLoading) {
        return <UISkeleton active lines={2} />;
      }

      if (descriptor.schema !== 'kb.studio-surface/1' || descriptor.provider !== 'plugin') {
        return (
          <SurfaceFallbackCard
            label={t('shell.surface.unavailable', undefined, 'Surface unavailable')}
          />
        );
      }

      const plugin = registry.plugins.find((entry) => entry.pluginId === descriptor.ownerId);
      const surface = plugin?.surfaces?.find((entry) => entry.id === descriptor.surfaceId);
      if (!plugin || !surface) {
        return (
          <SurfaceFallbackCard
            label={t('shell.surface.unavailable', undefined, 'Surface unavailable')}
          />
        );
      }

      if (
        !canOpenPluginSurface(plugin, descriptor.surfaceId, auth.permissions, {
          enforcePluginAccess: auth.enforcePluginAccess,
        })
      ) {
        return (
          <SurfaceFallbackCard
            label={t('shell.surface.accessDenied', undefined, 'Access required to view this surface')}
          />
        );
      }

      if (surface.propsVersion !== descriptor.propsVersion) {
        return (
          <SurfaceFallbackCard
            label={t('shell.surface.versionMismatch', undefined, 'Incompatible surface version')}
          />
        );
      }

      const effectivePlacement = placement ?? descriptor.placement;
      if (surface.placement !== 'both' && surface.placement !== effectivePlacement) {
        return (
          <SurfaceFallbackCard
            label={t('shell.surface.unavailable', undefined, 'Surface unavailable')}
          />
        );
      }

      const resolvedPlacement = effectivePlacement === 'both' ? 'inline' : effectivePlacement;
      const effectiveDescriptor = resolvedPlacement === descriptor.placement
        ? descriptor
        : { ...descriptor, placement: resolvedPlacement };

      return (
        <SurfaceContainer
          key={`${plugin.pluginId}::${surface.id}::${descriptor.instanceId}::${effectivePlacement}::${projectId ?? 'none'}`}
          plugin={plugin}
          surface={surface}
          descriptor={effectiveDescriptor}
          bridge={bridge}
          projectId={projectId}
          permissions={livePermissions}
          loadingFallback={<UISkeleton active lines={2} />}
          errorFallback={(
            <SurfaceFallbackCard
              label={t('shell.surface.failed', undefined, 'Could not load surface')}
            />
          )}
        />
      );
    },
    [
      registry.plugins,
      loading,
      auth.isProjectPermissionsLoading,
      livePermissions,
      auth.enforcePluginAccess,
      projectId,
      t,
    ],
  );

  return (
    <HooksSurfaceHostProvider renderSurface={renderSurface}>
      {children}
    </HooksSurfaceHostProvider>
  );
}
