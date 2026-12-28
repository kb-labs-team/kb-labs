/**
 * @module @kb-labs/studio-data-client/mocks/mock-platform-source
 * Mock implementation of PlatformDataSource for development
 */

import type {
  FreshGatewayHealth,
  PatchPlatformAdapterInput,
  PatchPlatformAdapterResult,
  PlatformAdaptersSnapshot,
  PlatformBuiltinMcpEndpoint,
  PlatformConfigWithMeta,
  PlatformDataSource,
  PlatformEffectiveMcpServerConfig,
  PlatformMcpScope,
  PlatformMcpServerConfig,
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
} from '../sources/platform-source';

function mergeMockMcpServers(
  platformServers: PlatformMcpServerConfig[],
  projectServers: PlatformMcpServerConfig[],
): PlatformEffectiveMcpServerConfig[] {
  const byId = new Map<string, PlatformEffectiveMcpServerConfig>();
  for (const server of platformServers) {
    byId.set(server.id, { ...server, source: 'platform' });
  }
  for (const server of projectServers) {
    byId.set(server.id, { ...server, source: 'project' });
  }
  return Array.from(byId.values());
}

function mockBuiltinEndpoint(projectId: string): PlatformBuiltinMcpEndpoint {
  return {
    id: 'kb-labs',
    name: 'KB Labs',
    transport: 'http',
    url: `http://localhost:4000/api/v1/projects/${encodeURIComponent(projectId)}/mcp`,
  };
}

export class MockPlatformSource implements PlatformDataSource {
  private revision = 'mock-rev-1';
  private bootId = 'mock-boot-1';
  private pendingRestart: PlatformPendingRestart = { required: false, changedPaths: [] };
  private platformMcpServers: PlatformMcpServerConfig[] = [];
  private projectMcpServers = new Map<string, PlatformMcpServerConfig[]>();

  async getConfig(): Promise<PlatformConfigWithMeta> {
    return {
      schema: 'kb.platform.config/1',
      ts: new Date().toISOString(),
      bootId: this.bootId,
      activeConfigRevision: this.revision,
      adapters: {
        llm: ['@kb-labs/adapters-openai', '@kb-labs/adapters-vibeproxy'],
        embeddings: '@kb-labs/adapters-openai/embeddings',
        storage: '@kb-labs/adapters-fs',
        logger: '@kb-labs/adapters-pino',
        analytics: '@kb-labs/adapters-analytics-sqlite',
        vectorStore: '@kb-labs/adapters-qdrant',
        cache: '@kb-labs/adapters-redis',
      },
      adapterOptions: {
        llm: { defaultModel: 'gpt-4o-mini' },
        vectorStore: { url: 'http://localhost:6333' },
        cache: { url: 'redis://localhost:6379' },
      },
      execution: { mode: 'in-process' },
      redacted: [],
      capabilities: { adapters: { writable: true }, restartMode: 'manual' },
      pendingRestart: this.pendingRestart,
      lastRestartOperation: null,
    };
  }

  async getAdapters(): Promise<PlatformAdaptersSnapshot> {
    return {
      schema: 'kb.platform.adapters/1',
      bootId: this.bootId,
      activeConfigRevision: 'mock-rev-1',
      revision: this.revision,
      capabilities: { adapters: { writable: true }, restartMode: 'manual' },
      pendingRestart: this.pendingRestart,
      lastRestartOperation: null,
      slots: [],
    };
  }

  async patchAdapter(input: PatchPlatformAdapterInput): Promise<PatchPlatformAdapterResult> {
    this.revision = `mock-rev-${Date.now()}`;
    const changedPaths = Object.keys(input.options ?? {}).map((k) => `platform.adapterOptions.${input.slot}.${k}`);
    this.pendingRestart = {
      required: true,
      baseRevision: 'mock-rev-1',
      stagedRevision: this.revision,
      changedPaths,
    };
    return {
      slot: input.slot,
      revision: this.revision,
      activeConfigRevision: 'mock-rev-1',
      changed: true,
      pendingRestart: this.pendingRestart,
      changedPaths,
    };
  }

  async discardStagedAdapters(): Promise<{ revision: string; pendingRestart: PlatformPendingRestart }> {
    this.revision = 'mock-rev-1';
    this.pendingRestart = { required: false, changedPaths: [] };
    return { revision: this.revision, pendingRestart: this.pendingRestart };
  }

  async restartHost(): Promise<TriggerHostRestartResult> {
    return {
      operationId: 'mock-op-1',
      status: 'prepared',
      priorBootId: this.bootId,
    };
  }

  async getRestartOperation(operationId: string): Promise<PlatformRestartOperation> {
    const now = new Date().toISOString();
    return {
      operationId,
      status: 'succeeded',
      priorBootId: this.bootId,
      newBootId: 'mock-boot-2',
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
    };
  }

  async probeFreshHealth(): Promise<FreshGatewayHealth> {
    return { status: 'healthy', bootId: this.bootId, activeConfigRevision: this.revision };
  }

