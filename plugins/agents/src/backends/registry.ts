/**
 * Backend registry and safe local-only binary presence detection (`S-413.4`).
 *
 * Security invariant: never probes host PATH or binaries in `securedMode`,
 * and never executes `--version` during discovery.
 */

import { findExecutableOnPath } from './base-cli-runner.js';
import { CODEX_BACKEND_CAPABILITIES, CodexCliRunner } from './codex-cli-runner.js';
import type {
  AgentBackendCapabilities,
  AgentBackendId,
  AgentsBackendsConfig,
  CliRunnerConfig,
} from './types.js';
import type { IAgentRunner } from '../sdk/index.js';

export const NATIVE_BACKEND_CAPABILITIES: AgentBackendCapabilities = Object.freeze({
  schemaVersion: 1,
  id: 'native',
  label: 'KB Labs Native',
  kind: 'native',
  implemented: true,
  localOnly: false,
  streaming: true,
  controlledReadOnly: true,
  supportsInteractiveApproval: true,
  supportsMidRunCorrection: true,
  supportsMcpInjection: true,
  supportsResume: true,
  supportsExecuteWithPolicy: Object.freeze(['ask', 'auto', 'full'] as const),
});

const STUB_CLI_BACKENDS: readonly AgentBackendCapabilities[] = Object.freeze([
  {
    schemaVersion: 1,
    id: 'agy',
    label: 'Antigravity (AGY)',
    kind: 'cli',
    implemented: false,
    localOnly: true,
    streaming: true,
    controlledReadOnly: true,
    supportsInteractiveApproval: false,
    supportsMidRunCorrection: false,
    supportsMcpInjection: false,
    supportsResume: true,
    supportsExecuteWithPolicy: Object.freeze([]),
  },
  {
    schemaVersion: 1,
    id: 'claude',
    label: 'Claude Code CLI',
    kind: 'cli',
    implemented: false,
    localOnly: true,
    streaming: true,
    controlledReadOnly: true,
    supportsInteractiveApproval: false,
    supportsMidRunCorrection: false,
    supportsMcpInjection: false,
    supportsResume: true,
    supportsExecuteWithPolicy: Object.freeze([]),
  },
  {
    schemaVersion: 1,
    id: 'gemini',
    label: 'Gemini CLI',
    kind: 'cli',
    implemented: false,
    localOnly: true,
    streaming: true,
    controlledReadOnly: true,
    supportsInteractiveApproval: false,
    supportsMidRunCorrection: false,
    supportsMcpInjection: false,
    supportsResume: true,
    supportsExecuteWithPolicy: Object.freeze([]),
  },
]);

export interface BackendDescriptor extends AgentBackendCapabilities {
  readonly available: boolean;
  readonly enabled: boolean;
}

export function getBackendCapabilities(id: AgentBackendId): AgentBackendCapabilities {
  if (id === 'native') { return NATIVE_BACKEND_CAPABILITIES; }
  if (id === 'codex') { return CODEX_BACKEND_CAPABILITIES; }
  const stub = STUB_CLI_BACKENDS.find((item) => item.id === id);
  if (!stub) { throw new Error(`Unknown backend "${id}".`); }
  return stub;
}

export function listAvailableBackends(options: {
  securedMode: boolean;
  config?: AgentsBackendsConfig;
}): BackendDescriptor[] {
  const native: BackendDescriptor = {
    ...NATIVE_BACKEND_CAPABILITIES,
    available: true,
    enabled: true,
  };
  if (options.securedMode) {
    return [native];
  }

  const cliEntries: BackendDescriptor[] = [CODEX_BACKEND_CAPABILITIES, ...STUB_CLI_BACKENDS].map((caps) => {
    const cfg = options.config?.[caps.id as keyof AgentsBackendsConfig];
    const entry = typeof cfg === 'object' ? cfg : undefined;
    const enabled = caps.implemented && entry?.enabled !== false;
    const binaryName = entry?.binaryPath ?? caps.id;
    const available = caps.implemented && Boolean(findExecutableOnPath(binaryName));
    return {
      ...caps,
      available,
      enabled,
    };
  });

  return [native, ...cliEntries];
}

export function createCliBackendRunner(
  backendId: Exclude<AgentBackendId, 'native'>,
  config: CliRunnerConfig,
): IAgentRunner {
  if (backendId === 'codex') {
    return new CodexCliRunner(config);
  }
  throw new Error(`CLI backend "${backendId}" is not yet implemented.`);
}
