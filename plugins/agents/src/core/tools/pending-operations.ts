import { batchSnapshots } from '../middleware/builtin/change-tracking-middleware.js';
import { buildCommands } from '../../contracts/build-commands.js';
import { normalize } from 'node:path';
import type { ToolExecCtx, ToolOutput } from '../../sdk/index.js';

const edits = new Set(['fs_write', 'fs_patch', 'fs_replace']);
const moduleLookup = /^node -p (["'])require\.resolve\((["'])[\w@./-]+\2\)\1$/;

/** A later unrelated command or file write cannot repair a failed operation. */
export class PendingOperations {
  readonly name = 'pending-operations';
  readonly order = 9;
  private readonly failures = new Map<string, { tool: string; callId?: string }>();

  private edited = false;

  pendingAfterEdit(): string | undefined {
    const message = this.edited ? this.error() : undefined;
    if (!message) { return; }
    // Reference the original transcript. Do not copy raw command text into a new instruction.
    const calls = new Set<string>();
    for (const { callId } of this.failures.values()) {
      if (callId) { calls.add(callId); }
    }
    for (const { callId, completed } of this.chains.values()) {
      if (callId) {
        calls.add(callId + (completed ? ` (${completed} step${completed === 1 ? '' : 's'} completed)` : ''));
      }
    }
    return calls.size ? message + ' Outstanding calls: ' + [...calls].slice(0, 6).join(', ') + '.' : message;
  }

  private readonly chains = new Map<string, { cwd: string; remaining: string[]; completed: number; callId?: string }>();

  afterToolExec(ctx: ToolExecCtx, result: ToolOutput): void {
    if (edits.has(ctx.toolName) || ctx.toolName === 'shell_exec' || ctx.toolName === 'fs_delete') {
      this.record(ctx.toolName, ctx.input, result.success, result.output, result.metadata, ctx.toolCallId);
    }
  }

  record(tool: string, input: Record<string, unknown>, success: boolean, output = '', metadata?: ToolOutput['metadata'], toolCallId?: string) {
    const callId = toolCallId && /^[a-zA-Z0-9_-]{1,128}$/.test(toolCallId) ? toolCallId : undefined;
    if (success && edits.has(tool)) { this.edited = true; }
    const command = String(input.command ?? '').trim();
    // Only classify an observed lookup miss. This never changes the tool result or authorization.
    if (tool === 'shell_exec' && !success && moduleLookup.test(command) && output.includes('Cannot find module')) { return; }
    if (tool === 'shell_exec') {
      const cwd = normalize(String(input.cwd || '.'));
      const commands = buildCommands(command) ?? [command];
      const key = (part: string) => JSON.stringify([tool, cwd, part]);
      // Preserve proof only from the executor, never from tool input or
      // shell text. Unknown failures still require retrying the whole chain.
      const count = metadata?.completedBuildSteps;
      const completed = success ? commands.length
        : typeof count === 'number' && Number.isInteger(count) && count > 0 && count < commands.length ? count : 0;
      for (const part of commands.slice(0, completed)) {
        this.failures.delete(key(part));
        for (const [id, chain] of this.chains) {
          if (chain.cwd !== cwd || chain.remaining[0] !== part) { continue; }
          chain.remaining.shift();
          chain.completed++;
          if (!chain.remaining.length) { this.chains.delete(id); }
        }
      }
      if (!success) {
        if (commands.length > 1) { this.chains.set(key(command), { cwd, remaining: commands.slice(completed), completed, callId }); }
        else { this.failures.set(key(commands[0]!), { tool, callId }); }
      }
      return;
    }
    // A verified, unchanged output neither creates nor resolves an obligation.
    if (edits.has(tool) && !success && metadata?.retainedOutput === true) { return; }
    const paths = [String(input.path ?? '')];
    if (tool === 'fs_write' && Array.isArray(input.additionalFiles)) {
      for (const file of input.additionalFiles) {
        if (typeof file?.path === 'string') { paths.push(file.path); }
      }
    }
    const completed = new Set(batchSnapshots(tool, metadata)?.map(entry => normalize(entry.filePath)));
    for (const path of paths.map(value => normalize(value))) {
      const key = JSON.stringify([edits.has(tool) ? 'edit' : tool, path]);
      if (success || completed.has(path)) { this.failures.delete(key); }
      else { this.failures.set(key, { tool, callId }); }
    }
  }

  error(): string | undefined {
    const tools = new Set([...this.failures.values()].map(item => item.tool));
    if (this.chains.size) { tools.add('shell_exec'); }
    if (tools.size) {
      return 'Unresolved tool failures: ' + [...tools].join(', ') +
        '. Check the failed operation in the chat.';
    }
  }
}
