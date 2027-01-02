/**
 * Execution backend contracts for `@kb-labs/agents` (`S-413.4`).
 *
 * Separates backend selection from LLM tier routing and Tool Policy so Studio,
 * REST, and tests share one versioned capability contract per runner.
 */

import type { VendorUsage } from './usage.js';
import type { ToolAuthorityServices, ToolPolicyMode } from '../core/tools/tool-authority.js';
import type { ThreadAccessProfileId } from '../core/tools/access-profile.js';
import type { AgentEvent, ToolPack } from '../contracts/index.js';

export const AGENT_BACKEND_IDS = ['native', 'codex', 'agy', 'claude', 'gemini'] as const;
export type AgentBackendId = (typeof AGENT_BACKEND_IDS)[number];
export type ExternalRunnerId = Exclude<AgentBackendId, 'native'>;

export function isAgentBackendId(value: unknown): value is AgentBackendId {
  return typeof value === 'string' && (AGENT_BACKEND_IDS as readonly string[]).includes(value);
}

export function isExternalRunnerId(value: unknown): value is ExternalRunnerId {
  return isAgentBackendId(value) && value !== 'native';
}

export interface ExternalRunnerPolicy {
  readonly mode: 'disabled' | 'allowlist';
  readonly allowedRunners: readonly ExternalRunnerId[];
}

export type RunnerExecutionBoundary =
  | { readonly kind: 'local-host' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'isolated'; readonly executionScopeId: string; readonly revision: number };

export type RunnerOperation = 'discover' | 'verify' | 'models' | 'limits' | 'execute';

export interface RunnerAccessDecision {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly code?: string;
  readonly policyRevision: number;
}

export interface BackendModelOption {
  readonly id: string;
  readonly label: string;
  readonly defaultEffort?: string;
  readonly supportedEfforts?: readonly string[];
  readonly contextWindow?: number;
}

export interface AgentBackendCapabilities {
  readonly schemaVersion: 1;
  readonly id: AgentBackendId;
  readonly label: string;
  readonly kind: 'native' | 'cli';
  readonly implemented: boolean;
  readonly localOnly: boolean;
  readonly streaming: boolean;
  readonly controlledReadOnly: boolean;
  readonly supportsInteractiveApproval: boolean;
  readonly supportsMidRunCorrection: boolean;
  readonly supportsMcpInjection: boolean;
  readonly supportsResume: boolean;
  readonly supportsTierRouting: boolean;
  readonly supportsAutoEscalation: boolean;
  readonly supportsResponseMode: boolean;
  readonly supportsCompaction: boolean;
  readonly supportsModelSelection: boolean;
  readonly supportsEffortSelection: boolean;
  /** How vendor reports token usage on resumed turns. Defaults to `'cumulative'`. */
  readonly usageSemantics?: 'turn' | 'cumulative';
  /** Tool policy modes in which non-read-only `execute` is permitted. */
  readonly supportsExecuteWithPolicy: readonly ToolPolicyMode[];
}

export interface VendorSessionBinding {
  readonly tenantId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly vendorId: Exclude<AgentBackendId, 'native'>;
  readonly vendorSessionId: string;
  readonly cumulativeUsage?: VendorUsage;
  readonly workspaceId: string;
  readonly canonicalCwd: string;
  readonly profileId: ThreadAccessProfileId;
  readonly policyRevision: number;
}

export interface CliBackendConfigEntry {
  enabled?: boolean;
  /** Optional explicit executable path (used for custom installs or deterministic mock-CLI tests). */
  binaryPath?: string;
  model?: string;
  timeoutMs?: number;
}

export interface AgentsBackendsConfig {
  default?: AgentBackendId;
  policy?: ExternalRunnerPolicy;
  codex?: CliBackendConfigEntry;
  agy?: CliBackendConfigEntry;
  claude?: CliBackendConfigEntry;
  gemini?: CliBackendConfigEntry;
}

export function getCliBackendEntry(
  config: AgentsBackendsConfig | undefined,
  backendId: ExternalRunnerId,
): CliBackendConfigEntry | undefined {
  if (!config) { return undefined; }
  const entry = config[backendId];
  return entry && typeof entry === 'object' ? entry : undefined;
}

export interface CliRunnerConfig {
  readonly sessionId: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly workingDir: string;
  readonly securedMode: boolean;
  readonly mode: 'execute' | 'plan';
  readonly toolPolicyMode: ToolPolicyMode;
  readonly accessProfileId: ThreadAccessProfileId;
  readonly policyRevision: number;
  readonly interactive?: ToolAuthorityServices & {
    packs: readonly ToolPack[];
    confirm: NonNullable<ToolAuthorityServices['confirm']>;
    history?: string;
    nonHumanPrincipal?: boolean;
    onManifestTouched?: () => Promise<void> | void;
  };
  readonly systemInstructions?: string;
  /** Strictly allowlisted `KB_MCP_TOKEN*` ephemeral lease entries injected per run (`ADR-0077`). */
  readonly ephemeralEnv?: Readonly<Record<string, string>>;
  readonly model?: string;
  readonly effort?: string;
  readonly contextWindow?: number;
  readonly sessionStorageDir?: string;
  readonly binaryPath?: string;
  readonly timeoutMs?: number;
  readonly existingBinding?: VendorSessionBinding;
  readonly onEvent?: (event: AgentEvent) => void;
  readonly onBinding?: (binding: VendorSessionBinding) => void;
}
