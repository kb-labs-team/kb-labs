/**
 * Backend registry and safe local-only binary presence detection (`S-413.4`).
 *
 * Security invariant: never probes host PATH, binaries, or local vendor model
 * caches in `securedMode`, never executes `--version` during discovery, and
 * never reads auth tokens or credentials.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findExecutableOnPath } from './base-cli-runner.js';
import { CODEX_BACKEND_CAPABILITIES, CodexCliRunner } from './codex-cli-runner.js';
import { CLAUDE_BACKEND_CAPABILITIES, ClaudeCodeCliRunner } from './claude-cli-runner.js';
import { AGY_BACKEND_CAPABILITIES, AgyCliRunner, getCachedAgyModels } from './agy-cli-runner.js';
import { computeRunnerPolicyRevision, resolveRunnerAccess } from './policy.js';
import {
  getCliBackendEntry,
  type AgentBackendCapabilities,
  type AgentBackendId,
  type AgentsBackendsConfig,
  type BackendModelOption,
  type CliRunnerConfig,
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
  supportsTierRouting: true,
  supportsAutoEscalation: true,
  supportsResponseMode: true,
  supportsCompaction: true,
  supportsModelSelection: false,
  supportsEffortSelection: true,
  supportsExecuteWithPolicy: Object.freeze(['ask', 'auto', 'full'] as const),
});

const STUB_CLI_BACKENDS: readonly AgentBackendCapabilities[] = Object.freeze([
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
    supportsTierRouting: false,
    supportsAutoEscalation: false,
    supportsResponseMode: false,
    supportsCompaction: false,
    supportsModelSelection: false,
    supportsEffortSelection: false,
    supportsExecuteWithPolicy: Object.freeze([]),
  },
]);

const CLAUDE_STANDARD_MODELS: readonly BackendModelOption[] = Object.freeze([
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', contextWindow: 200_000 },
  { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', contextWindow: 200_000 },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextWindow: 200_000 },
]);

export interface BackendDescriptor extends AgentBackendCapabilities {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly models?: readonly BackendModelOption[];
}

interface DiscoveredCatalog {
  defaultModel?: string;
  defaultEffort?: string;
  models?: readonly BackendModelOption[];
}

function readCodexLocalCatalog(overrideModel?: string): DiscoveredCatalog {
  const codexDir = join(homedir(), '.codex');
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;

  // Read only top-level `model` and `model_reasoning_effort` scalar keys; never touch auth files.
  try {
    const rawToml = readFileSync(join(codexDir, 'config.toml'), 'utf8');
    const lines = rawToml.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) { break; }
      const modelMatch = /^model\s*=\s*"([^"]+)"/.exec(trimmed);
      if (modelMatch?.[1]) { defaultModel = modelMatch[1]; }
      const effortMatch = /^model_reasoning_effort\s*=\s*"([^"]+)"/.exec(trimmed);
      if (effortMatch?.[1]) { defaultEffort = effortMatch[1]; }
    }
  } catch {
    // Missing or unreadable config.toml is non-fatal.
  }

  let models: BackendModelOption[] | undefined;
  try {
    const rawCache = readFileSync(join(codexDir, 'models_cache.json'), 'utf8');
    const parsed = JSON.parse(rawCache) as {
      models?: Array<{
        slug?: unknown;
        display_name?: unknown;
        default_reasoning_level?: unknown;
        supported_reasoning_levels?: unknown;
        context_window?: unknown;
        visibility?: unknown;
      }>;
    };
    if (Array.isArray(parsed.models)) {
      const discovered: BackendModelOption[] = [];
      for (const item of parsed.models) {
        if (item.visibility !== 'list' || typeof item.slug !== 'string' || !item.slug) {
          continue;
        }
        const efforts = Array.isArray(item.supported_reasoning_levels)
          ? item.supported_reasoning_levels
              .map((lvl) => {
                if (typeof lvl === 'string') { return lvl; }
                if (lvl && typeof lvl === 'object' && typeof (lvl as { effort?: unknown }).effort === 'string') {
                  return (lvl as { effort: string }).effort;
                }
                return null;
              })
              .filter((e): e is string => Boolean(e))
          : undefined;
        discovered.push({
          id: item.slug,
          label: typeof item.display_name === 'string' && item.display_name ? item.display_name : item.slug,
          ...(typeof item.default_reasoning_level === 'string' ? { defaultEffort: item.default_reasoning_level } : {}),
          ...(efforts && efforts.length > 0 ? { supportedEfforts: efforts } : {}),
          ...(typeof item.context_window === 'number' && Number.isFinite(item.context_window) && item.context_window > 0
            ? { contextWindow: item.context_window }
            : {}),
        });
      }
      if (discovered.length > 0) {
        models = discovered;
      }
    }
  } catch {
    // Missing or unreadable models_cache.json is non-fatal.
  }

  const effectiveDefaultModel = overrideModel ?? defaultModel ?? models?.[0]?.id;
  const matchedModel = models?.find((m) => m.id === effectiveDefaultModel);
  const effectiveDefaultEffort = defaultEffort ?? matchedModel?.defaultEffort;
  return {
    ...(effectiveDefaultModel ? { defaultModel: effectiveDefaultModel } : {}),
    ...(effectiveDefaultEffort ? { defaultEffort: effectiveDefaultEffort } : {}),
    ...(models ? { models } : {}),
  };
}

function discoverBackendCatalog(
  id: AgentBackendId,
  overrideModel?: string,
  executable?: string,
  policyRevision?: number,
): DiscoveredCatalog {
  if (id === 'codex') {
    return readCodexLocalCatalog(overrideModel);
  }
  if (id === 'agy') {
    const cached = getCachedAgyModels(executable ?? 'agy', policyRevision ?? 1);
    return {
      ...(overrideModel ? { defaultModel: overrideModel } : {}),
      models: cached.models,
    };
  }
  if (id === 'claude') {
    return {
      defaultModel: overrideModel ?? CLAUDE_STANDARD_MODELS[0]!.id,
      models: CLAUDE_STANDARD_MODELS,
    };
  }
  return {};
}

export function resolveBackendModelContextWindow(
  backendId: AgentBackendId,
  modelId: string | undefined,
  config?: AgentsBackendsConfig,
): number | undefined {
  if (backendId === 'native') { return undefined; }
  const cfg = getCliBackendEntry(config, backendId);
  const override = cfg?.model;
  const catalog = discoverBackendCatalog(backendId, override);
  const target = modelId ?? catalog.defaultModel;
  return catalog.models?.find((m) => m.id === target)?.contextWindow;
}

export function getBackendCapabilities(id: AgentBackendId): AgentBackendCapabilities {
  if (id === 'native') { return NATIVE_BACKEND_CAPABILITIES; }
  if (id === 'codex') { return CODEX_BACKEND_CAPABILITIES; }
  if (id === 'agy') { return AGY_BACKEND_CAPABILITIES; }
  if (id === 'claude') { return CLAUDE_BACKEND_CAPABILITIES; }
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

  const cliEntries: BackendDescriptor[] = [CODEX_BACKEND_CAPABILITIES, AGY_BACKEND_CAPABILITIES, CLAUDE_BACKEND_CAPABILITIES, ...STUB_CLI_BACKENDS].map((caps) => {
    const cliId = caps.id as Exclude<AgentBackendId, 'native'>;
    const entry = getCliBackendEntry(options.config, cliId);
    const access = resolveRunnerAccess({
      backendId: caps.id,
      operation: 'discover',
      securedMode: options.securedMode,
      config: options.config,
    });
    const enabled = caps.implemented && entry?.enabled !== false && access.allowed;
    const binaryName = entry?.binaryPath ?? caps.id;
    const executable = caps.implemented ? findExecutableOnPath(binaryName) : null;
    const available = Boolean(executable);
    const policyRevision = computeRunnerPolicyRevision(options.config, caps.id);
    const catalog = available && enabled
      ? discoverBackendCatalog(caps.id, entry?.model, executable!, policyRevision)
      : {};
    return {
      ...caps,
      available,
      enabled,
      ...catalog,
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
  if (backendId === 'agy') {
    return new AgyCliRunner(config);
  }
  if (backendId === 'claude') {
    return new ClaudeCodeCliRunner(config);
  }
  throw new Error(`CLI backend "${backendId}" is not yet implemented.`);
}
