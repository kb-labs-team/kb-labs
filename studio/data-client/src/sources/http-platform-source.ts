/**
 * @module @kb-labs/studio-data-client/sources/http-platform-source
 * HTTP implementation of PlatformDataSource
 */

import type { HttpClient } from '../client/http-client';
import type {
  ApplyPlatformUpdateInput,
  ApplyPlatformUpdateResult,
  ExternalMcpClientInstallResult,
  ExternalMcpClientRemoveResult,
  ExternalMcpClientsSnapshot,
  ExternalMcpTokenMode,
  FreshGatewayHealth,
  ManagedExternalMcpClient,
  PatchPlatformAdapterInput,
  PatchPlatformAdapterResult,
  PlatformAdaptersSnapshot,
  PlatformConfigWithMeta,
  PlatformDataSource,
  PlatformMcpCatalogSnapshot,
  PlatformMcpJsonImportPreview,
  PlatformMcpJsonImportResult,
  PlatformMcpPolicy,
  PlatformMcpProposal,
  PlatformMcpScope,
  PlatformMcpServerConfig,
  PlatformMcpServersSnapshot,
  PlatformPendingRestart,
  PlatformRestartOperation,
  PlatformUpdateOperation,
  PlatformUpdatesStatus,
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

  async restartHost(input: { interrupt?: boolean; targetVersion?: string; operationId?: string } = {}): Promise<TriggerHostRestartResult> {
    return this.client.fetch<TriggerHostRestartResult>('/admin/platform/restart', {
      method: 'POST',
      data: {
        interrupt: Boolean(input.interrupt),
        ...(input.targetVersion ? { targetVersion: input.targetVersion } : {}),
        ...(input.operationId ? { operationId: input.operationId } : {}),
      },
    });
  }

  async getRestartOperation(operationId: string): Promise<PlatformRestartOperation> {
    return this.client.fetch<PlatformRestartOperation>(
      `/admin/platform/restart/${encodeURIComponent(operationId)}`,
    );
  }

  async getUpdates(): Promise<PlatformUpdatesStatus> {
    return this.client.fetch<PlatformUpdatesStatus>('/admin/platform/updates');
  }

  async checkUpdates(): Promise<PlatformUpdatesStatus> {
    return this.client.fetch<PlatformUpdatesStatus>('/admin/platform/updates/check', {
      method: 'POST',
    });
  }

  async applyUpdate(input: ApplyPlatformUpdateInput): Promise<ApplyPlatformUpdateResult> {
    return this.client.fetch<ApplyPlatformUpdateResult>('/admin/platform/updates/apply', {
      method: 'POST',
      data: input,
    });
  }

  async getUpdateOperation(operationId: string): Promise<PlatformUpdateOperation> {
    return this.client.fetch<PlatformUpdateOperation>(
      `/admin/platform/updates/operations/${encodeURIComponent(operationId)}`,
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

  async createMcpProposal(input: {
    scope: 'platform' | 'project';
    projectId?: string | null;
    operation: 'add' | 'update' | 'remove';
    serverId: string;
    config?: PlatformMcpServerConfig;
    reason?: string;
  }): Promise<{ proposal: PlatformMcpProposal }> {
    return this.client.fetch<{ proposal: PlatformMcpProposal }>('/platform/mcp/proposals', {
      method: 'POST',
      data: {
        scope: input.scope,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        operation: input.operation,
        serverId: input.serverId,
        ...(input.config ? { config: input.config } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
  }

  async getMcpCatalog(query?: string): Promise<PlatformMcpCatalogSnapshot> {
    return this.client.fetch<PlatformMcpCatalogSnapshot>('/platform/mcp/catalog', {
      params: query ? { q: query } : undefined,
    });
  }

  async previewMcpJsonImport(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    json: string;
  }): Promise<PlatformMcpJsonImportPreview> {
    return this.client.fetch<PlatformMcpJsonImportPreview>('/platform/mcp/import/preview', {
      method: 'POST',
      data: {
        scope: input.scope,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        json: input.json,
      },
    });
  }

  async importMcpJson(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    json: string;
  }): Promise<PlatformMcpJsonImportResult> {
    return this.client.fetch<PlatformMcpJsonImportResult>('/platform/mcp/import', {
      method: 'POST',
      data: {
        scope: input.scope,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        json: input.json,
      },
    });
  }

  async startMcpOAuth(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    serverId: string;
    grantKind?: 'per-user' | 'service-account';
    returnPath?: string;
  }): Promise<{ authorizationUrl: string }> {
    return this.client.fetch<{ authorizationUrl: string }>('/platform/mcp/oauth/start', {
      method: 'POST',
      data: {
        scope: input.scope,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        serverId: input.serverId,
        ...(input.grantKind ? { grantKind: input.grantKind } : {}),
        ...(input.returnPath ? { returnPath: input.returnPath } : {}),
      },
    });
  }

  async disconnectMcpOAuth(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    serverId: string;
    grantKind?: 'per-user' | 'service-account';
  }): Promise<{ serverId: string; grantKind: 'per-user' | 'service-account'; scope: PlatformMcpScope; removed: boolean }> {
    return this.client.fetch(
      `/platform/mcp/oauth/grants/${encodeURIComponent(input.serverId)}`,
      {
        method: 'DELETE',
        params: {
          scope: input.scope,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.grantKind ? { grantKind: input.grantKind } : {}),
        },
      },
    );
  }

  async getExternalMcpClients(
    projectId: string,
    tokenMode: ExternalMcpTokenMode = 'shared',
  ): Promise<ExternalMcpClientsSnapshot> {
    return this.client.fetch<ExternalMcpClientsSnapshot>('/platform/mcp/clients', {
      params: { projectId, tokenMode },
    });
  }

  async installExternalMcpClient(input: {
    projectId: string;
    client: ManagedExternalMcpClient;
    tokenMode?: ExternalMcpTokenMode;
  }): Promise<ExternalMcpClientInstallResult> {
    return this.client.fetch<ExternalMcpClientInstallResult>('/platform/mcp/clients/install', {
      method: 'POST',
      data: {
        projectId: input.projectId,
        client: input.client,
        tokenMode: input.tokenMode ?? 'shared',
      },
    });
  }

  async removeExternalMcpClient(input: {
    projectId: string;
    client: ManagedExternalMcpClient;
    tokenMode?: ExternalMcpTokenMode;
  }): Promise<ExternalMcpClientRemoveResult> {
    return this.client.fetch<ExternalMcpClientRemoveResult>('/platform/mcp/clients/remove', {
      method: 'POST',
      data: {
        projectId: input.projectId,
        client: input.client,
        tokenMode: input.tokenMode ?? 'shared',
      },
    });
  }
}
