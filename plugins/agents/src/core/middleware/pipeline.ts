/**
 * MiddlewarePipeline — orchestrates middleware execution with error handling.
 *
 * Features:
 * - Runs before-hooks ascending (lower order = first), after-hooks descending
 * - Per-middleware failure policy: fail-open (log + skip) or fail-closed (stop)
 * - Per-hook timeout enforcement (0 = no timeout)
 */

import type { CallerQuotaStatus, ErrorEnvelope, QuotaExceededDetails } from '@kb-labs/sdk';
import type { FeatureFlags } from '../../contracts/index.js';
import type {
  AgentMiddleware,
  ControlAction,
  RunContext,
  LLMCtx,
  LLMCallPatch,
  LLMCallResult,
  ToolExecCtx,
  ToolOutput,
} from '../../sdk/index.js';

const DEFAULT_TIMEOUT_MS = 5000;

export interface PipelineOptions {
  featureFlags: FeatureFlags;
  onError?: (middlewareName: string, hookName: string, error: unknown) => void;
}

export class MiddlewarePipeline {
  private readonly asc: AgentMiddleware[];
  private readonly desc: AgentMiddleware[];
  private readonly options: PipelineOptions;

  constructor(middlewares: AgentMiddleware[], options: PipelineOptions) {
    const sorted = [...middlewares].sort((a, b) => a.order - b.order);
    this.asc  = sorted;
    this.desc = [...sorted].reverse();
    this.options = options;
  }

  private getActive(list: AgentMiddleware[]): AgentMiddleware[] {
    return list.filter((m) => !m.enabled || m.enabled());
  }

  private async runHook<T>(
    middleware: AgentMiddleware,
    hookName: string,
    fn: () => Promise<T> | T,
    fallback: T,
  ): Promise<{ value: T; failed: boolean }> {
    const timeoutMs = middleware.config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const result = timeoutMs > 0
        ? await Promise.race([
            Promise.resolve(fn()),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Middleware "${middleware.name}.${hookName}" timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
            }),
          ])
        : await Promise.resolve(fn());

      return { value: result, failed: false };
    } catch (error) {
      this.options.onError?.(middleware.name, hookName, error);
      if (middleware.config?.failPolicy === 'fail-closed') {throw error;}
      return { value: fallback, failed: true };
    } finally {
      if (timer !== undefined) { clearTimeout(timer); }
    }
  }

  async onStart(ctx: RunContext): Promise<void> {
    for (const m of this.getActive(this.asc)) {
      if (!m.onStart) {continue;}
      await this.runHook(m, 'onStart', () => m.onStart!(ctx), undefined);
    }
  }

  async onStop(
    ctx: RunContext,
    reason: string,
    meta?: { reasonCode?: string; errorEnvelope?: ErrorEnvelope },
  ): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.onStop) {continue;}
      await this.runHook(
        m,
        'onStop',
        () => (meta !== undefined ? m.onStop!(ctx, reason, meta) : m.onStop!(ctx, reason)),
        undefined,
      );
    }
  }

  async onApproachingQuota(ctx: RunContext, status: CallerQuotaStatus): Promise<void> {
    for (const m of this.getActive(this.asc)) {
      if (!m.onApproachingQuota) {continue;}
      await this.runHook(
        m,
        'onApproachingQuota',
        () => m.onApproachingQuota!(ctx, status),
        undefined,
      );
    }
  }

  async onQuotaExceeded(
    ctx: RunContext,
    quota: QuotaExceededDetails & { envelope: ErrorEnvelope },
  ): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.onQuotaExceeded) {continue;}
      await this.runHook(
        m,
        'onQuotaExceeded',
        () => m.onQuotaExceeded!(ctx, quota),
        undefined,
      );
    }
  }

  async onComplete(ctx: RunContext): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.onComplete) {continue;}
      await this.runHook(m, 'onComplete', () => m.onComplete!(ctx), undefined);
    }
  }

  async beforeIteration(ctx: RunContext): Promise<ControlAction> {
    for (const m of this.getActive(this.asc)) {
      if (!m.beforeIteration) {continue;}
      const { value } = await this.runHook(m, 'beforeIteration', () => m.beforeIteration!(ctx), 'continue' as ControlAction);
      if (value !== 'continue') {return value;}
    }
    return 'continue';
  }

  async afterIteration(ctx: RunContext): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.afterIteration) {continue;}
      await this.runHook(m, 'afterIteration', () => m.afterIteration!(ctx), undefined);
    }
  }

  /** Applies patches in order so each middleware sees the current call context. */
  async beforeLLMCall(ctx: LLMCtx): Promise<LLMCallPatch> {
    let patch: LLMCallPatch = {};
    for (const m of this.getActive(this.asc)) {
      if (!m.beforeLLMCall) {continue;}
      const current: LLMCtx = {
        ...ctx,
        messages: patch.messages ?? ctx.messages,
        tools: patch.tools ?? ctx.tools,
        temperature: patch.temperature ?? ctx.temperature,
      };
      const { value } = await this.runHook(m, 'beforeLLMCall', () => m.beforeLLMCall!(current), undefined);
      if (value) {patch = { ...patch, ...value };}
    }
    return patch;
  }

  async afterLLMCall(ctx: LLMCtx, result: LLMCallResult): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.afterLLMCall) {continue;}
      await this.runHook(m, 'afterLLMCall', () => m.afterLLMCall!(ctx, result), undefined);
    }
  }

  /** Returns 'skip' if ANY middleware votes skip */
  async beforeToolExec(ctx: ToolExecCtx): Promise<'execute' | 'skip'> {
    for (const m of this.getActive(this.asc)) {
      if (!m.beforeToolExec) {continue;}
      const { value } = await this.runHook(m, 'beforeToolExec', () => m.beforeToolExec!(ctx), 'execute' as const);
      if (value === 'skip') {return 'skip';}
    }
    return 'execute';
  }

  async afterToolExec(ctx: ToolExecCtx, result: ToolOutput): Promise<void> {
    for (const m of this.getActive(this.desc)) {
      if (!m.afterToolExec) {continue;}
      await this.runHook(m, 'afterToolExec', () => m.afterToolExec!(ctx, result), undefined);
    }
  }
}
