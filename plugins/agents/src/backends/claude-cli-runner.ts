/**
 * Claude Code CLI local backend runner (Wave 4 / ADR-0073).
 *
 * Uses `claude -p --output-format stream-json --verbose` with:
 *  - prompt delivered strictly via stdin
 *  - local-mode-only enforcement inherited from `BaseCliAgentRunner`
 *  - cross-chunk secret redaction & positive env allowlist
 */

import { BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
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
  supportsExecuteWithPolicy: Object.freeze(['full'] as const),
});

export class ClaudeCodeCliRunner extends BaseCliAgentRunner {
  readonly agentId = 'claude-cli';
  readonly capabilities = CLAUDE_BACKEND_CAPABILITIES;
  protected readonly defaultBinaryName = 'claude';

  protected buildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (options.readOnly) {
      args.push('--permission-mode', 'plan');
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

    if (parsed.type === 'system' && typeof parsed.session_id === 'string') {
      return { vendorSessionId: parsed.session_id };
    }
    if (parsed.type === 'assistant' && parsed.message && typeof parsed.message === 'object') {
      const msg = parsed.message as { content?: unknown };
      if (Array.isArray(msg.content)) {
        let text = '';
        for (const block of msg.content) {
          if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
            text += (block as { text: string }).text;
          }
        }
        if (text) { return { textDelta: text }; }
      }
      return { ignore: true };
    }
    if (parsed.type === 'result') {
      if (parsed.is_error === true) {
        return { error: typeof parsed.result === 'string' ? parsed.result : 'Claude Code CLI error' };
      }
      return {
        turn: 'completed',
        ...(typeof parsed.result === 'string' ? { summary: parsed.result } : {}),
      };
    }
    return typeof parsed.type === 'string' ? { ignore: true } : null;
  }
}
