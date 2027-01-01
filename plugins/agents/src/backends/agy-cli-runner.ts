/**
 * Antigravity (AGY) CLI local backend runner (`S-492.13`).
 *
 * Uses `agy --output-format stream-json --input-format stream-json` with:
 *  - single NDJSON prompt record delivered strictly via stdin
 *  - full vendor model IDs preserved verbatim (no effort suffix guessing)
 *  - curated fallback catalog refreshed only during explicit `verify` (never on GET discovery)
 *  - `controlledReadOnly: false` and `supportsExecuteWithPolicy: ['full']` until
 *    sandboxed read-only & interactive approval bridges are proven live.
 */

import { BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
import { vendorUsage } from './usage.js';
import type { AgentBackendCapabilities, BackendModelOption } from './types.js';

export const AGY_BACKEND_CAPABILITIES: AgentBackendCapabilities = Object.freeze({
  schemaVersion: 1,
  id: 'agy',
  label: 'Antigravity (AGY)',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  streaming: true,
  controlledReadOnly: false,
  supportsInteractiveApproval: false,
  supportsMidRunCorrection: false,
  supportsMcpInjection: false,
  supportsResume: true,
  supportsTierRouting: false,
  supportsAutoEscalation: false,
  supportsResponseMode: false,
  supportsCompaction: false,
  supportsModelSelection: true,
  supportsEffortSelection: false,
  usageSemantics: 'turn',
  supportsExecuteWithPolicy: Object.freeze(['full'] as const),
});

export const AGY_CURATED_MODELS: readonly BackendModelOption[] = Object.freeze([
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
]);

export interface AgyModelCatalogCacheEntry {
  readonly models: readonly BackendModelOption[];
  readonly source: 'live';
  readonly fetchedAt: string;
  readonly stale: boolean;
}

const AGY_CATALOG_TTL_MS = 30 * 60 * 1000;
const agyModelCache = new Map<string, { entry: AgyModelCatalogCacheEntry; expiresAt: number }>();

export function agyCatalogCacheKey(executable: string, policyRevision: number): string {
  return `agy:${executable}:${policyRevision}`;
}

export function getCachedAgyModels(
  executable: string,
  policyRevision: number,
  now = Date.now(),
): { models: readonly BackendModelOption[]; source: 'curated' | 'live'; fetchedAt?: string; stale: boolean } {
  const cached = agyModelCache.get(agyCatalogCacheKey(executable, policyRevision));
  if (!cached) {
    return { models: AGY_CURATED_MODELS, source: 'curated', stale: false };
  }
  return {
    ...cached.entry,
    stale: now >= cached.expiresAt,
  };
}

export function storeCachedAgyModels(
  executable: string,
  policyRevision: number,
  models: readonly BackendModelOption[],
  now = Date.now(),
): AgyModelCatalogCacheEntry {
  const entry: AgyModelCatalogCacheEntry = {
    models,
    source: 'live',
    fetchedAt: new Date(now).toISOString(),
    stale: false,
  };
  agyModelCache.set(agyCatalogCacheKey(executable, policyRevision), {
    entry,
    expiresAt: now + AGY_CATALOG_TTL_MS,
  });
  return entry;
}

export function clearAgyModelCacheForTests(): void {
  agyModelCache.clear();
}

/** Parse `agy models` stdout lines (`<slug>  <Display Name>`) preserving exact vendor IDs. */
export function parseAgyModelsOutput(stdout: string): BackendModelOption[] {
  const seen = new Set<string>();
  const models: BackendModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip ANSI escape sequences and spinner carriage returns cleanly.
    const stripped = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const crIdx = stripped.lastIndexOf('\r');
    const cleaned = (crIdx >= 0 ? stripped.slice(crIdx + 1) : stripped).trim();
    if (!cleaned) { continue; }
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]{1,119})(?:\t+|\s{2,})(.+)$/.exec(cleaned);
    if (!match) { continue; }
    const id = match[1]!;
    const label = match[2]!.trim();
    if (!id || !label || seen.has(id)) { continue; }
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

function parseAgyUsage(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
  const obj = raw as Record<string, unknown>;
  const parsed = vendorUsage({
    inputTokens: obj.input_tokens,
    outputTokens: obj.output_tokens,
    cachedInputTokens: obj.cache_read_tokens,
  });
  return parsed.inputTokens !== undefined || parsed.outputTokens !== undefined ? parsed : undefined;
}

export class AgyCliRunner extends BaseCliAgentRunner {
  readonly agentId = 'agy-cli';
  readonly capabilities = AGY_BACKEND_CAPABILITIES;
  protected readonly defaultBinaryName = 'agy';

  protected override formatStdinPrompt(prompt: string): string {
    return JSON.stringify({
      event: 'user',
      message: { content: prompt },
    }) + '\n';
  }

  protected buildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    const args = ['--output-format', 'stream-json', '--input-format', 'stream-json'];
    if (options.readOnly) {
      // Defensive guard (assertCliBackendPermitted already blocks read-only since controlledReadOnly=false).
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
    }
    if (options.resumeVendorSessionId) {
      args.push('--resume', options.resumeVendorSessionId);
    }
    if (this.config.model) {
      args.push('--model', this.config.model);
    }
    return args;
  }

  protected parseJsonLine(line: string): ParsedVendorEvent | null {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) { return null; }
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }

    const eventType = parsed.event;
    if (eventType === 'init') {
      const convId = typeof parsed.conversation_id === 'string' && parsed.conversation_id
        ? parsed.conversation_id
        : undefined;
      return {
        turn: 'started',
        ...(convId ? { vendorSessionId: convId } : {}),
      };
    }

    if (eventType === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
      const update = parsed.step_update as Record<string, unknown>;
      if (update.step_type === 'agent_response' && typeof update.text_delta === 'string' && update.text_delta.length > 0) {
        return { textDelta: update.text_delta };
      }
      return { ignore: true };
    }

    if (eventType === 'result' && parsed.result && typeof parsed.result === 'object') {
      const result = parsed.result as Record<string, unknown>;
      const convId = typeof result.conversation_id === 'string' && result.conversation_id
        ? result.conversation_id
        : undefined;
      const usage = parseAgyUsage(result.usage);
      if (result.status === 'ERROR') {
        const message = typeof result.error === 'string' && result.error.trim()
          ? result.error
          : 'Antigravity CLI error';
        return {
          error: message,
          ...(convId ? { vendorSessionId: convId } : {}),
        };
      }
      return {
        turn: 'completed',
        ...(convId ? { vendorSessionId: convId } : {}),
        ...(typeof result.response === 'string' ? { summary: result.response } : {}),
        ...(usage ? { cumulativeUsage: usage } : {}),
      };
    }

    return typeof eventType === 'string' ? { ignore: true } : null;
  }
}
