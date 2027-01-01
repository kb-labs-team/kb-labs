/**
 * @module @kb-labs/studio-data-client/hooks/use-platform
 * Platform configuration, adapter editor, and async host restart hooks.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApplyPlatformUpdateInput,
  ExternalMcpTokenMode,
  ManagedExternalMcpClient,
  PatchPlatformAdapterInput,
  PlatformDataSource,
  PlatformMcpPolicy,
  PlatformMcpScope,
  PlatformMcpServerConfig,
  RemovePlatformMcpServerInput,
  SavePlatformMcpServerInput,
  TestPlatformMcpServerInput,
} from '../sources/platform-source';
import { qk } from '../query-keys';

export function usePlatformConfig(source: PlatformDataSource) {
  return useQuery({
    queryKey: qk.platform.config(),
    queryFn: () => source.getConfig(),
    staleTime: 60_000,
    retry: 2,
    retryDelay: 1_000,
  });
}

export function usePlatformAdaptersAdmin(source: PlatformDataSource) {
  return useQuery({
    queryKey: qk.platform.adapters(),
    queryFn: () => {
      if (!source.getAdapters) {
        throw new Error('Platform adapters editor API is unavailable.');
      }
      return source.getAdapters();
    },
    staleTime: 5_000,
    retry: 1,
  });
}

export function usePatchPlatformAdapter(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PatchPlatformAdapterInput) => {
      if (!source.patchAdapter) {
        throw new Error('Platform adapter patching is unavailable.');
      }
      return source.patchAdapter(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.adapters() });
      void queryClient.invalidateQueries({ queryKey: qk.platform.config() });
    },
  });
}

export function useDiscardStagedAdapters(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => {
      if (!source.discardStagedAdapters) {
        throw new Error('Discard staged adapters is unavailable.');
      }
      return source.discardStagedAdapters();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.adapters() });
      void queryClient.invalidateQueries({ queryKey: qk.platform.config() });
    },
  });
}

export function useRestartHost(source: PlatformDataSource) {
  return useMutation({
    mutationFn: (input?: { interrupt?: boolean; targetVersion?: string; operationId?: string }) => {
      if (!source.restartHost) {
        throw new Error('Host restart is unavailable.');
      }
      return source.restartHost(input);
    },
  });
}

export function usePlatformUpdates(source: PlatformDataSource | undefined, enabled = true) {
  return useQuery({
    queryKey: qk.platform.updates(),
    enabled: Boolean(enabled && source?.getUpdates),
    queryFn: () => {
      if (!source?.getUpdates) {
        throw new Error('Platform updates API is unavailable.');
      }
      return source.getUpdates();
    },
    staleTime: 60_000,
    retry: 1,
  });
}

export function useCheckPlatformUpdates(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => {
      if (!source.checkUpdates) {
        throw new Error('Check platform updates is unavailable.');
      }
      return source.checkUpdates();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(qk.platform.updates(), data);
    },
  });
}

export function useApplyPlatformUpdate(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ApplyPlatformUpdateInput) => {
      if (!source.applyUpdate) {
        throw new Error('Apply platform update is unavailable.');
      }
      return source.applyUpdate(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.updates() });
    },
  });
}

export function useUpdateOperation(
  source: PlatformDataSource,
  operationId: string | null,
  enabled = false,
) {
  return useQuery({
    queryKey: qk.platform.updateOperation(operationId ?? ''),
    enabled: Boolean(operationId && enabled && source.getUpdateOperation),
    queryFn: () => source.getUpdateOperation!(operationId!),
    refetchInterval: 1_500,
  });
}

export function useRestartOperation(
  source: PlatformDataSource,
  operationId: string | null,
  enabled = false,
) {
  return useQuery({
    queryKey: qk.platform.restartOperation(operationId ?? ''),
    enabled: Boolean(operationId && enabled && source.getRestartOperation),
    queryFn: () => source.getRestartOperation!(operationId!),
    refetchInterval: 1_000,
  });
}

export function usePlatformMcpServers(
  source: PlatformDataSource | undefined,
  scope: PlatformMcpScope,
  projectId?: string | null,
  userScopeKey?: string | null,
) {
  const normalizedProjectId = projectId ?? undefined;
  return useQuery({
    queryKey: qk.platform.mcpServers(scope, normalizedProjectId, userScopeKey ?? undefined),
    enabled: Boolean(source?.getMcpServers && (scope === 'platform' || normalizedProjectId)),
    queryFn: () => {
      if (!source?.getMcpServers) {
        throw new Error('Platform MCP servers API is unavailable.');
      }
      return source.getMcpServers(scope, normalizedProjectId);
    },
    staleTime: 10_000,
    retry: (failureCount, error) =>
      failureCount < 1
      && !/disabled by platform policy|allowUserMcpServers/i.test(
        error instanceof Error ? error.message : String(error),
      )
      && (error as { status?: number } | null)?.status !== 403,
  });
}

export function useSavePlatformMcpServer(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SavePlatformMcpServerInput) => {
      if (!source.saveMcpServer) {
        throw new Error('Saving platform MCP servers is unavailable.');
      }
      return source.saveMcpServer(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useRemovePlatformMcpServer(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RemovePlatformMcpServerInput) => {
      if (!source.removeMcpServer) {
        throw new Error('Removing platform MCP servers is unavailable.');
      }
      return source.removeMcpServer(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useTestPlatformMcpServer(source: PlatformDataSource) {
  return useMutation({
    mutationFn: (input: TestPlatformMcpServerInput) => {
      if (!source.testMcpServer) {
        throw new Error('Testing platform MCP servers is unavailable.');
      }
      return source.testMcpServer(input);
    },
  });
}

export function useUpdatePlatformMcpPolicy(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PlatformMcpPolicy) => {
      if (!source.updateMcpPolicy) {
        throw new Error('Updating platform MCP policy is unavailable.');
      }
      return source.updateMcpPolicy(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function usePlatformMcpProposals(
  source: PlatformDataSource,
  scope: 'platform' | 'project',
  projectId?: string | null,
) {
  const normalizedProjectId = projectId ?? undefined;
  return useQuery({
    queryKey: qk.platform.mcpProposals(scope, normalizedProjectId),
    enabled: Boolean(source.listMcpProposals && (scope === 'platform' || normalizedProjectId)),
    queryFn: () => {
      if (!source.listMcpProposals) {
        throw new Error('Listing platform MCP proposals is unavailable.');
      }
      return source.listMcpProposals(scope, normalizedProjectId);
    },
    staleTime: 5_000,
    retry: 1,
  });
}

export function useApprovePlatformMcpProposal(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; scope: 'platform' | 'project'; projectId?: string | null }) => {
      if (!source.approveMcpProposal) {
        throw new Error('Approving platform MCP proposals is unavailable.');
      }
      return source.approveMcpProposal(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useDeclinePlatformMcpProposal(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; scope: 'platform' | 'project'; projectId?: string | null }) => {
      if (!source.declineMcpProposal) {
        throw new Error('Declining platform MCP proposals is unavailable.');
      }
      return source.declineMcpProposal(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useCreatePlatformMcpProposal(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      scope: 'platform' | 'project';
      projectId?: string | null;
      operation: 'add' | 'update' | 'remove';
      serverId: string;
      config?: PlatformMcpServerConfig;
      reason?: string;
    }) => {
      if (!source.createMcpProposal) {
        throw new Error('Submitting platform MCP proposals is unavailable.');
      }
      return source.createMcpProposal(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useMcpCatalog(source: PlatformDataSource | undefined, query?: string, enabled = true) {
  return useQuery({
    queryKey: qk.platform.mcpCatalog(query),
    enabled: Boolean(enabled && source?.getMcpCatalog),
    queryFn: () => source!.getMcpCatalog!(query),
    staleTime: 60_000,
    retry: 1,
  });
}

export function usePreviewMcpJsonImport(source: PlatformDataSource) {
  return useMutation({
    mutationFn: (input: { scope: PlatformMcpScope; projectId?: string | null; json: string }) => {
      if (!source.previewMcpJsonImport) {
        throw new Error('Previewing mcp.json import is unavailable.');
      }
      return source.previewMcpJsonImport(input);
    },
  });
}

export function useImportMcpJson(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { scope: PlatformMcpScope; projectId?: string | null; json: string }) => {
      if (!source.importMcpJson) {
        throw new Error('Importing mcp.json is unavailable.');
      }
      return source.importMcpJson(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useStartMcpOAuth(source: PlatformDataSource) {
  return useMutation({
    mutationFn: (input: {
      scope: PlatformMcpScope;
      projectId?: string | null;
      serverId: string;
      grantKind?: 'per-user' | 'service-account';
      returnPath?: string;
    }) => {
      if (!source.startMcpOAuth) {
        throw new Error('Starting MCP OAuth authorization is unavailable.');
      }
      return source.startMcpOAuth(input);
    },
  });
}

export function useDisconnectMcpOAuth(source: PlatformDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      scope: PlatformMcpScope;
      projectId?: string | null;
      serverId: string;
      grantKind?: 'per-user' | 'service-account';
    }) => {
      if (!source.disconnectMcpOAuth) {
        throw new Error('Disconnecting MCP OAuth grant is unavailable.');
      }
      return source.disconnectMcpOAuth(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useExternalMcpClients(
  source: PlatformDataSource | undefined,
  projectId: string | null | undefined,
  tokenMode: ExternalMcpTokenMode = 'shared',
  enabled = true,
) {
  const normalizedProjectId = projectId ?? undefined;
  return useQuery({
    queryKey: qk.platform.mcpClients(normalizedProjectId, tokenMode),
    enabled: Boolean(enabled && normalizedProjectId && source?.getExternalMcpClients),
    queryFn: () => {
      if (!source?.getExternalMcpClients || !normalizedProjectId) {
        throw new Error('Inspecting external MCP clients is unavailable.');
      }
      return source.getExternalMcpClients(normalizedProjectId, tokenMode);
    },
    staleTime: 10_000,
    retry: 1,
  });
}

export function useInstallExternalMcpClient(source: PlatformDataSource | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      projectId: string;
      client: ManagedExternalMcpClient;
      tokenMode?: ExternalMcpTokenMode;
    }) => {
      if (!source?.installExternalMcpClient) {
        throw new Error('Installing external MCP client configuration is unavailable.');
      }
      return source.installExternalMcpClient(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}

export function useRemoveExternalMcpClient(source: PlatformDataSource | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      projectId: string;
      client: ManagedExternalMcpClient;
      tokenMode?: ExternalMcpTokenMode;
    }) => {
      if (!source?.removeExternalMcpClient) {
        throw new Error('Removing external MCP client configuration is unavailable.');
      }
      return source.removeExternalMcpClient(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platform.all });
    },
  });
}
