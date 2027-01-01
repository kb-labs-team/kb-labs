/**
 * TaskMiddleware — async task management for sub-agent operations.
 *
 * Manages a registry of async tasks submitted via task_submit tool.
 * Tasks run concurrently as sub-agents and can be polled (task_status)
 * or awaited (task_collect).
 *
 * Hook points:
 *   beforeLLMCall → inject pending/completed task summary into Status Block
 *   onStop        → cancel all pending tasks
 *
 * order = 25 (after FactSheet=20, before Progress=50)
 */

import type {
  LLMCtx,
  LLMCallPatch,
} from '../../../sdk/index.js';
import type { AsyncTask } from '../../../contracts/index.js';
import type { SpawnAgentRequest, SpawnAgentResult } from '../../../contracts/index.js';
import { randomUUID } from 'node:crypto';

export interface TaskMiddlewareConfig {
  /** Max concurrent async tasks (default: 3) */
  maxConcurrent?: number;
  maxQueueSize?: number;
  depth?: number;
  maxDepth?: number;
  signal?: AbortSignal;
  onStart?: (id: string, index: number) => void;
  onEnd?: (id: string, success: boolean, cancelled: boolean) => void;
}

export type SpawnFn = (request: SpawnAgentRequest, signal: AbortSignal, id: string) => Promise<SpawnAgentResult>;

export class TaskMiddleware {
  readonly name = 'task-manager';
  readonly order = 25;
  readonly config = { failPolicy: 'fail-open' as const, timeoutMs: 1000 };

  private readonly tasks = new Map<string, AsyncTask>();
  private readonly promises = new Map<string, Promise<SpawnAgentResult>>();
  private readonly maxConcurrent: number;
  private spawnFn: SpawnFn | null = null;
  private readonly options: TaskMiddlewareConfig;
  private readonly pending: Array<() => void> = [];
  private readonly controllers = new Map<string, AbortController>();
  private running = 0;
  private stopped = false;

  constructor(config: TaskMiddlewareConfig = {}) {
    this.options = config;
    this.maxConcurrent = Math.max(1, config.maxConcurrent ?? 3);
    if (config.signal?.aborted) { this.stopped = true; }
    else { config.signal?.addEventListener('abort', () => { void this.onStop(); }, { once: true }); }
  }

  /** Set the spawn function (called by runner during setup) */
  setSpawnFn(fn: SpawnFn): void {
    this.spawnFn = fn;
  }

  // ── Tool API ────────────────────────────────────────────────────────────────

