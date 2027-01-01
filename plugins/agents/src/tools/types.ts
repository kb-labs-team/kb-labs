import type { ToolRunScope } from '../contracts/tool-pack.js';
/**
 * Tool types and interfaces
 */

import type {
  ToolDefinition,
  ToolResult,
  SpawnAgentRequest,
  SpawnAgentResult,
  AsyncTask,
  ToolResultArtifact,
  EvidenceRequirements,
  KernelState,
  RepositoryModel,
  ToolCapability,
} from '../contracts/index.js';
import type { ICache } from '@kb-labs/sdk/types';
import type { IDocumentDatabase } from '@kb-labs/sdk';
import type { IWorkspaceProvider } from './workspace-provider.js';

/**
 * Tool executor function
 */
export type ToolExecutor = (input: Record<string, unknown>, scope?: ToolRunScope) => Promise<ToolResult> | ToolResult;

/**
 * Visibility tier for Studio transcript presentation.
 * Internal bookkeeping tools are folded behind a quiet toggle by default.
 */
export type ToolVisibilityTier = 'primary' | 'internal';

/**
 * Tool registration
 */
export interface Tool {
  definition: ToolDefinition;
  executor: ToolExecutor;
  /** Optional UI presentation hint (`primary` by default). */
  visibility?: ToolVisibilityTier;
}

export interface ToolPolicy {
  id: string;
  allows(toolName: string, context: ToolContext): boolean;
  allowsCapability?(capability: ToolCapability, context: ToolContext, toolName: string): boolean;
}

export interface ToolExecutionEnvelope {
  result: ToolResult;
  artifact: ToolResultArtifact;
}

export interface SessionMemoryBridge {
  loadKernelState(): Promise<KernelState | null>;
  recordConstraint(content: string): Promise<KernelState>;
  recordCorrection(input: {
    content: string;
    invalidates?: string[];
    asConstraint?: boolean;
  }): Promise<KernelState>;
}

export interface ToolResponseRequirements {
  requirements: EvidenceRequirements;
  rationale: string;
}

/**
 * Interface for ArchiveMemory (Tier 2: Cold Storage).
 * Defined here to avoid circular dependency: agent-tools cannot import agent-core.
 */
export interface IArchiveMemory {
  recallByFilePath(filePath: string): { fullOutput: string; iteration: number; toolName: string } | null;
  recallByToolName(toolName: string, limit?: number): Array<{ fullOutput: string; iteration: number; toolName: string; filePath?: string }>;
  recallByIteration(iteration: number): Array<{ fullOutput: string; iteration: number; toolName: string; filePath?: string }>;
  search(keyword: string, limit?: number): Array<{ fullOutput: string; toolName: string; iteration: number; filePath?: string }>;
  getArchivedFilePaths(): string[];
  hasFile(filePath: string): boolean;
  getSummaryHint(): string;
}

/**
 * Tool context (working directory, etc.)
 */
export interface ToolContext {
  sessionRootDir?: string;
  workingDir: string;
  securedMode?: boolean;
  tenantId?: string;
  projectId?: string;
  documentDatabase?: IDocumentDatabase;
  mcp?: import('../mcp/project-service.js').ProjectMcpService;
  /** Optional Host endpoint configuration for proposal-only plugin enable requests. */
  pluginEnableEndpoint?: {
    projectId?: string;
    gatewayUrl?: string;
    headers?: Readonly<Record<string, string>>;
    fetchImpl?: typeof fetch;
  };
  /** Optional injectable handler for `plugin_propose_enable`. */
  proposePluginEnable?: (input: { projectId: string; packageId: string; reason?: string }) => Promise<unknown>;
  /** Trusted project thread service, when the runtime supports thread operations. */
  threads?: import('./tools/threads/thread-service.js').ProjectThreadService;
  repositoryModel?: RepositoryModel;
  currentTask?: string;
  sessionId?: string;
  verbose?: boolean;
  /** Shared platform cache adapter (optional) */
  cache?: ICache;
  /** Files that were read in this session (for edit protection) */
  filesRead?: Set<string>;
  /** File content hashes from when files were read (for change detection) */
  filesReadHash?: Map<string, string>;
  /** Only file reads establish evidence. Writes must not refresh these revisions. */
  readRevisions?: Map<string, string>;
  /** Only local writes in this run can substantiate declared output paths. */
  writeRevisions?: Map<string, string>;
  /** Agent ID for attribution */
  agentId?: string;
  /** Archive memory for cold storage recall (Tier 2) */
  archiveMemory?: IArchiveMemory;
  /**
   * If set, only tools whose names are in this set will be registered.
   * Used by plan mode to restrict both the plan-writer and any sub-agents
   * it spawns to read-only tools — without touching AgentConfig.
   */
  allowedTools?: Set<string>;
  /** Async task manager for sub-agent delegation (submit/status/collect). */
  taskManager?: ITaskManager;
  /** Run-local revision shared only by the plan writer, evaluator and reporting tool. */
  planReview?: { draft?: { markdown: string; passed: boolean } };
  /**
   * Workspace provider for remote fs/search/shell operations (Cursor-model).
   * When set, workspace tools proxy through this provider instead of native fs.
   * When not set, tools use native fs directly (backwards compatible).
   *
   * @see ADR-0017: Workspace Agent Architecture (Phase 3)
   */
  workspaceProvider?: IWorkspaceProvider;
  /** Canonical session memory bridge backed by kernel/store artifacts. */
  sessionMemory?: SessionMemoryBridge;
  /** Optional resolver for answer-time evidence requirements. */
  responseRequirementsResolver?: (input: {
    task?: string;
    answer: string;
    kernel: KernelState | null;
  }) => Promise<ToolResponseRequirements> | ToolResponseRequirements;
  /** Optional capability map for internal or external tool providers. */
  toolCapabilitiesByName?: Map<string, ToolCapability[]>;
}

/**
 * Interface for async task management.
 * Defined here to avoid circular dependency: agent-tools cannot import agent-core.
 * Implemented by TaskMiddleware in agent-core.
 */
export interface ITaskManager {
  submit(description: string, request: SpawnAgentRequest): Promise<AsyncTask>;
  getStatus(taskId?: string): AsyncTask | AsyncTask[] | null;
  collect(taskId: string): Promise<SpawnAgentResult>;
}
