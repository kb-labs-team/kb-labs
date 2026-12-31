import { useData } from '@kb-labs/sdk/studio';
import type { WorkspaceContextResponse } from '../../contracts/index.js';

/**
 * Read-only workspace context summary shown under the composer (`S-475.7`, `S-475.10`).
 */
export function useWorkspaceContext(projectId: string | null) {
  return useData<WorkspaceContextResponse>('/v1/plugins/agents/workspace-context', {
    enabled: Boolean(projectId),
    staleTime: 20_000,
    retry: 0,
  });
}