  /**
   * Submit a new async task. Returns immediately with a task ID.
   */
  async submit(description: string, request: SpawnAgentRequest): Promise<AsyncTask> {
    if (request.requiredArtifacts?.length && (request.preset ?? 'research') !== 'execute') {
      throw new Error('The selected read-only preset cannot write required artifacts. Select execute.');
    }
    if (!this.spawnFn) {
      throw new Error('TaskMiddleware: spawnFn not set — sub-agents not available');
    }

    if ((this.options.depth ?? 0) >= (this.options.maxDepth ?? 3)) {
      throw new Error('Maximum delegation depth reached');
    }
    if (this.stopped || this.options.signal?.aborted) {
      throw new Error('Parent agent stopped');
    }
    if (this.running >= this.maxConcurrent && this.pending.length >= (this.options.maxQueueSize ?? 20)) {
      throw new Error('Task queue is full');
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const task: AsyncTask = {
      id, description, status: 'pending', submittedAt: now, preset: request.preset ?? 'research',
    };
    this.tasks.set(id, task);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const promise = new Promise<SpawnAgentResult>((resolve, reject) => {
      const start = () => {
        if (this.stopped || this.options.signal?.aborted || controller.signal.aborted) {
          task.status = 'failed';
          task.error = 'Parent agent stopped before task started';
          task.completedAt = new Date().toISOString();
          this.controllers.delete(id);
          reject(new Error(task.error));
          return;
        }
        this.running++;
        task.status = 'running';
        task.startedAt = new Date().toISOString();
        try { this.options.onStart?.(id, this.tasks.size); } catch { /* Observability is best effort. */ }
        const settle = () => {
          task.completedAt = new Date().toISOString();
          try { this.options.onEnd?.(id, task.status === 'completed', controller.signal.aborted); }
          catch { /* Observability is best effort. */ }
          this.controllers.delete(id);
          this.running--;
          this.pending.shift()?.();
        };
        Promise.resolve().then(() => {
          if (controller.signal.aborted) { throw new Error('Parent agent stopped'); }
          return this.spawnFn!(request, controller.signal, id);
        }).then(result => {
          const outcome = controller.signal.aborted
            ? { ...result, success: false, error: 'Parent agent stopped' }
            : result;
          task.status = outcome.success ? 'completed' : 'failed';
          task.result = outcome.summary;
          task.error = outcome.success ? undefined : (outcome.error ?? 'Child task failed');
          task.tokensUsed = outcome.tokensUsed;
          task.filesRead = outcome.filesRead;
          task.filesModified = outcome.filesModified;
          settle();
          resolve(outcome);
        }, error => {
          task.status = 'failed';
          task.error = error instanceof Error ? error.message : String(error);
          settle();
          reject(error);
        });
      };
      if (this.running < this.maxConcurrent) { start(); }
      else { this.pending.push(start); }
    });
    // Tasks may be polled without ever being collected.
    void promise.catch(() => undefined);
    this.promises.set(id, promise);

    return task;
  }

  /**
   * Get status of one or all tasks.
   */
  getStatus(taskId?: string): AsyncTask | AsyncTask[] | null {
    if (taskId) {
      return this.tasks.get(taskId) ?? null;
    }
    return [...this.tasks.values()];
  }

  /**
   * Await a specific task and return its result.
   */
  async collect(taskId: string): Promise<SpawnAgentResult> {
    const promise = this.promises.get(taskId);
    if (!promise) {
      throw new Error(`TaskMiddleware: unknown task ID "${taskId}"`);
    }
    return promise;
  }

  // ── Middleware hooks ─────────────────────────────────────────────────────────

  /**
   * Inject task summary into context via meta (read by FactSheetMiddleware's Status Block).
   */
  beforeLLMCall(ctx: LLMCtx): LLMCallPatch | undefined {
    const tasks = [...this.tasks.values()];
    if (tasks.length === 0) { return undefined; }

    const running = tasks.filter(t => t.status === 'running');
    const completed = tasks.filter(t => t.status === 'completed');
    const failed = tasks.filter(t => t.status === 'failed');

    // Write summary to meta for Status Block consumption
    ctx.run.meta.set('tasks', 'running', running.length);
    ctx.run.meta.set('tasks', 'completed', completed.length);
    ctx.run.meta.set('tasks', 'failed', failed.length);
    ctx.run.meta.set('tasks', 'total', tasks.length);

    // Build a compact summary for newly completed tasks
    const newlyCompleted = completed.filter(t => {
      const key = `tasks:notified:${t.id}`;
      if (ctx.run.meta.get('tasks', key)) { return false; }
      ctx.run.meta.set('tasks', key, true);
      return true;
    });

    if (newlyCompleted.length === 0) { return undefined; }

    // Inject notification about completed tasks as user message
    const notifications = newlyCompleted.map(t => {
      const status = t.status === 'completed' ? '✅' : '❌';
      const detail = t.result ?? t.error ?? 'no details';
      return `${status} Task "${t.description}" (${t.id}): ${detail}`;
    });

    const notifMsg = {
      role: 'user' as const,
      content: `[Async task update]\n${notifications.join('\n')}`,
    };

    return { messages: [...ctx.messages, notifMsg] };
  }

  /**
   * On stop: no cleanup needed — promises resolve/reject on their own.
   */
  async onStop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.controllers.values()) { controller.abort(); }
    for (const start of this.pending.splice(0)) { start(); }
    await Promise.allSettled(this.promises.values());
  }
}
