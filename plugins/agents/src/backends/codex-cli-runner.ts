/**
 * Codex CLI local backend runner (`S-413.4`).
 *
 * Uses `codex exec --json` with:
 *  - `--sandbox read-only` for `plan` and `read-only` access profiles
 *  - `--sandbox workspace-write` for explicit `full` policy execute runs
 *  - prompt delivered strictly via stdin (`-`)
 */

import { vendorUsage } from './usage.js';
import { PluginError } from '@kb-labs/sdk';
import { runIsolatedTurn } from './codex-interactive.js';
import { assertCliBackendPermitted, BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
import type { AgentBackendCapabilities } from './types.js';

export const CODEX_BACKEND_CAPABILITIES: AgentBackendCapabilities = Object.freeze({
  schemaVersion: 1,
  id: 'codex',
  label: 'Codex CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  streaming: true,
  controlledReadOnly: true,
  supportsInteractiveApproval: true,
  supportsMidRunCorrection: false,
  supportsMcpInjection: false,
  supportsResume: true,
  supportsTierRouting: false,
  supportsAutoEscalation: false,
  supportsResponseMode: false,
  supportsCompaction: false,
  supportsModelSelection: true,
  supportsEffortSelection: true,
  usageSemantics: undefined,
  supportsExecuteWithPolicy: Object.freeze(['ask', 'auto', 'full'] as const),
});

export class CodexCliRunner extends BaseCliAgentRunner {
  readonly agentId = 'codex-cli';
  readonly capabilities = CODEX_BACKEND_CAPABILITIES;
  protected readonly defaultBinaryName = 'codex';

  private readonly cancellation = new AbortController();

  override requestStop(): void {
    this.cancellation.abort();
    super.requestStop();
  }

  override async execute(task: string) {
    const { interactive, mode, toolPolicyMode, accessProfileId } = this.config;
    if (mode === 'execute' && accessProfileId !== 'read-only' && (toolPolicyMode === 'ask' || toolPolicyMode === 'auto')) {
      assertCliBackendPermitted(this.capabilities, this.config);
      if (!interactive) {
        throw new PluginError(`Codex ${toolPolicyMode === 'auto' ? 'Auto' : 'Ask'} requires Studio confirmations.`, 'KB_AUTH_FORBIDDEN',
          { permission: 'backend:codex:execute' }, 'Connect the Studio operator approval service or use read-only mode.');
      }
      return runIsolatedTurn(this.resolveExecutable(), this.config, interactive, task, this.cancellation.signal,
        child => { this.child = child; }, () => this.requestStop(), () => this.terminateChild());
    }
    return super.execute(task);
  }

  protected buildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    const sandbox = options.readOnly ? 'read-only' : 'workspace-write';
    if (options.resumeVendorSessionId) {
      // `--sandbox` is accepted on `codex exec` BEFORE the `resume` subcommand
      // (and rejected after `resume`); verified to enforce downgrade to read-only.
      return [
        'exec',
        '--sandbox',
        sandbox,
        'resume',
        options.resumeVendorSessionId,
        '--json',
        ...(this.config.model ? ['--model', this.config.model] : []),
        ...(this.config.effort ? ['--effort', this.config.effort] : []),
        '-',
      ];
    }
    return [
      'exec',
      '--json',
      '--sandbox',
      sandbox,
      ...(this.config.model ? ['--model', this.config.model] : []),
      ...(this.config.effort ? ['--effort', this.config.effort] : []),
      '-',
    ];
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

    const type = parsed.type;
    if (type === 'thread.started' && typeof parsed.thread_id === 'string') {
      return { vendorSessionId: parsed.thread_id };
    }
    if (type === 'turn.started') {
      return { turn: 'started' };
    }
    if (type === 'item.started' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === 'command_execution' && typeof item.command === 'string') {
        return { toolStart: { name: 'shell_exec', input: { command: item.command } } };
      }
      // Ignore reasoning, tool_call, agent_message started envelopes so raw JSON never leaks.
      return { ignore: true };
    }
    if (type === 'item.updated') {
      return { ignore: true };
    }
    if (type === 'item.completed' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        const isCommentary = item.phase != null && item.phase !== 'final_answer';
        const textDelta = isCommentary && !item.text.endsWith('\n') ? `${item.text}\n` : item.text;
        return isCommentary ? { textDelta } : { textDelta, summary: item.text };
      }
      if (item.type === 'command_execution') {
        return {
          toolEnd: {
            name: 'shell_exec',
            output: typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
            success: item.exit_code === 0,
          },
        };
      }
      if (item.type === 'error') {
        // Non-fatal warnings (e.g. deprecated config flags) must not fail the run or leak raw JSON.
        if (item.severity === 'warning') {
          return { ignore: true };
        }
        return { error: typeof item.message === 'string' ? item.message : 'Codex CLI error' };
      }
      return { ignore: true };
    }
    if (type === 'turn.completed') {
      if (!parsed.usage || typeof parsed.usage !== 'object') { return { turn: 'completed' }; }
      const usage = parsed.usage as Record<string, unknown>;
      return {
        turn: 'completed',
        cumulativeUsage: vendorUsage({
          inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
          cachedInputTokens: usage.cached_input_tokens,
        }),
      };
    }
    if (type === 'turn.failed') {
      const errObj = parsed.error && typeof parsed.error === 'object'
        ? parsed.error as Record<string, unknown>
        : undefined;
      return {
        error: typeof errObj?.message === 'string'
          ? errObj.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : 'Codex CLI turn failed',
      };
    }
    if (type === 'error') {
      return { error: typeof parsed.message === 'string' ? parsed.message : 'Codex CLI error' };
    }
    // Never leak unknown structured Codex JSON envelopes as raw llm:stream text.
    return typeof type === 'string' ? { ignore: true } : null;
  }
}
