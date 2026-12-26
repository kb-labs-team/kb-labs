import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MarketplaceInventoryDataSource } from '../sources/marketplace-inventory-source';

export function usePlatformAdapters(source: MarketplaceInventoryDataSource, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['marketplace', 'inventory', 'platform', 'adapters'],
    queryFn: () => source.listPlatformAdapters(),
    staleTime: 5_000,
    ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}),
  });
}

export function usePlatformPlugins(source: MarketplaceInventoryDataSource, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['marketplace', 'inventory', 'platform', 'plugins'],
    queryFn: () => source.listPlatformPlugins ? source.listPlatformPlugins() : Promise.resolve([]),
    staleTime: 5_000,
    ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}),
  });
}

export function useSetPlatformPackageEnabled(source: MarketplaceInventoryDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ packageId, enabled }: { packageId: string; enabled: boolean }) => {
      const fn = enabled ? source.enablePlatformPackage : source.disablePlatformPackage;
      if (!fn) {
        return Promise.reject(new Error('Platform package management is not supported by this data source.'));
      }
      return fn.call(source, packageId);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
      void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
    },
  });
}

export function useUninstallPlatformPackage(source: MarketplaceInventoryDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (packageId: string) => {
      if (!source.uninstallPlatformPackage) {
        return Promise.reject(new Error('Platform package removal is not supported by this data source.'));
      }
      return source.uninstallPlatformPackage(packageId);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
      void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
    },
  });
}
