/**
 * @module @kb-labs/studio-data-client/hooks/use-platform
 * Platform configuration, adapter editor, and async host restart hooks.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  PatchPlatformAdapterInput,
  PlatformDataSource,
  PlatformMcpPolicy,
  PlatformMcpScope,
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
    mutationFn: (input?: { interrupt?: boolean }) => {
      if (!source.restartHost) {
        throw new Error('Host restart is unavailable.');
      }
      return source.restartHost(input);
    },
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
  source: PlatformDataSource,
  scope: PlatformMcpScope,
  projectId?: string | null,
  userScopeKey?: string | null,
) {
  const normalizedProjectId = projectId ?? undefined;
  return useQuery({
    queryKey: qk.platform.mcpServers(scope, normalizedProjectId, userScopeKey ?? undefined),
    enabled: Boolean(source.getMcpServers && (scope === 'platform' || normalizedProjectId)),
    queryFn: () => {
      if (!source.getMcpServers) {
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
