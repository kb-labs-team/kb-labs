/**
 * ContextFilterMiddleware — sliding window + output truncation + optional compaction.
 *
 * Hook points:
 * - afterToolExec: (intentionally empty — rounds extracted from ctx.messages in beforeLLMCall)
 * - beforeLLMCall: return LLMCallPatch with filtered message window
 *
 * Design:
 *   - order = 15 (after budget=10, so budget's convergence nudge is already appended)
 *   - failPolicy = 'fail-open' (never breaks execution)
 *   - The middleware slices the last N iterations on each LLM call.
 *   - System messages and the initial user task are ALWAYS preserved.
 *   - Tool outputs longer than maxOutputLength are truncated.
 *   - When enableCompaction is true, dropped rounds are summarized by a small-tier LLM
 *     instead of being silently removed.
 */

import type { LLMCtx, LLMCallPatch, ToolExecCtx, ToolOutput } from '../../../sdk/index.js';
import { useLLM, type ILLM, type LLMMessage } from '@kb-labs/sdk';

import { estimateRequestContext } from '../../planning/context-snapshot.js';

export interface ContextFilterMwConfig {
  /** Max characters for tool output before truncation (default: 8000) */
  maxOutputLength?: number;
  /** Number of most-recent assistant+tool-result "rounds" to keep (default: 10) */
  slidingWindowSize?: number;
  /** When true, dropped rounds are summarized by LLM instead of silently removed (default: false) */
  enableCompaction?: boolean;
  /** Avoid changing a reusable prompt prefix until the request reaches this estimate. */
  compactionThreshold?: number;
}

export class ContextFilterMiddleware {
  readonly name = 'context-filter';
  readonly order = 15;
  readonly config: { failPolicy: 'fail-open'; timeoutMs: number };

  private readonly maxOutputLength: number;
  private readonly slidingWindowSize: number;
  private readonly enableCompaction: boolean;
  private readonly compactionThreshold: number;

  // The run appends immutable messages. Reuse only an identical dropped prefix.
  private compactionCache?: { boundary: number; messages: LLMMessage[]; summary: Promise<string> };
  private llm: ILLM | null = null;

  constructor(config: ContextFilterMwConfig = {}) {
    this.maxOutputLength = config.maxOutputLength ?? 8000;
    this.slidingWindowSize = config.slidingWindowSize ?? 10;
    this.enableCompaction = config.enableCompaction ?? false;
    this.compactionThreshold = config.compactionThreshold ?? 0;

    // LLM calls for compaction need more time than simple array slicing.
    this.config = {
      failPolicy: 'fail-open',
      timeoutMs: this.enableCompaction ? 15_000 : 1000,
    };
  }

  // ── afterToolExec: intentionally empty ──────────────────────────────────────

  afterToolExec(ctx: ToolExecCtx, result: ToolOutput): void {
    void ctx;
    void result;
  }

  // ── beforeLLMCall: apply sliding window + truncation + optional compaction ──

