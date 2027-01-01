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
  private collabAgents = new Map<string, string>();
  private streamedReasoningItems = new Map<string, string>();

  override requestStop(): void {
    this.cancellation.abort();
    super.requestStop();
  }

  override async execute(task: string) {
    this.collabAgents.clear();
    this.streamedReasoningItems.clear();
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

  protected parseJsonLine(line: string): ParsedVendorEvent | ParsedVendorEvent[] | null {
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
      this.collabAgents.clear();
      this.streamedReasoningItems.clear();
      return { vendorSessionId: parsed.thread_id };
    }
    if (type === 'turn.started') {
      this.collabAgents.clear();
      this.streamedReasoningItems.clear();
      return { turn: 'started' };
    }
    if (type === 'item.started' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item as Record<string, unknown>;
      const id = typeof item.id === 'string' && item.id ? item.id : undefined;
      if (item.type === 'command_execution' && typeof item.command === 'string') {
        return { toolStart: { id, name: 'shell_exec', input: { command: item.command } } };
      }
      if (item.type === 'mcp_tool_call') {
        const server = typeof item.server === 'string' && item.server ? item.server : 'mcp';
        const tool = typeof item.tool === 'string' && item.tool ? item.tool : 'call';
        const args = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
          ? item.arguments as Record<string, unknown>
          : {};
        return {
          toolStart: {
            id,
            name: `mcp.${server}.${tool}`,
            input: args,
            metadata: { mcpServerId: server, mcpOperation: 'direct' },
          },
        };
      }
      if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes as Array<Record<string, unknown>> : [];
        const paths = changes.map((c) => typeof c?.path === 'string' ? c.path : '').filter(Boolean);
        return {
          toolStart: {
            id,
            name: 'fs_patch',
            input: { ...(paths[0] ? { path: paths[0] } : {}), files: paths },
          },
        };
      }
      if (item.type === 'web_search') {
        return {
          toolStart: {
            id,
            name: 'web_search',
            input: { query: typeof item.query === 'string' ? item.query : '' },
          },
        };
      }
      if (item.type === 'collab_tool_call') {
        const tool = typeof item.tool === 'string' ? item.tool : '';
        if (tool === 'spawn_agent') {
          const receiverId = Array.isArray(item.receiver_thread_ids) && typeof item.receiver_thread_ids[0] === 'string'
            ? item.receiver_thread_ids[0]
            : undefined;
          const existingAlias = (id ? this.collabAgents.get(id) : undefined)
            ?? (receiverId ? this.collabAgents.get(receiverId) : undefined);
          const subId = existingAlias ?? id ?? receiverId ?? `codex-sub-${this.collabAgents.size + 1}`;
          if (id) { this.collabAgents.set(id, subId); }
          if (receiverId) { this.collabAgents.set(receiverId, subId); }
          this.collabAgents.set(subId, subId);
          return {
            subtaskStart: {
              id: subId,
              agentName: typeof item.role === 'string' && item.role.trim() ? item.role.trim() : 'Codex agent',
              description: typeof item.prompt === 'string' && item.prompt.trim() ? item.prompt.trim() : 'Subagent task',
              turnId: receiverId,
              external: true,
            },
          };
        }
        if (tool === 'send_input' || tool === 'close_agent') {
          return {
            toolStart: {
              id,
              name: tool === 'send_input' ? 'thread_send' : 'manage_subagents',
              input: { ...(typeof item.prompt === 'string' ? { message: item.prompt } : {}) },
            },
          };
        }
      }
      // Ignore reasoning/agent_message started envelopes so raw JSON never leaks.
      return { ignore: true };
    }
    if (type === 'item.updated' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === 'reasoning') {
        const delta = typeof item.delta === 'string'
          ? item.delta
          : typeof item.text === 'string'
            ? item.text
            : '';
        if (delta) {
          if (typeof item.id === 'string' && item.id) {
            this.streamedReasoningItems.set(item.id, (this.streamedReasoningItems.get(item.id) ?? '') + delta);
          }
          return { thinkingDelta: delta };
        }
      }
      return { ignore: true };
    }
    if (type === 'item.completed' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item as Record<string, unknown>;
      const id = typeof item.id === 'string' && item.id ? item.id : undefined;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        const isCommentary = item.phase != null && item.phase !== 'final_answer';
        const textDelta = isCommentary && !item.text.endsWith('\n') ? `${item.text}\n` : item.text;
        return isCommentary ? { textDelta } : { textDelta, summary: item.text };
      }
      if (item.type === 'reasoning') {
        const text = typeof item.text === 'string' && item.text.trim()
          ? item.text
          : Array.isArray(item.summary)
            ? item.summary.filter((s): s is string => typeof s === 'string').join('\n')
            : '';
        if (!text) { return { ignore: true }; }
        if (id && this.streamedReasoningItems.has(id)) {
          const streamed = this.streamedReasoningItems.get(id)!;
          this.streamedReasoningItems.delete(id);
          if (text === streamed || streamed.includes(text)) {
            return { ignore: true };
          }
          if (text.startsWith(streamed)) {
            return { thinkingDelta: text.slice(streamed.length) };
          }
        }
        return { thinkingDelta: text };
      }
      if (item.type === 'command_execution') {
        const exitCode = typeof item.exit_code === 'number' && Number.isFinite(item.exit_code)
          ? item.exit_code
          : undefined;
        return {
          toolEnd: {
            id,
            name: 'shell_exec',
            output: typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
            success: item.exit_code === 0,
            ...(exitCode !== undefined ? { metadata: { exitCode } } : {}),
          },
        };
      }
      if (item.type === 'mcp_tool_call') {
        const server = typeof item.server === 'string' && item.server ? item.server : 'mcp';
        const tool = typeof item.tool === 'string' && item.tool ? item.tool : 'call';
        const errObj = item.error && typeof item.error === 'object' ? item.error as Record<string, unknown> : undefined;
        const errMsg = typeof errObj?.message === 'string' ? errObj.message : '';
        const output = errMsg
          || (typeof item.result === 'string'
            ? item.result
            : item.result !== undefined
              ? JSON.stringify(item.result, null, 2)
              : '');
        return {
          toolEnd: {
            id,
            name: `mcp.${server}.${tool}`,
            output,
            success: !errMsg && item.status !== 'failed',
            metadata: { mcpServerId: server, mcpOperation: 'direct' },
          },
        };
      }
      if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes as Array<Record<string, unknown>> : [];
        const paths = changes.map((c) => typeof c?.path === 'string' ? c.path : '').filter(Boolean);
        const output = changes
          .map((c) => `${typeof c?.kind === 'string' ? c.kind : 'edit'} ${typeof c?.path === 'string' ? c.path : ''}`.trim())
          .filter(Boolean)
          .join('\n');
        return {
          toolEnd: {
            id,
            name: 'fs_patch',
            output,
            success: item.status !== 'failed',
            metadata: {
              ...(paths[0] ? { filePath: paths[0] } : {}),
              ...(paths.length > 0 ? { resultCount: paths.length } : {}),
            },
          },
        };
      }
      if (item.type === 'web_search') {
        return {
          toolEnd: {
            id,
            name: 'web_search',
            output: typeof item.query === 'string' ? item.query : '',
            success: true,
          },
        };
      }
      if (item.type === 'todo_list' && Array.isArray(item.items)) {
        const steps = (item.items as Array<Record<string, unknown>>)
          .filter((entry) => entry && typeof entry.text === 'string')
          .map((entry) => ({ step: String(entry.text), status: entry.completed ? 'completed' : 'pending' }));
        return [
          { toolStart: { id, name: 'update_plan', input: { steps } } },
          { toolEnd: { id, name: 'update_plan', output: '', success: true } },
        ];
      }
      if (item.type === 'collab_tool_call') {
        const tool = typeof item.tool === 'string' ? item.tool : '';
        if (tool === 'spawn_agent') {
          const receiverId = Array.isArray(item.receiver_thread_ids) && typeof item.receiver_thread_ids[0] === 'string'
            ? item.receiver_thread_ids[0]
            : undefined;
          const existingAlias = (id ? this.collabAgents.get(id) : undefined)
            ?? (receiverId ? this.collabAgents.get(receiverId) : undefined);
          const subId = existingAlias ?? id ?? receiverId ?? 'codex-sub';
          const events: ParsedVendorEvent[] = [];
          if (!existingAlias || (receiverId && !this.collabAgents.has(receiverId))) {
            if (id) { this.collabAgents.set(id, subId); }
            if (receiverId) { this.collabAgents.set(receiverId, subId); }
            this.collabAgents.set(subId, subId);
            events.push({
              subtaskStart: {
                id: subId,
                agentName: typeof item.role === 'string' && item.role.trim() ? item.role.trim() : 'Codex agent',
                description: typeof item.prompt === 'string' && item.prompt.trim() ? item.prompt.trim() : 'Subagent task',
                turnId: receiverId,
                external: true,
              },
            });
          }
          if (item.status === 'failed') {
            this.collabAgents.delete(subId);
            if (id) { this.collabAgents.delete(id); }
            if (receiverId) { this.collabAgents.delete(receiverId); }
            events.push({ subtaskEnd: { id: subId, success: false } });
          }
          return events.length === 1 ? events[0]! : events.length > 1 ? events : { ignore: true };
        }
        if (tool === 'wait' && item.agents_states && typeof item.agents_states === 'object') {
          const events: ParsedVendorEvent[] = [];
          for (const [agentId, rawState] of Object.entries(item.agents_states as Record<string, unknown>)) {
            const stateStr = typeof rawState === 'string'
              ? rawState
              : rawState && typeof rawState === 'object' && typeof (rawState as Record<string, unknown>).status === 'string'
                ? String((rawState as Record<string, unknown>).status)
                : '';
            if (stateStr === 'completed' || stateStr === 'errored' || stateStr === 'failed') {
              const canonicalId = this.collabAgents.get(agentId) ?? agentId;
              this.collabAgents.delete(agentId);
              this.collabAgents.delete(canonicalId);
              events.push({ subtaskEnd: { id: canonicalId, success: stateStr === 'completed' } });
            }
          }
          return events.length === 1 ? events[0]! : events.length > 1 ? events : { ignore: true };
        }
        if (tool === 'send_input' || tool === 'close_agent') {
          return {
            toolEnd: {
              id,
              name: tool === 'send_input' ? 'thread_send' : 'manage_subagents',
              output: '',
              success: item.status !== 'failed',
            },
          };
        }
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
