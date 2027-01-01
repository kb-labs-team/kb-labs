/**
 * ProgressMiddleware — stuck detection and loop detection.
 *
 * Hook points:
 * - beforeIteration: detect stuck state (too many iterations without progress)
 * - afterToolExec: reset counter on successful tool, detect repeated call loops
 *
 * All state lives here. Callbacks are optional observers (for logging/telemetry).
 * fail-open: progress tracking errors never break execution.
 */

import type { VerificationGuidance } from './factsheet-middleware.js';
import { sourceDeclaration } from '../../../shared/source-declaration.js';
import { appendReminder } from './checkpoint-reminders.js';
import { redactToolSecrets } from '../../../contracts/tool-secrets.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { RunContext, LLMCtx, LLMCallPatch, ToolExecCtx, ToolOutput, ControlAction } from '../../../sdk/index.js';

export interface ProgressCallbacks {
  onProgress?: (iteration: number) => void;
  onStuck?: (iteration: number, iterationsSinceProgress: number) => void;
  onLoop?: (iteration: number, repeatedCalls: string[]) => void;
}

export class ProgressMiddleware {
  readonly name = 'progress';
  readonly order = 50;
  readonly config = { failPolicy: 'fail-open' as const, timeoutMs: 2000 };

  private readonly stuckThreshold: number;
  private readonly callbacks: ProgressCallbacks;
  private _iterationsSinceProgress = 0;
  private _recentToolCalls: string[] = [];
  private _lastIterNudgeSent = false;
  /** Tracks which stuck nudge level was last sent (0 = none) */
  private _stuckNudgeLevel = 0;
  /** Tool calls since last plan_write (plan mode checkpoint tracking) */
  private _toolCallsSincePlanWrite = 0;
  /** Whether plan checkpoint nudge was injected for current LLM call */
  private _planCheckpointPending = false;
  private readonly _readEvidence = new Map<string, { hash?: string; ranges: Array<[number, number]>; symbols: Map<number, string> }>();
  private readonly _searchEvidence = new Map<string, string>();
  private _inspections = 0;
  private recentReadRepeats: (string | undefined)[] = [];
  private readsSinceEdit = 0;
  private planOffered = false;
  private guidance: VerificationGuidance | undefined;
  private _repeatedEvidence: string | undefined;

  constructor(stuckThreshold = 4, callbacks: ProgressCallbacks = {}) {
    this.stuckThreshold = stuckThreshold;
    this.callbacks = callbacks;
  }

  get iterationsSinceProgress(): number {
    return this._iterationsSinceProgress;
  }

  get isStuck(): boolean {
    return this._iterationsSinceProgress >= this.stuckThreshold;
  }

  beforeIteration(ctx: RunContext): ControlAction {
    this._iterationsSinceProgress++;

    if (this.isStuck) {
      ctx.meta.set('progress', 'isStuck', true);
      ctx.meta.set('progress', 'iterationsSinceProgress', this._iterationsSinceProgress);
      this.callbacks.onStuck?.(ctx.iteration, this._iterationsSinceProgress);
      ctx.eventBus.emit('middleware:event', {
        name: 'progress',
        event: 'stuck',
        data: { iteration: ctx.iteration, iterationsSinceProgress: this._iterationsSinceProgress },
      });
    }

    return 'continue';
  }