  async getMcpServers(
    scope: PlatformMcpScope,
    projectId?: string | null,
  ): Promise<PlatformMcpServersSnapshot> {
    const normalizedProjectId = projectId?.trim() || undefined;
    if (scope === 'platform') {
      return {
        scope,
        servers: this.platformMcpServers.map((s) => ({ ...s })),
        inheritedPlatformServers: [],
        ...(normalizedProjectId ? { projectId: normalizedProjectId, builtin: mockBuiltinEndpoint(normalizedProjectId) } : {}),
        securedMode: false,
        mcpAuthRequired: false,
        canMintTokens: true,
      };
    }

    if (!normalizedProjectId) {
      throw new Error('projectId is required for project scope');
    }
    const projectServers = this.projectMcpServers.get(normalizedProjectId) ?? [];
    return {
      scope,
      projectId: normalizedProjectId,
      servers: projectServers.map((s) => ({ ...s })),
      inheritedPlatformServers: this.platformMcpServers.map((s) => ({ ...s })),
      effectiveServers: mergeMockMcpServers(this.platformMcpServers, projectServers),
      builtin: mockBuiltinEndpoint(normalizedProjectId),
      securedMode: false,
      mcpAuthRequired: false,
      canMintTokens: true,
    };
  }

  async saveMcpServer(input: SavePlatformMcpServerInput): Promise<SavePlatformMcpServerResult> {
    const normalizedProjectId = input.projectId?.trim() || undefined;
    const saved: PlatformMcpServerConfig = {
      ...input.config,
      allowedTools: [...input.config.allowedTools],
      ...(input.config.args ? { args: [...input.config.args] } : {}),
      ...(input.config.envRefs ? { envRefs: { ...input.config.envRefs } } : {}),
      ...(input.config.headerRefs ? { headerRefs: { ...input.config.headerRefs } } : {}),
    };

    if (input.scope === 'platform') {
      const idx = this.platformMcpServers.findIndex((s) => s.id === saved.id);
      if (idx >= 0) {
        this.platformMcpServers[idx] = saved;
      } else {
        this.platformMcpServers.push(saved);
      }
      return { scope: input.scope, server: { ...saved } };
    }

    if (!normalizedProjectId) {
      throw new Error('projectId is required for project scope');
    }
    const current = this.projectMcpServers.get(normalizedProjectId) ?? [];
    const idx = current.findIndex((s) => s.id === saved.id);
    const next = idx >= 0
      ? current.map((s, i) => (i === idx ? saved : s))
      : [...current, saved];
    this.projectMcpServers.set(normalizedProjectId, next);
    return { scope: input.scope, projectId: normalizedProjectId, server: { ...saved } };
  }

  async removeMcpServer(input: RemovePlatformMcpServerInput): Promise<RemovePlatformMcpServerResult> {
    const normalizedProjectId = input.projectId?.trim() || undefined;
    if (input.scope === 'platform') {
      const before = this.platformMcpServers.length;
      this.platformMcpServers = this.platformMcpServers.filter((s) => s.id !== input.id);
      return {
        scope: input.scope,
        ...(normalizedProjectId ? { projectId: normalizedProjectId } : {}),
        id: input.id,
        removed: this.platformMcpServers.length < before,
      };
    }

    if (!normalizedProjectId) {
      throw new Error('projectId is required for project scope');
    }
    const current = this.projectMcpServers.get(normalizedProjectId) ?? [];
    const next = current.filter((s) => s.id !== input.id);
    this.projectMcpServers.set(normalizedProjectId, next);
    return {
      scope: input.scope,
      projectId: normalizedProjectId,
      id: input.id,
      removed: next.length < current.length,
    };
  }

  async testMcpServer(input: TestPlatformMcpServerInput): Promise<TestPlatformMcpServerResult> {
    const normalizedProjectId = input.projectId?.trim() || undefined;
    let target = input.config;
    if (!target && input.id) {
      if (input.scope === 'platform') {
        target = this.platformMcpServers.find((s) => s.id === input.id);
      } else {
        if (!normalizedProjectId) {
          throw new Error('projectId is required for project scope');
        }
        const projectServers = this.projectMcpServers.get(normalizedProjectId) ?? [];
        target = projectServers.find((s) => s.id === input.id)
          ?? this.platformMcpServers.find((s) => s.id === input.id);
      }
      if (!target) {
        throw new Error(`MCP server "${input.id}" was not found.`);
      }
    }
    if (!target) {
      throw new Error('Provide either config or id to test an MCP server.');
    }

    const tool = {
      name: `${target.id}.ping`,
      description: `Mock health tool for ${target.name}`,
      inputSchema: { type: 'object', properties: {} },
      definitionTokens: 24,
    };
    return {
      discovery: {
        serverId: target.id,
        tools: [tool],
        definitionTokens: tool.definitionTokens,
      },
    };
  }

  async updateMcpPolicy(input: { allowUserMcpServers?: boolean; allowSharedOAuthGrants?: boolean; allowedRemoteDomains?: string[] }) {
    return { mcpPolicy: input };
  }

  async listMcpProposals() {
    return { proposals: [] };
  }

  async getMcpCatalog() {
    return { entries: [], sources: [{ id: 'curated', label: 'Curated', enabled: true }], errors: [] };
  }

  async previewMcpJsonImport() {
    return { format: null, entries: [], issues: [] };
  }

  async importMcpJson(input: { scope: PlatformMcpScope; projectId?: string | null; json: string }) {
    return { scope: input.scope, ...(input.projectId ? { projectId: input.projectId } : {}), format: null, imported: [], issues: [] };
  }
}
