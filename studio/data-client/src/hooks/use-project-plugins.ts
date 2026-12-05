import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../query-keys';
import type { ProjectPluginsDataSource } from '../sources/project-plugins-source';

export function useProjectPlugins(source: ProjectPluginsDataSource, projectId: string | null) {
  return useQuery({
    queryKey: qk.projectPlugins.list(projectId ?? ''),
    enabled: Boolean(projectId),
    queryFn: () => source.listPlugins(projectId as string),
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

export function useSetProjectPluginEnabled(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ packageId, enabled }: { packageId: string; enabled: boolean }) =>
      enabled ? source.enablePlugin(projectId as string, packageId) : source.disablePlugin(projectId as string, packageId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
    },
  });
}

export function useInstallProjectPlugin(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spec: string) => source.installPlugin(projectId as string, spec),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
    },
  });
}

export function useUninstallProjectPlugin(source: ProjectPluginsDataSource, projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (packageId: string) => source.uninstallPlugin(projectId as string, packageId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projectPlugins.list(projectId ?? '') });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
    },
  });
}