  beforeLLMCall(ctx: LLMCtx): LLMCallPatch | undefined {
    if (this._lastIterNudgeSent) {return undefined;}

    const { iteration, maxIterations } = ctx.run;
    // Fire on the last iteration (agent has no more turns after this)
    if (iteration >= maxIterations) {
      this._lastIterNudgeSent = true;
      ctx.run.eventBus.emit('middleware:event', {
        name: 'progress',
        event: 'last_iteration_nudge',
        data: { iteration, maxIterations },
      });
      return {
        messages: [
          ...ctx.messages,
          {
            role: 'system' as const,
            content:
              `⚠️ FINAL ITERATION (${iteration}/${maxIterations}): You MUST call the \`report\` tool now with your complete final answer. No other tool calls are allowed.`,
          },
        ],
        toolChoice: { type: 'function' as const, function: { name: 'report' } },
      };
    }

    const guidance = ctx.run.meta.get<VerificationGuidance>('verification', 'guidance');
    const early = guidance?.beforeProgress?.(ctx, { inspections: this._inspections, files: [...this._readEvidence.keys()], phase: 'early' });
    if (early) {
      if (typeof early !== 'string') {
        this._inspections = 0;
        this.recentReadRepeats = [];
      }
      return appendReminder(ctx, typeof early === 'string' ? early : early.text);
    }

    if (!this.planOffered && this.readsSinceEdit >= 18 && this.recentReadRepeats.filter(Boolean).length >= 3 &&
        ctx.run.meta.get<boolean>('verification', 'changedOnly') && !ctx.run.meta.get<boolean>('mode', 'isPlanMode') &&
        !ctx.run.meta.get<string>('loop', 'runChecklist') && ctx.run.tools.some(tool => tool.name === 'update_plan') &&
        ctx.run.tools.some(tool => tool.name === 'fs_write' || tool.name === 'fs_replace')) {
      this.planOffered = true;
      return appendReminder(ctx, 'Repeated inspection across many reads. Use update_plan to separate checked outcomes from missing ones. Mark one concrete next step in_progress, then act on it. Respect the requested scope.');
    }

    // ── Graduated stuck recovery nudges ──────────────────────────────
    // Level 1: gentle suggestion at stuckThreshold (default 4)
    // Level 2: stronger guidance at stuckThreshold + 2
    // Level 3: forced convergence at stuckThreshold + 4
    const sinceProgress = this._iterationsSinceProgress;

    if (this._repeatedEvidence && sinceProgress >= this.stuckThreshold && this._stuckNudgeLevel === 0) {
      this._stuckNudgeLevel = 1;
      return {
        messages: [...ctx.messages, {
          role: 'user' as const,
          content: `Repeated evidence without meaningful progress: ${redactToolSecrets(this._repeatedEvidence).slice(0, 320)}. Use the information already available. If more evidence is needed, read an unvisited range or narrow the search to a different symbol or directory. Otherwise continue the task or summarize your findings.`,
        }],
      };
    }

    // Repeated evidence remains advisory, including at higher stuck levels.
    if (this._repeatedEvidence && sinceProgress >= this.stuckThreshold) {
      return undefined;
    }

    if (sinceProgress >= this.stuckThreshold && this._stuckNudgeLevel < 3) {
      const level3Threshold = this.stuckThreshold + 4;
      const level2Threshold = this.stuckThreshold + 2;

      if (sinceProgress >= level3Threshold && this._stuckNudgeLevel < 3) {
        this._stuckNudgeLevel = 3;
        ctx.run.eventBus.emit('middleware:event', {
          name: 'progress',
          event: 'stuck_nudge',
          data: { level: 3, iteration, sinceProgress },
        });
        return {
          messages: [
            ...ctx.messages,
            {
              role: 'user' as const,
              content:
                `⚠️ STUCK (${sinceProgress} iterations without progress): You MUST either call \`report\` with whatever findings you have, or call \`ask_user\` for help. Do not continue your current approach — it is not working.`,
            },
          ],
          toolChoice: { type: 'function' as const, function: { name: 'report' } },
        };
      }

      if (sinceProgress >= level2Threshold && this._stuckNudgeLevel < 2) {
        this._stuckNudgeLevel = 2;
        ctx.run.eventBus.emit('middleware:event', {
          name: 'progress',
          event: 'stuck_nudge',
          data: { level: 2, iteration, sinceProgress },
        });
        return {
          messages: [
            ...ctx.messages,
            {
              role: 'user' as const,
              content:
                `⚠️ Still stuck (${sinceProgress} iterations without new evidence). Consider: (1) call \`report\` with partial results, (2) call \`ask_user\` for clarification, (3) narrow your scope and try a simpler approach.`,
            },
          ],
        };
      }

      if (this._stuckNudgeLevel < 1) {
        this._stuckNudgeLevel = 1;
        ctx.run.eventBus.emit('middleware:event', {
          name: 'progress',
          event: 'stuck_nudge',
          data: { level: 1, iteration, sinceProgress },
        });
        return {
          messages: [
            ...ctx.messages,
            {
              role: 'user' as const,
              content:
                `⚠️ No progress in ${sinceProgress} iterations. Try a different approach: use different search terms, explore different files, or simplify your goal.`,
            },
          ],
        };
      }
    }

    // ── Plan mode checkpoint nudge ────────────────────────────────────
    // After 5+ tool calls without plan_write, remind the agent to save progress.
    // Inspired by Claude Code sparse reminders (every 5 turns).
    if (this._planCheckpointPending) {
      this._planCheckpointPending = false;
      const isPlanMode = ctx.run.meta.get<boolean>('mode', 'isPlanMode')
        ?? ctx.messages.some(m => typeof m.content === 'string' && m.content.includes('PLAN MODE'));
      if (isPlanMode) {
        // Read current plan file to show agent what it already wrote
        const currentPlan = this._readPlanFile(ctx);
        const planContext = currentPlan
          ? `\n\nYour current plan file contains:\n\`\`\`\n${currentPlan.slice(0, 2000)}\n\`\`\`\n\nUpdate it with new findings using plan_write(content="<full updated plan>").`
          : '\n\nPlan file is empty. Call plan_write(content="# Plan\\n\\n## Findings\\n...") to start building it.';

        ctx.run.eventBus.emit('middleware:event', {
          name: 'progress',
          event: 'plan_checkpoint_nudge',
          data: { toolCallsSincePlanWrite: this._toolCallsSincePlanWrite },
        });
        return {
          messages: [
            ...ctx.messages,
            {
              role: 'user' as const,
              content:
                `⚠️ PLAN CHECKPOINT: You've made ${this._toolCallsSincePlanWrite} tool calls without updating the plan file. ` +
                `Call \`plan_write\` NOW to save what you've learned so far.${planContext}`,
            },
          ],
        };
      }
    }

    const reminder = guidance?.beforeProgress?.(ctx, { inspections: this._inspections, files: [...this._readEvidence.keys()], phase: 'late' });
    if (reminder) { return appendReminder(ctx, typeof reminder === 'string' ? reminder : reminder.text); }

    // A single novel range resets the consecutive-stall counter. Track mixed
    // batches separately so alternating ranges cannot hide repeated scans.
    if (this.recentReadRepeats.length === 6 && !ctx.run.meta.get<boolean>('mode', 'isPlanMode')) {
      const repeated = this.recentReadRepeats.filter(Boolean).length;
      if (repeated >= 3) {
        const locations = this.readLocations(ctx.run.task);
        this.recentReadRepeats = [];
        this._inspections = 0;
        return appendReminder(ctx, `${repeated} of 6 recent reads mostly repeated earlier ranges. Use visible evidence. If a necessary edit anchor was compacted, retrieve just that anchor. For authorized changes, implement the current step and check it before exploring another area. Keep read-only work read-only.${locations}`);
      }
    }

    if (this._inspections >= 12 && !ctx.run.meta.get<boolean>('mode', 'isPlanMode')) {
      const count = this._inspections;
      this._inspections = 0;
      ctx.run.eventBus.emit('middleware:event', {
        name: 'progress', event: 'exploration_checkpoint', data: { count, iteration },
      });
      return appendReminder(ctx, `After ${count} inspections, check the requested outcome. For read-only work, answer once supported. If changes were requested and the relevant code is known, implement the next coherent edit and verify it. Otherwise target the specific missing evidence. Respect all restrictions.`);
    }

    // ── Loop detection nudge ─────────────────────────────────────────
    const loopDetected = ctx.run.meta.get<boolean>('progress', 'loopDetected');
    if (loopDetected) {
      // Clear the flag so we don't re-nudge every iteration
      ctx.run.meta.set('progress', 'loopDetected', false);
      return {
        messages: [
          ...ctx.messages,
          {
            role: 'user' as const,
            content:
              '⚠️ Loop detected: you are repeating the same tool calls. Stop and try a completely different strategy, or call `report` with your current findings.',
          },
        ],
      };
    }

    return undefined;
  }