  async beforeLLMCall(ctx: LLMCtx): Promise<LLMCallPatch | undefined> {
    const msgs = ctx.messages;

    // Find the boundary between "prefix" (system+task) and "conversation rounds"
    const prefixEnd = findPrefixEnd(msgs);

    if (prefixEnd >= msgs.length) {
      return undefined;
    }

    const prefix = msgs.slice(0, prefixEnd);
    const rounds = splitIntoRounds(msgs.slice(prefixEnd));

    // If we're within window — just truncate outputs, no messages removed
    if (rounds.length <= this.slidingWindowSize ||
      (this.compactionThreshold > 0 && estimateRequestContext(ctx).totalTokens < this.compactionThreshold)) {
      const truncated = rounds.flatMap((r) => r.map((m) => this.truncate(m)));
      if (!hasAnyTruncation(truncated, msgs.slice(prefixEnd))) {
        return undefined;
      }
      return { messages: [...prefix, ...truncated] };
    }

    // Rounds exceed window — need to drop older ones
    // Compact half a window at a time, keeping at least half the recent rounds.
    const batch = this.enableCompaction ? Math.max(1, Math.floor(this.slidingWindowSize / 2)) : 1;
    const droppedCount = Math.ceil((rounds.length - this.slidingWindowSize) / batch) * batch;
    const kept = rounds.slice(droppedCount);
    // Microcompact: clear old tool outputs in kept rounds, preserve recent ones full
    const microcompacted = this.microcompact(kept);
    const truncated = microcompacted.flatMap((r) => r.map((m) => this.truncate(m)));
    const droppedRounds = rounds.slice(0, droppedCount);

    ctx.run.eventBus.emit('middleware:event', {
      name: 'context-filter',
      event: 'trimmed',
      data: { droppedRounds: droppedCount, keptRounds: kept.length },
    });

    // Build summary of dropped rounds (compaction or simple note)
    const summaryContent = await this.buildDropSummary(droppedRounds, droppedCount);
    const summaryMsg: LLMMessage = { role: 'system', content: summaryContent };

    return { messages: [...prefix, summaryMsg, ...truncated] };
  }

  // ── compaction ─────────────────────────────────────────────────────────────

  /**
   * Build a summary for dropped rounds.
   * With compaction enabled: LLM summarization (cached).
   * Without compaction: simple "[N earlier iterations removed]" note.
   */
  private async buildDropSummary(
    droppedRounds: LLMMessage[][],
    droppedCount: number,
  ): Promise<string> {
    if (!this.enableCompaction) {
      return `[Context filter: ${droppedCount} earlier iteration(s) removed to stay within context window]`;
    }

    const messages = droppedRounds.flat();
    const cache = this.compactionCache;
    const previous = cache && cache.boundary <= droppedCount &&
      cache.messages.every((message, index) => messages[index] === message) ? cache : undefined;
    if (previous?.boundary === droppedCount) { return previous.summary; }

    // Share an in-flight call if the middleware deadline expires before the provider responds.
    const summary = (async () => {
      const prior = await previous?.summary;
      try {
        return await this.summarizeRounds(droppedRounds.slice(previous?.boundary ?? 0), droppedCount, prior);
      } catch {
        return [prior, `[Context filter: ${droppedCount} earlier iteration(s) removed to stay within context window]`]
          .filter(Boolean).join('\n');
      }
    })();
    this.compactionCache = { boundary: droppedCount, messages, summary };
    return summary;
  }

  /**
   * Call small-tier LLM to summarize dropped rounds into a compact block.
   */
  private async summarizeRounds(rounds: LLMMessage[][], droppedCount: number, prior?: string): Promise<string> {
    if (!this.llm) {
      this.llm = useLLM({ tier: 'small' }) ?? null;
    }
    if (!this.llm?.complete) {
      throw new Error('No LLM available for compaction');
    }

    // Flatten rounds into a readable transcript, truncating each message
    const transcript = rounds
      .map((round, i) => {
        const lines = round.map((m) => {
          const content = typeof m.content === 'string'
            ? m.content.slice(0, 2000)
            : JSON.stringify(m.content ?? '').slice(0, 2000);
          return `[${m.role}] ${content}`;
        });
        return `--- Round ${i + 1} ---\n${lines.join('\n')}`;
      })
      .join('\n\n');

    // Cap total input to avoid blowing context on the summarization call itself
    const cappedTranscript = transcript.slice(0, 12_000);

    const prompt = [
      'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
      '',
      'Summarize the following agent conversation rounds into a structured recap.',
      'You MUST preserve the following information (do not omit any section):',
      '',
      '1. **Primary request and intent** — What was the user\'s original task? What is the goal?',
      '2. **Key technical concepts** — Important types, functions, patterns mentioned.',
      '3. **Files and code sections** — Every file read or modified, with brief description of what was found/changed. Include file paths.',
      '4. **Errors and fixes** — Any errors encountered and how they were resolved (or not).',
      '5. **Decisions made** — Approach chosen, alternatives considered and rejected.',
      '6. **Current work** — What was the agent working on in the most recent rounds?',
      '7. **Pending tasks** — What remains to be done?',
      '',
      'Output a compact summary (max 600 words). Use bullet points within each section.',
      'Do NOT include raw tool outputs or full file contents — only summarize key information.',
      'PRESERVE ALL FILE PATHS mentioned — these are critical for the agent to continue working.',
      '',
      ...(prior ? ['Update this earlier recap with the new rounds below.', prior.slice(0, 4000)] : []),
      cappedTranscript,
    ].join('\n');

    const response = await this.llm.complete(prompt, {
      maxTokens: 800,
      temperature: 0.1,
    });

    const text = typeof response === 'string' ? response : response?.content ?? '';

    return `[Compacted summary of ${droppedCount} earlier iteration(s)]\n\n${text.trim()}`;
  }

