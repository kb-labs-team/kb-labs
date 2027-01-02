/**
 * Claude Code CLI local backend runner (Wave 4 / ADR-0075).
 *
 * Uses `claude -p --output-format stream-json --verbose` with:
 *  - prompt delivered strictly via stdin
 *  - local-mode-only enforcement inherited from `BaseCliAgentRunner`
 *  - cross-chunk secret redaction & positive env allowlist
 */

import type { ToolEventMetadata } from '../contracts/index.js';
import { BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
import { vendorUsage } from './usage.js';
import type { AgentBackendCapabilities } from './types.js';

export const CLAUDE_BACKEND_CAPABILITIES: AgentBackendCapabilities = Object.freeze({
  schemaVersion: 1,
  id: 'claude',
  label: 'Claude Code CLI',
  kind: 'cli',
  implemented: true,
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
  supportsModelSelection: true,
  supportsEffortSelection: false,
  usageSemantics: 'turn',
  supportsExecuteWithPolicy: Object.freeze(['full'] as const),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractClaudeToolResultText(content: unknown): string {
  if (typeof content === 'string') { return content; }
  if (Array.isArray(content)) {
    return content
      .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
      .map((b) => String(b.text))
      .join('\n');
  }
  if (content === null || content === undefined) { return ''; }
  try { return JSON.stringify(content, null, 2); } catch { return String(content); }
}

export function normalizeClaudeMcpName(rawName: string): { name: string; metadata?: ToolEventMetadata } {
  if (!rawName.startsWith('mcp__')) {
    return { name: rawName };
  }
  const rest = rawName.slice(5);
  const sep = rest.indexOf('__');
  if (sep <= 0) {
    return { name: rawName };
  }
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(server) || !/^[a-zA-Z0-9_-]+$/.test(tool)) {
    return { name: rawName };
  }
  return {
    name: `mcp.${server}.${tool}`,
    metadata: { mcpServerId: server, mcpOperation: 'direct' },
  };
}

export class ClaudeCodeCliRunner extends BaseCliAgentRunner {
  readonly agentId = 'claude-cli';
  readonly capabilities = CLAUDE_BACKEND_CAPABILITIES;
  protected readonly defaultBinaryName = 'claude';

  private activeTools = new Map<string, { name: string; isSubagent: boolean; metadata?: ToolEventMetadata; startedAt: number }>();
  private subagentAliases = new Map<string, string>();

  override async execute(task: string) {
    this.activeTools.clear();
    this.subagentAliases.clear();
    return super.execute(task);
  }

  protected buildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (options.readOnly) {
      args.push('--permission-mode', 'plan');
    } else {
      args.push('--permission-mode', 'bypassPermissions');
    }
    if (options.resumeVendorSessionId) {
      args.push('--resume', options.resumeVendorSessionId);
    }
    if (this.config.model) {
      args.push('--model', this.config.model);
    }
    return args;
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

    if (parsed.type === 'system') {
      if (parsed.subtype === 'task_started' && typeof parsed.task_id === 'string') {
        const toolUseId = typeof parsed.tool_use_id === 'string' && parsed.tool_use_id ? parsed.tool_use_id : undefined;
        const canonicalId = (toolUseId && this.subagentAliases.get(toolUseId))
          ?? this.subagentAliases.get(parsed.task_id)
          ?? toolUseId
          ?? parsed.task_id;
        this.subagentAliases.set(parsed.task_id, canonicalId);
        if (toolUseId) { this.subagentAliases.set(toolUseId, canonicalId); }
        const desc = typeof parsed.description === 'string' && parsed.description.trim()
          ? parsed.description.trim()
          : 'Subagent task';
        return {
          subtaskStart: {
            id: canonicalId,
            agentName: desc.slice(0, 60),
            description: desc,
            external: true,
          },
        };
      }
      if (parsed.subtype === 'task_notification' && typeof parsed.task_id === 'string') {
        const toolUseId = typeof parsed.tool_use_id === 'string' && parsed.tool_use_id ? parsed.tool_use_id : undefined;
        const canonicalId = this.subagentAliases.get(parsed.task_id)
          ?? (toolUseId ? this.subagentAliases.get(toolUseId) : undefined)
          ?? toolUseId
          ?? parsed.task_id;
        return {
          subtaskEnd: {
            id: canonicalId,
            success: parsed.status !== 'failed' && parsed.status !== 'error',
            ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: parsed.summary.trim() } : {}),
          },
        };
      }
      if ((!parsed.subtype || parsed.subtype === 'init') && typeof parsed.session_id === 'string') {
        this.activeTools.clear();
        this.subagentAliases.clear();
        return { vendorSessionId: parsed.session_id };
      }
      return { ignore: true };
    }

    if (parsed.type === 'assistant' && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
      const events: ParsedVendorEvent[] = [];
      let textBuf = '';
      const flushText = () => {
        if (textBuf) {
          events.push({ textDelta: textBuf });
          textBuf = '';
        }
      };
      for (const block of parsed.message.content) {
        if (!isRecord(block)) { continue; }
        if (block.type === 'text' && typeof block.text === 'string') {
          textBuf += block.text;
          continue;
        }
        flushText();
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
          events.push({ thinkingDelta: block.thinking });
          continue;
        }
        if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
          const id = typeof block.id === 'string' && block.id
            ? block.id
            : `claude-tool-${this.activeTools.size + 1}`;
          const input = isRecord(block.input) ? block.input : {};
          if (block.name === 'Agent' || block.name === 'Task') {
            this.activeTools.set(id, { name: block.name, isSubagent: true, startedAt: Date.now() });
            this.subagentAliases.set(id, id);
            const agentType = typeof input.subagent_type === 'string' && input.subagent_type ? input.subagent_type : undefined;
            const agentName = agentType ?? (typeof input.description === 'string' && input.description.trim() ? input.description.trim() : 'Agent');
            const description = typeof input.description === 'string' && input.description.trim()
              ? input.description.trim()
              : typeof input.prompt === 'string' && input.prompt.trim()
                ? input.prompt.trim()
                : 'Subagent task';
            events.push({
              subtaskStart: { id, agentName, agentType, description, external: true },
            });
          } else {
            const normalized = normalizeClaudeMcpName(block.name);
            this.activeTools.set(id, {
              name: normalized.name,
              isSubagent: false,
              metadata: normalized.metadata,
              startedAt: Date.now(),
            });
            events.push({
              toolStart: {
                id,
                name: normalized.name,
                input,
                ...(normalized.metadata ? { metadata: normalized.metadata } : {}),
              },
            });
          }
        }
      }
      flushText();
      if (events.length === 1) { return events[0]!; }
      if (events.length > 1) { return events; }
      return { ignore: true };
    }

    if (parsed.type === 'user' && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
      const events: ParsedVendorEvent[] = [];
      for (const block of parsed.message.content) {
        if (!isRecord(block) || block.type !== 'tool_result') { continue; }
        const id = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined;
        const tracked = id ? this.activeTools.get(id) : undefined;
        if (id) { this.activeTools.delete(id); }
        const output = extractClaudeToolResultText(block.content);
        const success = block.is_error !== true;
        if (tracked?.isSubagent && id) {
          const canonicalId = this.subagentAliases.get(id) ?? id;
          events.push({ subtaskEnd: { id: canonicalId, success, ...(output ? { summary: output } : {}) } });
        } else {
          events.push({
            toolEnd: {
              id,
              name: tracked?.name ?? 'tool',
              output,
              success,
              durationMs: tracked ? Math.max(0, Date.now() - tracked.startedAt) : 0,
              ...(tracked?.metadata ? { metadata: tracked.metadata } : {}),
            },
          });
        }
      }
      if (events.length === 1) { return events[0]!; }
      if (events.length > 1) { return events; }
      return { ignore: true };
    }

    if (parsed.type === 'result') {
      if (parsed.is_error === true) {
        return { error: typeof parsed.result === 'string' ? parsed.result : 'Claude Code CLI error' };
      }
      const usageObj = isRecord(parsed.usage) ? parsed.usage : undefined;
      const usage = usageObj
        ? vendorUsage({
            inputTokens: usageObj.input_tokens,
            outputTokens: usageObj.output_tokens,
            cachedInputTokens: usageObj.cache_read_input_tokens,
          })
        : undefined;
      const hasUsage = usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined);
      return {
        turn: 'completed',
        ...(typeof parsed.result === 'string' ? { summary: parsed.result } : {}),
        ...(hasUsage ? { cumulativeUsage: usage } : {}),
      };
    }
    return typeof parsed.type === 'string' ? { ignore: true } : null;
  }
}