  private readLocations(task: string): string {
    const counts = new Map<string, number>();
    for (const file of this.recentReadRepeats) {
      if (file) {counts.set(file, (counts.get(file) ?? 0) + 1);}
    }
    const file = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!file || file.length > 160 || /[\r\n]/.test(file)) {return '';}
    const symbols = this._readEvidence.get(file)?.symbols;
    if (!symbols?.size) {return '';}
    const terms = new Set(task.toLowerCase().match(/[a-z]{4,}/g));
    const rank = (name: string) => name.split(/(?=[A-Z])|_/).filter(word => terms.has(word.toLowerCase())).length;
    const entries = [...symbols].sort((a, b) => rank(b[1]) - rank(a[1]));
    const hints: string[] = [];
    for (const [line, name] of entries.slice(0, 6)) {
      if (hints.join(', ').length + name.length > 240) {break;}
      hints.push(`${name}:${line}`);
    }
    return redactToolSecrets(` Previously seen in ${file}: ${hints.join(', ')}.`);
  }

  afterToolExec(ctx: ToolExecCtx, result: ToolOutput): void {
    // ── Plan mode checkpoint tracking ──
    if (ctx.toolName === 'plan_write') {
      this._toolCallsSincePlanWrite = 0;
    } else if (ctx.toolName !== 'report' && ctx.toolName !== 'plan_validate') {
      this._toolCallsSincePlanWrite++;
      // After 5 non-plan tool calls, flag for checkpoint nudge
      if (this._toolCallsSincePlanWrite >= 5) {
        this._planCheckpointPending = true;
      }
    }

    const sig = `${ctx.toolName}:${JSON.stringify(ctx.input)}`;
    this._recentToolCalls.push(sig);
    if (this._recentToolCalls.length > 6) {
      this._recentToolCalls.shift();
    }

    // Loop detection: same 3 calls repeated twice
    if (this._recentToolCalls.length >= 6) {
      const last3 = this._recentToolCalls.slice(-3).join('|');
      const prev3 = this._recentToolCalls.slice(-6, -3).join('|');
      if (last3 === prev3) {
        const repeatedCalls = this._recentToolCalls.slice(-3).map((s) => s.split(':')[0] ?? s);
        ctx.run.meta.set('progress', 'loopDetected', true);
        ctx.run.meta.set('progress', 'repeatedCalls', repeatedCalls);
        this.callbacks.onLoop?.(ctx.iteration, repeatedCalls);
        ctx.run.eventBus.emit('middleware:event', {
          name: 'progress',
          event: 'loop_detected',
          data: { iteration: ctx.iteration, repeatedCalls },
        });
      }
    }

    this.guidance = ctx.run.meta.get<VerificationGuidance>('verification', 'guidance');
    this.guidance?.progressAfter?.(ctx, result);
    if (!result.success || !result.output) { return; }
    if (['fs_read', 'fs_list', 'grep_search', 'glob_search', 'find_definition'].includes(ctx.toolName)) {
      this._inspections++;
    }
    let novel = true;
    const meta = result.metadata;
    if (ctx.toolName === 'fs_read' && typeof meta?.filePath === 'string'
      && typeof meta.readFrom === 'number' && typeof meta.readTo === 'number'
      && meta.readTo >= meta.readFrom) {
      const file = meta.filePath;
      const from = meta.readFrom;
      const to = meta.readTo;
      const hash = typeof meta.contentHash === 'string' ? meta.contentHash : undefined;
      let evidence = this._readEvidence.get(file);
      if (!evidence || evidence.hash !== hash) {
        evidence = { hash, ranges: [], symbols: new Map() };
        this._readEvidence.set(file, evidence);
      }
      if (hash) {
        for (const row of result.output.split('\n').slice(3)) {
          const numbered = /^ *(\d+)→(.*)$/.exec(row);
          if (!numbered) {continue;}
          const line = Number(numbered[1]);
          const name = sourceDeclaration.exec(numbered[2]!)?.[1];
          if (name && line >= from && line <= to) {
            evidence.symbols.set(line, name);
            if (evidence.symbols.size > 48) {evidence.symbols.delete(evidence.symbols.keys().next().value!);}
          }
        }
      }
      const covered = evidence.ranges.reduce((sum, [a, b]) =>
        sum + Math.max(0, Math.min(to, b) - Math.max(from, a) + 1), 0);
      // Small shifts in a mostly covered range provide little new evidence.
      novel = (to - from + 1 - covered) > Math.max(0, Math.floor((to - from + 1) * 0.1));
      if (novel) {ctx.run.meta.set('progress', 'newReadIteration', ctx.iteration);}
      const ranges: Array<[number, number]> = [...evidence.ranges, [from, to]];
      ranges.sort((a, b) => a[0] - b[0]);
      const merged: Array<[number, number]> = [];
      for (const range of ranges) {
        const last = merged.at(-1);
        if (last && range[0] <= last[1] + 1) { last[1] = Math.max(last[1], range[1]); }
        else { merged.push([...range]); }
      }
      evidence.ranges = merged;
      this.readsSinceEdit++;
      this.recentReadRepeats.push(novel ? undefined : file);
      if (this.recentReadRepeats.length > 6) {this.recentReadRepeats.shift();}
      if (!novel) { this._repeatedEvidence = `${file} lines ${from}-${to} were already largely read`; }
    } else if (['grep_search', 'glob_search', 'find_definition'].includes(ctx.toolName)) {
      const key = JSON.stringify([ctx.toolName, ctx.input]);
      const digest = createHash('sha256').update(result.output).digest('hex');
      novel = this._searchEvidence.get(key) !== digest;
      this._searchEvidence.set(key, digest);
      if (!novel) { this._repeatedEvidence = `${ctx.toolName} ${JSON.stringify(ctx.input)} returned the same results`; }
    } else if (['fs_write', 'fs_replace', 'fs_patch', 'fs_edit'].includes(ctx.toolName)) {
      const file = meta?.filePath ?? ctx.input.path;
      if (typeof file === 'string') { this._readEvidence.delete(file); }
      else { this._readEvidence.clear(); }
      this._searchEvidence.clear();
      this.recentReadRepeats = [];
      this._inspections = 0;
      this.readsSinceEdit = 0;

    }

    if (novel) {
      this._repeatedEvidence = undefined;
      this._iterationsSinceProgress = 0;
      ctx.run.meta.set('progress', 'isStuck', false);
      ctx.run.meta.set('progress', 'iterationsSinceProgress', 0);
      this._stuckNudgeLevel = 0;
      this.callbacks.onProgress?.(ctx.iteration);
    }
  }

  /**
   * Read current plan.md from session directory.
   * Returns null if no plan file exists or session info unavailable.
   */
  private _readPlanFile(ctx: LLMCtx): string | null {
    try {
      const sessionId = ctx.run.meta.get<string>('session', 'id')
        ?? ctx.run.requestId; // fallback
      const workingDir = ctx.run.meta.get<string>('session', 'workingDir')
        ?? process.cwd();
      const planPath = path.join(workingDir, '.kb', 'agents', 'sessions', sessionId, 'plan.md');
      if (fs.existsSync(planPath)) {
        return fs.readFileSync(planPath, 'utf-8');
      }
    } catch {
      // Never break execution for plan file read failure
    }
    return null;
  }

  reset(): void {
    this.guidance?.progressReset?.();
    this.guidance = undefined;
    this.readsSinceEdit = 0;
    this.planOffered = false;
    this._iterationsSinceProgress = 0;
    this._recentToolCalls = [];
    this._lastIterNudgeSent = false;
    this._stuckNudgeLevel = 0;
    this._toolCallsSincePlanWrite = 0;
    this._planCheckpointPending = false;
    this._readEvidence.clear();
    this.recentReadRepeats = [];
    this._inspections = 0;
    this._searchEvidence.clear();
    this._repeatedEvidence = undefined;
  }
}