  // ── microcompact: clear old tool outputs, keep reasoning ───────────────────

  /**
   * Microcompact: for rounds being kept (not dropped), clear tool result content
   * from old rounds while keeping assistant text. This reduces context size
   * without losing the agent's reasoning chain.
   *
   * Only applied to rounds older than `keepFullRounds` from the end.
   * The most recent rounds keep full tool outputs for immediate context.
   */
  private microcompact(rounds: LLMMessage[][], keepFullRounds = 3): LLMMessage[][] {
    if (rounds.length <= keepFullRounds) { return rounds; }

    const compactedCount = rounds.length - keepFullRounds;
    return rounds.map((round, i) => {
      if (i >= compactedCount) { return round; } // keep recent rounds full

      return round.map((msg) => {
        if (msg.role !== 'tool') { return msg; }
        // Replace tool output with compact marker
        const content = typeof msg.content === 'string' ? msg.content : '';
        const firstLine = content.split('\n')[0]?.slice(0, 120) ?? '';
        return {
          ...msg,
          content: `[Tool output cleared — first line: ${firstLine}...]`,
        };
      });
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────────

  private truncate(msg: LLMMessage): LLMMessage {
    if (msg.role !== 'tool') { return msg; }

    const content = typeof msg.content === 'string' ? msg.content : '';
    if (content.length <= this.maxOutputLength) { return msg; }

    const truncated = content.slice(0, this.maxOutputLength);
    const remaining = content.length - this.maxOutputLength;
    return {
      ...msg,
      content: `${truncated}\n\n[TRUNCATED: ${remaining} more characters not shown — tool output was cut at ${this.maxOutputLength} chars. If the relevant content may be in the truncated part, use a more specific query or request a smaller range.]`,
    };
  }
}

// ── module-level helpers ─────────────────────────────────────────────────────

/**
 * Returns the index of the first message that belongs to a conversation round
 * (i.e., the first 'assistant' message). Everything before that is the prefix.
 */
function findPrefixEnd(msgs: readonly LLMMessage[]): number {
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.role === 'assistant') { return i; }
  }
  return msgs.length;
}

/**
 * Split messages into "rounds". Each round starts with an assistant message
 * (possibly with tool calls) followed by zero or more tool result messages.
 */
function splitIntoRounds(msgs: readonly LLMMessage[]): LLMMessage[][] {
  const rounds: LLMMessage[][] = [];
  let current: LLMMessage[] = [];

  for (const msg of msgs) {
    if (msg.role === 'assistant') {
      if (current.length > 0) {
        rounds.push(current);
      }
      current = [msg];
    } else {
      current.push(msg);
    }
  }

  if (current.length > 0) {
    rounds.push(current);
  }

  return rounds;
}

/**
 * Quick check: did truncation actually change any message content?
 */
function hasAnyTruncation(after: LLMMessage[], before: readonly LLMMessage[]): boolean {
  if (after.length !== before.length) { return true; }
  for (let i = 0; i < after.length; i++) {
    if (after[i]?.content !== before[i]?.content) { return true; }
  }
  return false;
}
