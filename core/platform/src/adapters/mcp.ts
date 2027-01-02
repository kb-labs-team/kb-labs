/**
 * @module @kb-labs/core-platform/adapters/mcp
 *
 * Governed outbound MCP client capability (`IMcpClient`, ADR-0068 / S-428).
 *
 * Plugins consume approved outbound MCP servers exclusively through this
 * contract (via `useMcp()` in `@kb-labs/sdk`) without importing
 * `@modelcontextprotocol/sdk`, reading registry files from disk, resolving
 * credentials, or knowing transport details.
 */

export type McpClientScope = 'platform' | 'project' | 'user';

export interface McpServerSummary {
  readonly id: string;
  readonly name: string;
  readonly source: McpClientScope;
  readonly enabled: boolean;
  readonly allowedToolCount: number;
}

export interface McpToolInfo {
  /** Untampered Host built-in recommendation only. Never grants authority. */
  readonly readOnlyHint?: boolean;
  readonly serverId: string;
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpToolSearchInput {
  /** Refuse a same-ID replacement from another scope or endpoint. */
  readonly requireBuiltin?: boolean;
  readonly serverId?: string;
  readonly query?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface McpToolPage {
  readonly tools: readonly McpToolInfo[];
  readonly nextCursor?: string;
  readonly total: number;
}

export interface McpToolCallInput {
  /** Refuse a same-ID replacement from another scope or endpoint. */
  readonly requireBuiltin?: boolean;
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface McpToolCallResult {
  readonly serverId: string;
  readonly toolName: string;
  readonly content: readonly unknown[];
  /**
   * Opaque bounded structured payload forwarded from MCP tool responses (ADR-0075).
   * Intentionally untyped here to avoid introducing a dependency on `@kb-labs/plugin-contracts`.
   */
  readonly structuredContent?: unknown;
  /**
   * Opaque bounded `_meta` carrier forwarded from MCP tool responses (ADR-0075).
   * Higher layers validate any `kbSurface` descriptor fail-closed.
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

export type McpProposalOperation = 'add' | 'update' | 'remove';

export interface McpServerDefinitionInput {
  readonly id: string;
  readonly name: string;
  readonly transport: 'stdio' | 'sse' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly envRefs?: Readonly<Record<string, string>>;
  readonly headerRefs?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly allowedTools: readonly string[];
}

export interface McpChangeProposalInput {
  readonly scope?: 'platform' | 'project';
  readonly operation: McpProposalOperation;
  readonly serverId: string;
  readonly config?: McpServerDefinitionInput;
  readonly reason?: string;
  readonly sessionId?: string;
}

export interface McpProposalReceipt {
  readonly proposalId: string;
  readonly status: 'pending' | 'approved' | 'declined';
  readonly scope: 'platform' | 'project';
  readonly serverId: string;
  readonly operation: McpProposalOperation;
  readonly activityId?: string;
  readonly interactionId?: string;
  readonly createdAt: string;
}

export interface McpRunnerLeaseInput {
  readonly runId: string;
  readonly backendId: 'agy' | 'codex' | 'claude' | 'gemini';
  readonly executionScope: 'all' | 'dev' | 'read-only';
  readonly ttlMs?: number;
}

export interface McpRunnerLeaseRevokeOptions {
  readonly runId?: string;
}

export interface McpRunnerLeaseReceipt {
  readonly leaseId: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly envVarName: string;
  readonly isolatedEnvVarName?: string;
}

export interface IMcpClient {
  listServers(): Promise<readonly McpServerSummary[]>;
  searchTools(input?: McpToolSearchInput): Promise<McpToolPage>;
  callTool(input: McpToolCallInput): Promise<McpToolCallResult>;
  proposeChange(input: McpChangeProposalInput): Promise<McpProposalReceipt>;
  acquireRunnerLease?(input: McpRunnerLeaseInput): Promise<McpRunnerLeaseReceipt | null>;
  revokeRunnerLease?(leaseId: string, options?: McpRunnerLeaseRevokeOptions): Promise<void>;
}
