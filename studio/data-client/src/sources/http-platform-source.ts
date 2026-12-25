/**
 * @module @kb-labs/studio-data-client/sources/http-platform-source
 * HTTP implementation of PlatformDataSource
 */

import type { HttpClient } from '../client/http-client';
import type {
  FreshGatewayHealth,
  PatchPlatformAdapterInput,
  PatchPlatformAdapterResult,
  PlatformAdaptersSnapshot,
  PlatformConfigWithMeta,
  PlatformDataSource,
  PlatformMcpPolicy,
  PlatformMcpProposal,
  PlatformMcpScope,
  PlatformMcpServersSnapshot,
  PlatformPendingRestart,
  PlatformRestartOperation,
  RemovePlatformMcpServerInput,
  RemovePlatformMcpServerResult,
  SavePlatformMcpServerInput,
  SavePlatformMcpServerResult,
  TestPlatformMcpServerInput,
  TestPlatformMcpServerResult,
  TriggerHostRestartResult,
} from './platform-source';

/**
 * HTTP implementation of PlatformDataSource
 */
export class HttpPlatformSource implements PlatformDataSource {
  constructor(private client: HttpClient) {}

  async getConfig(): Promise<PlatformConfigWithMeta> {
    return this.client.fetchUx<PlatformConfigWithMeta>('/admin/platform/config');
  }

  async getAdapters(): Promise<PlatformAdaptersSnapshot> {
    return this.client.fetch<PlatformAdaptersSnapshot>('/admin/platform/adapters');
  }

  async patchAdapter(input: PatchPlatformAdapterInput): Promise<PatchPlatformAdapterResult> {
    return this.client.fetch<PatchPlatformAdapterResult>('/admin/platform/adapters', {
      method: 'PATCH',
      data: input,
    });
  }

  async discardStagedAdapters(): Promise<{ revision: string; pendingRestart: PlatformPendingRestart }> {
    return this.client.fetch<{ revision: string; pendingRestart: PlatformPendingRestart }>(
      '/admin/platform/adapters/staged',
      { method: 'DELETE' },
    );
  }

  async restartHost(input: { interrupt?: boolean } = {}): Promise<TriggerHostRestartResult> {
    return this.client.fetch<TriggerHostRestartResult>('/admin/platform/restart', {
      method: 'POST',
      data: { interrupt: Boolean(input.interrupt) },
    });
  }

  async getRestartOperation(operationId: string): Promise<PlatformRestartOperation> {
    return this.client.fetch<PlatformRestartOperation>(
      `/admin/platform/restart/${encodeURIComponent(operationId)}`,
    );
  }

  async probeFreshHealth(): Promise<FreshGatewayHealth> {
    const gatewayBase = this.client.getGatewayBaseUrl();
    const response = await fetch(`${gatewayBase}/health?fresh=1`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      throw new Error(`Health probe returned ${response.status}`);
    }
    const payload = (await response.json()) as FreshGatewayHealth;
    return payload;
  }

  async getMcpServers(
    scope: PlatformMcpScope,
    projectId?: string | null,
  ): Promise<PlatformMcpServersSnapshot> {
    return this.client.fetch<PlatformMcpServersSnapshot>('/platform/mcp/servers', {
      params: { scope, ...(projectId ? { projectId } : {}) },
    });
  }

  async saveMcpServer(input: SavePlatformMcpServerInput): Promise<SavePlatformMcpServerResult> {
    const { scope, projectId, config } = input;
    return this.client.fetch<SavePlatformMcpServerResult>('/platform/mcp/servers', {
      method: 'PUT',
      data: { scope, ...(projectId ? { projectId } : {}), config },
    });
  }

  async removeMcpServer(input: RemovePlatformMcpServerInput): Promise<RemovePlatformMcpServerResult> {
    const { scope, projectId, id } = input;
    return this.client.fetch<RemovePlatformMcpServerResult>(
      `/platform/mcp/servers/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        params: { scope, ...(projectId ? { projectId } : {}) },
      },
    );
  }

  async testMcpServer(input: TestPlatformMcpServerInput): Promise<TestPlatformMcpServerResult> {
    const { scope, projectId, config, id } = input;
    return this.client.fetch<TestPlatformMcpServerResult>('/platform/mcp/test', {
      method: 'POST',
      data: {
        scope,
        ...(projectId ? { projectId } : {}),
        ...(config ? { config } : {}),
        ...(id ? { id } : {}),
      },
    });
  }

  async updateMcpPolicy(input: PlatformMcpPolicy): Promise<{ mcpPolicy: PlatformMcpPolicy }> {
    return this.client.fetch<{ mcpPolicy: PlatformMcpPolicy }>('/platform/mcp/policy', {
      method: 'PATCH',
      data: input,
    });
  }

  async listMcpProposals(
    scope: 'platform' | 'project',
    projectId?: string | null,
  ): Promise<{ proposals: PlatformMcpProposal[] }> {
    return this.client.fetch<{ proposals: PlatformMcpProposal[] }>('/platform/mcp/proposals', {
      params: { scope, ...(projectId ? { projectId } : {}) },
    });
  }

  async approveMcpProposal(input: {
    id: string;
    scope: 'platform' | 'project';
    projectId?: string | null;
  }): Promise<{ proposal: PlatformMcpProposal }> {
    return this.client.fetch<{ proposal: PlatformMcpProposal }>(
      `/platform/mcp/proposals/${encodeURIComponent(input.id)}/approve`,
      {
        method: 'POST',
        data: { scope: input.scope, ...(input.projectId ? { projectId: input.projectId } : {}) },
      },
    );
  }

  async declineMcpProposal(input: {
    id: string;
    scope: 'platform' | 'project';
    projectId?: string | null;
  }): Promise<{ proposal: PlatformMcpProposal }> {
    return this.client.fetch<{ proposal: PlatformMcpProposal }>(
      `/platform/mcp/proposals/${encodeURIComponent(input.id)}/decline`,
      {
        method: 'POST',
        data: { scope: input.scope, ...(input.projectId ? { projectId: input.projectId } : {}) },
      },
    );
  }
}
