import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KBError } from '../errors/kb-error';
import { qk } from '../query-keys';
import type {
  PatchPluginSettingsInput,
  PluginSettingsScope,
  ProjectPluginsDataSource,
} from '../sources/project-plugins-source';
import type { MarketplaceRegistryDataSource } from '../sources/marketplace-registry-source';

export function useProjectPlugins(source: ProjectPluginsDataSource, projectId: string | null) {
  return useQuery({
    queryKey: qk.projectPlugins.list(projectId ?? ''),
    enabled: Boolean(projectId),
    queryFn: () => source.listPlugins(projectId as string),
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

export function usePluginSettings(
  source: ProjectPluginsDataSource,
  projectId: string | null,
  pluginId: string | null,
  scope: PluginSettingsScope,
  enabled = true,
) {
  return useQuery({
    queryKey: qk.projectPlugins.settings(projectId ?? '', pluginId ?? '', scope),
    enabled: Boolean(enabled && projectId && pluginId && source.getPluginSettings),
    queryFn: () => source.getPluginSettings!(projectId as string, pluginId as string, scope),
    staleTime: 10_000,
    retry: (failureCount, error) =>
      failureCount < 1
      && !(
        error instanceof KBError
        && typeof error.status === 'number'
        && error.status >= 400
        && error.status < 500
      ),
  });
}

export function usePatchPluginSettings(source: ProjectPluginsDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PatchPluginSettingsInput) => {
      if (!source.patchPluginSettings) {
        throw new Error('Plugin settings API is unavailable.');
      }
      return source.patchPluginSettings(input);
    },
    onSuccess: (data, variables) => {
      queryClient.setQueryData(
        qk.projectPlugins.settings(variables.projectId, variables.pluginId, variables.scope),
        data,
      );
      void queryClient.invalidateQueries({
        queryKey: qk.projectPlugins.settings(variables.projectId, variables.pluginId, variables.scope),
      });
    },
  });
}

export function useSetProjectPluginEnabled(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ packageId, enabled }: { packageId: string; enabled: boolean }) =>
      enabled ? source.enablePlugin(projectId as string, packageId) : source.disablePlugin(projectId as string, packageId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') });
    },
  });
}

export function useInstallProjectPlugin(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spec: string) => source.installPlugin(projectId as string, spec),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') }); },
  });
}

/** Install a Studio catalog plugin while forcing the trusted Registry source. */
export function useInstallRegistryProjectPlugin(source: MarketplaceRegistryDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spec: string) => {
      if (!projectId) { throw new Error('Select a project before installing a plugin.'); }
      return source.installPlugin(projectId, spec);
    },
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') }); },
  });
}

export function useUpdateProjectPlugin(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (packageId: string) => source.updatePlugin(projectId as string, packageId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') }); },
  });
}

export function useUninstallProjectPlugin(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (packageId: string) => source.uninstallPlugin(projectId as string, packageId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') }); },
  });
}
