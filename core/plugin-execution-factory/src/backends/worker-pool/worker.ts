/**
 * @module @kb-labs/plugin-execution/backends/worker-pool/worker
 *
 * Worker class - manages a single worker subprocess.
 * Handles IPC communication, health checks, and lifecycle.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type {
  WorkerState,
  WorkerInfo,
  WorkerMessage,
  ExecuteMessage,
  ResultMessage,
  BackgroundCompleteMessage,
  ErrorMessage,
  LogWorkerMessage,
  ReadyMessage,
  MiddlewaresInitMessage,
  UIPromptMessage,
  UIPromptResultMessage,
  ProcessStartedMessage,
  ProcessStartedAckMessage,
} from './types.js';
import { sanitizeChildEnv, type RawMiddlewareDecl } from '@kb-labs/plugin-runtime';
interface WithMiddlewareDecls {
  getAdapter(key: '_middlewareDecls'): RawMiddlewareDecl[] | undefined;
}
import type { ExecutionRequest, ExecutionResult, PlatformTransportFactory, PlatformTransportServer } from '../../types.js';
import type { PlatformServices } from '@kb-labs/plugin-contracts';
import { InteractiveInputRequiredError } from '@kb-labs/plugin-contracts';
import { createSensitiveTextStream, SerializedErrorEnvelopeError } from '@kb-labs/core-platform';
import { normalizeExecutionFailure } from '../../utils.js';
import { AbortError, WorkerCrashedError, TimeoutError } from '../../errors.js';
import { terminateProcessTree, systemProcessTable, type ProcessTableSource, type ProcessTreeResult } from './process-tree.js';

/**
 * Worker events.
 */
export interface WorkerEvents {
  ready: [worker: Worker];
  accepted: [request: ExecutionRequest, result: ExecutionResult];
  result: [executionId: string, result: ExecutionResult];
  error: [executionId: string, error: Error];
  exit: [worker: Worker, code: number | null, signal: string | null];
  healthUpdate: [worker: Worker, healthy: boolean];
  treeUnverified: [worker: Worker, result: ProcessTreeResult];
}

/**
 * Worker options.
 */
export interface WorkerOptions {
  /** Worker script path */
  workerScript: string;

  /** Platform transport factory for cross-process adapter calls */
  platformTransport?: PlatformTransportFactory;

  /** Platform services (needed by transport factory to create server) */
  platform?: PlatformServices;

  /** Timeout for worker to become ready (ms) */
  startupTimeoutMs?: number;

  /** Timeout for health check response (ms) */
  healthCheckTimeoutMs?: number;

  /** Process table provider used to verify descendant cleanup. */
  processTableSource?: ProcessTableSource;
}

const DEFAULT_STARTUP_TIMEOUT = 10_000;
const DEFAULT_HEALTH_CHECK_TIMEOUT = 5_000;

/**
 * Worker - manages a single worker subprocess.
 *
 * Lifecycle:
 * 1. spawn() - fork subprocess
 * 2. wait for 'ready' message
 * 3. execute() - send work and wait for result
 * 4. healthCheck() - verify worker is responsive
 * 5. shutdown() - graceful shutdown
 * 6. kill() - forceful termination
 */
export class Worker extends EventEmitter<WorkerEvents> {
  readonly id: string;
  private process: ChildProcess | null = null;
  private _state: WorkerState = 'stopped';
  private _info: WorkerInfo;
  private readonly options: Required<Omit<WorkerOptions, 'platform' | 'platformTransport' | 'processTableSource'>> & Pick<WorkerOptions, 'platform' | 'platformTransport' | 'processTableSource'>;

  // Pending request tracking
  private pendingRequests = new Map<string, {
    resolve: (result: ExecutionResult) => void;
    reject: (error: unknown) => void;
    timeoutId: ReturnType<typeof setTimeout>;
    onLog?: (entry: { level: string; message: string; stream: 'stdout' | 'stderr'; lineNo: number; timestamp: string; meta?: Record<string, unknown> }) => void;
    onLoggerLog?: (entry: { level: string; message: string; stream: 'stdout' | 'stderr'; lineNo: number; timestamp: string; meta?: Record<string, unknown> }) => void;
    onUIPrompt?: (prompt: UIPromptMessage) => Promise<unknown>;
    onProcessStarted?: (identity: import('@kb-labs/plugin-contracts').ProcessIdentity) => Promise<void>;
    uiPromptHint?: string;
    request: ExecutionRequest;
    startedAt: number;
    signal?: AbortSignal;
    abortHandler?: () => void;
    /**
     * Last log/loggerLog line seen from the worker for this request, tracked
     * regardless of whether a caller supplied onLog/onLoggerLog — this is
     * what lets a timeout error say something about how far execution got
     * instead of nothing at all. See execute()'s timeout handler.
     */
    lastActivity?: { message: string; stream: 'stdout' | 'stderr'; at: number };
    logRedactors: Record<'stdout' | 'stderr', ReturnType<typeof createSensitiveTextStream>>;
    logLineNo: number;
    flushLogs: () => void;
    deferRelease?: () => void;
  }>();

  // Background execution session tokens kept alive until backgroundComplete or TTL
  private activeBackgroundExecutions = new Map<string, {
    release: () => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  // Health check tracking
  private healthCheckPending = false;
  private healthCheckTimeout: ReturnType<typeof setTimeout> | null = null;

  // Platform transport server (forwards adapter:call from child to real adapters)
  private transportServer: PlatformTransportServer | null = null;
  private termination: Promise<ProcessTreeResult> | null = null;
  private _treeUnverified = false;

  constructor(options: WorkerOptions) {
    super();
    this.id = `worker_${randomBytes(4).toString('hex')}`;
    this.options = {
      workerScript: options.workerScript,
      platform: options.platform,
      platformTransport: options.platformTransport,
      processTableSource: options.processTableSource ?? systemProcessTable,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT,
      healthCheckTimeoutMs: options.healthCheckTimeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT,
    };

    this._info = {
      id: this.id,
      state: 'stopped',
      createdAt: Date.now(),
      requestCount: 0,
      healthy: false,
    };
  }

  /**
   * Get current worker state.
   */
  get state(): WorkerState {
    return this._state;
  }

  get treeUnverified(): boolean { return this._treeUnverified; }

  /**
   * Get worker info.
   */
  get info(): Readonly<WorkerInfo> {
    return { ...this._info, state: this._state };
  }

  /**
   * Check if worker is available for work.
   */
  get isAvailable(): boolean {
    return this._state === 'idle' && this._info.healthy;
  }

  /**
   * Atomically reserve an idle worker for manual recycle so concurrent
   * execute() calls cannot acquire it before shutdown begins.
   */
  beginRecycle(): boolean {
    if (this._state !== 'idle') {
      return false;
    }
    this._state = 'draining';
    this._info.healthy = false;
    return true;
  }

  /**
   * Spawn worker subprocess.
   */
  async spawn(): Promise<void> {
    if (this._state !== 'stopped') {
      throw new Error(`Cannot spawn worker in state: ${this._state}`);
    }

    this._state = 'starting';
    this._info.createdAt = Date.now();

    return new Promise<void>((resolve, reject) => {
      // Timeout for startup
      const startupTimeout = setTimeout(() => {
        this.kill();
        reject(new Error(`Worker ${this.id} failed to start within ${this.options.startupTimeoutMs}ms`));
      }, this.options.startupTimeoutMs);

      try {
        // Build sanitized child env before attaching trusted host-internal vars
        const childEnv: Record<string, string | undefined> = {
          ...sanitizeChildEnv(process.env),
          KB_WORKER_ID: this.id,
        };
        // Defense in depth: this credential belongs only to the runtime guard
        // and must never cross the worker boundary, even if the launcher has
        // not yet removed it from its own environment.
        delete childEnv.KB_PROJECT_RUNTIME_TOKEN;
        // The host sets both modes when launching a project runtime. Its
        // internal transport credential does not by itself imply secured
        // deployment. Require agreement and retain any explicit secured
        // topology before allowing the local MCP mode through.
        const hostLocal = process.env.KB_DEPLOYMENT_MODE === 'local' &&
          process.env.KB_MCP_AUTH_MODE === 'local' &&
          process.env.KB_SECURED_MODE !== 'true' &&
          process.env.KB_TOPOLOGY !== 'secured';
        if (process.env.GATEWAY_INTERNAL_SECRET && !hostLocal) {
          childEnv.KB_SECURED_MODE = 'true';
        }
        if (this.options.platformTransport) {
          childEnv.KB_PLATFORM_TRANSPORT = this.options.platformTransport.type;
          const extraEnv = this.options.platformTransport.getChildEnv?.();
          if (extraEnv) { Object.assign(childEnv, extraEnv); }
        }

        // Fork the worker process with IPC on fd 4 instead of fd 3: the CLI
        // launcher reserves fd 3 for command results, so putting IPC on fd 3
        // lets a plugin writing to fd 3 corrupt the worker IPC channel.
        this.process = fork(this.options.workerScript, [], {
          stdio: ['pipe', 'inherit', 'inherit', 'ignore', 'ipc'],
          env: childEnv,
        });

        this._info.pid = this.process.pid;

        // Handle messages from worker
        this.process.on('message', (message: WorkerMessage) => {
          this.handleMessage(message);
        });

        // Handle worker exit
        this.process.on('exit', (code, signal) => {
          clearTimeout(startupTimeout);
          const termination = this.termination;
          if (!termination) { this.handleExit(code, signal); return; }
          termination.then(() => {
            this.termination = null;
            this.handleExit(code, signal);
          });
        });

        // Handle errors
        this.process.on('error', (error) => {
          clearTimeout(startupTimeout);
          this.stopTransportServer();
          this._state = 'stopped';
          this._info.healthy = false;
          this._info.lastError = error.message;
          reject(error);
        });

        // Start platform transport server (forwards adapter:call from child to real adapters)
        if (this.options.platformTransport && this.options.platform && this.process) {
          this.transportServer = this.options.platformTransport.createServer(
            this.options.platform,
            this.process,
          );
          this.transportServer.start();
        }

        // Wait for ready message
        const onReady = (msg: WorkerMessage) => {
          if (msg.type === 'ready') {
            clearTimeout(startupTimeout);
            this._state = 'idle';
            this._info.healthy = true;
            this._info.pid = this.process?.pid ?? (msg as ReadyMessage).pid;

            // Send adapter middleware declarations once after ready.
            // Worker resolves them asynchronously and caches before first execute.
            const rawDecls = this.options.platform
              ? (this.options.platform as unknown as WithMiddlewareDecls).getAdapter('_middlewareDecls') ?? []
              : [];
            if (rawDecls.length > 0 && this.process) {
              const middlewaresMsg: MiddlewaresInitMessage = { type: 'middlewares', decls: rawDecls };
              this.process.send(middlewaresMsg);
            }

            this.emit('ready', this);
            resolve();
          }
        };

        this.process.once('message', onReady);
      } catch (error) {
        clearTimeout(startupTimeout);
        this.kill();
        this._state = 'stopped';
        reject(error);
      }
    });
  }

  /**
   * Execute a request on this worker.
   */
  async execute(
    request: ExecutionRequest,
    timeoutMs: number,
    onLog?: (entry: { level: string; message: string; stream: 'stdout' | 'stderr'; lineNo: number; timestamp: string; meta?: Record<string, unknown> }) => void,
    onUIPrompt?: (prompt: UIPromptMessage) => Promise<unknown>,
    onLoggerLog?: (entry: { level: string; message: string; stream: 'stdout' | 'stderr'; lineNo: number; timestamp: string; meta?: Record<string, unknown> }) => void,
    uiPromptHint?: string,
    signal?: AbortSignal,
    onProcessStarted?: (identity: import('@kb-labs/plugin-contracts').ProcessIdentity) => Promise<void>,
  ): Promise<ExecutionResult> {
    if (this._state !== 'idle') {
      throw new Error(`Worker ${this.id} is not available (state: ${this._state})`);
    }

    if (!this.process) {
      throw new Error(`Worker ${this.id} has no process`);
    }
    if (signal?.aborted) {
      throw new AbortError('Execution aborted');
    }

    const executionId = request.executionId;
    this._state = 'busy';
    this._info.lastRequestStartedAt = Date.now();
    this._info.currentExecutionId = executionId;

    const startedAt = Date.now();

    return new Promise<ExecutionResult>((resolve, reject) => {
      let executionToken: string | undefined;
      let sessionReleased = false;
      let backgroundDeferred = false;
      const releaseExecution = () => {
        if (sessionReleased || !executionToken) { return; }
        sessionReleased = true;
        this.options.platformTransport?.endExecution?.(executionToken);
      };
      const deferRelease = () => {
        if (sessionReleased || !executionToken) { return; }
        backgroundDeferred = true;
        this.deferBackgroundExecution(executionId, releaseExecution, Math.max(timeoutMs, 30 * 60_000));
      };
      try {
        executionToken = this.options.platformTransport?.beginExecution?.(request.descriptor);
      } catch (error) {
        this._state = 'idle';
        this._info.currentExecutionId = undefined;
        reject(error);
        return;
      }

      // Setup timeout.
      //
      // Regression: this used to just abandon the pending promise — delete
      // it from pendingRequests, mark the worker 'idle' again, and reject
      // with a bare `Error("Execution ... timed out after Xms")` carrying no
      // code/details. Two compounding bugs followed from that:
      //
      // 1. The underlying child process (`this.process`) was never killed.
      //    It kept running the handler in the background while the pool
      //    believed this worker was free — a later request could be
      //    dispatched onto the same still-busy process. Worker.kill() exists
      //    (SIGKILL) and is already used for the startup-timeout and
      //    shutdown-timeout paths; execution timeout was the one path that
      //    didn't call it.
      // 2. Because the pendingRequests entry was deleted immediately, any
      //    'result'/'error'/'log'/'loggerLog' IPC message the orphaned child
      //    sent afterward (including the real failure detail the fixes in
      //    checks.ts/shell.ts now preserve further down the stack) looked
      //    up an already-gone entry in handleMessage() and was silently
      //    dropped — so even output that WAS captured never reached the
      //    caller.
      //
      // Fix: actually kill the runaway process (via kill(), which also
      // clears pendingRequests/state itself), and reject with a
      // TimeoutError carrying whatever we know — worker/plugin/handler
      // identity and the last log line seen before the deadline — instead
      // of a bare, contentless message.
      const timeoutId = setTimeout(() => {
        const pending = this.pendingRequests.get(executionId);
        const timeoutError = new TimeoutError(
          `Execution ${executionId} timed out after ${timeoutMs}ms`
          + (pending?.lastActivity
            ? ` — last output ${Date.now() - pending.lastActivity.at}ms before kill: ${pending.lastActivity.message.slice(0, 500)}`
            : ' — no output was captured before the kill'),
          timeoutMs,
        );
        // TimeoutError's constructor always sets `details` to a plain object
        // ({ timeoutMs }), so this is safe to extend in place.
        Object.assign(timeoutError.details as Record<string, unknown>, {
          workerId: this.id,
          executionId,
          pluginId: request.descriptor.pluginId,
          handlerRef: request.handlerRef,
          runningForMs: Date.now() - startedAt,
          lastActivity: pending?.lastActivity,
        });
        // Reject with our richer error before kill() rejects the same
        // (already-settled-by-then) promise with a generic WorkerCrashedError
        // — a promise only honors its first settlement, and both calls are
        // synchronous here so there's no window for the pool to dispatch a
        // new request onto this worker between them.
        pending?.reject(timeoutError);
        this.kill();
      }, timeoutMs);

      // Redact complete IPC log streams at the host boundary before callbacks.
      const sensitiveValues = Array.isArray(request.context?.sensitiveValues)
        ? request.context.sensitiveValues.filter((value): value is string => typeof value === 'string')
        : [];
      const logRedactors = {
        stdout: createSensitiveTextStream(sensitiveValues),
        stderr: createSensitiveTextStream(sensitiveValues),
      };
      const flushLogs = () => {
        for (const stream of ['stdout', 'stderr'] as const) {
          const message = logRedactors[stream].flush();
          if (!message) { continue; }
          const pending = this.pendingRequests.get(executionId);
          if (!pending) { continue; }
          const entry = { level: stream === 'stderr' ? 'warn' : 'info', message, stream, lineNo: ++pending.logLineNo, timestamp: new Date().toISOString() };
          pending.lastActivity = { message, stream, at: Date.now() };
          pending.onLog?.(entry);
        }
      };
      // Store pending request
      this.pendingRequests.set(executionId, {
        resolve: (result) => {
          flushLogs();
          clearTimeout(timeoutId);
          const pending = this.pendingRequests.get(executionId);
          if (pending?.abortHandler) { signal?.removeEventListener('abort', pending.abortHandler); }
          this.pendingRequests.delete(executionId);
          if (!backgroundDeferred) {
            releaseExecution();
          }
          this._state = 'idle';
          this._info.currentExecutionId = undefined;
          this._info.requestCount++;
          resolve(result);
        },
        reject: (error) => {
          flushLogs();
          clearTimeout(timeoutId);
          const pending = this.pendingRequests.get(executionId);
          if (pending?.abortHandler) { signal?.removeEventListener('abort', pending.abortHandler); }
          this.pendingRequests.delete(executionId);
          if (!backgroundDeferred) {
            releaseExecution();
          }
          this._state = 'idle';
          this._info.currentExecutionId = undefined;
          reject(error);
        },
        timeoutId,
        onLog,
        onLoggerLog,
        onUIPrompt,
        onProcessStarted,
        uiPromptHint,
        request,
        startedAt,
        signal,
        logRedactors,
        logLineNo: 0,
        flushLogs,
        deferRelease,
        ...(signal ? { abortHandler: () => {
          const pending = this.pendingRequests.get(executionId);
          pending?.reject(new AbortError('Execution aborted'));
          this.kill();
        } } : {}),
      });

      if (signal) {
        const pending = this.pendingRequests.get(executionId);
        if (pending?.abortHandler) {
          signal.addEventListener('abort', pending.abortHandler, { once: true });
        }
      }

      // Send execute message
      const message: ExecuteMessage = {
        type: 'execute',
        requestId: executionId,
        request,
        timeoutMs,
        ...(executionToken ? { executionToken } : {}),
      };

      try {
        this.process!.send(message);
      } catch (error) {
        this.pendingRequests.get(executionId)?.reject(error);
      }
    });
  }

  /**
   * Perform health check.
   */
  async healthCheck(): Promise<boolean> {
    if (!this.process || this._state === 'stopped') {
      return false;
    }

    if (this.healthCheckPending) {
      return this._info.healthy;
    }

    this.healthCheckPending = true;

    return new Promise<boolean>((resolve) => {
      this.healthCheckTimeout = setTimeout(() => {
        this.healthCheckPending = false;
        this._info.healthy = false;
        this._info.lastError = 'Health check timeout';
        this._info.lastHealthCheckAt = Date.now();
        this.emit('healthUpdate', this, false);
        resolve(false);
      }, this.options.healthCheckTimeoutMs);

      const onHealth = (msg: WorkerMessage) => {
        if (msg.type === 'healthOk') {
          if (this.healthCheckTimeout) {
            clearTimeout(this.healthCheckTimeout);
            this.healthCheckTimeout = null;
          }
          this.healthCheckPending = false;
          this._info.healthy = true;
          this._info.lastHealthCheckAt = Date.now();
          this.emit('healthUpdate', this, true);
          resolve(true);
        }
      };

      this.process!.once('message', onHealth);
      this.process!.send({ type: 'health' });
    });
  }

  /**
   * Graceful shutdown.
   * Waits for current request to complete.
   */
  async shutdown(timeoutMs = 5000): Promise<void> {
    if (this._state === 'stopped') {
      return;
    }

    if (this._state === 'busy') {
      this._state = 'draining';
    }

    // Send shutdown message
    if (this.process) {
      this.process.send({ type: 'shutdown', graceful: true });
    }

    // Wait for exit with timeout
    return new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        this.kill();
        resolve();
      }, timeoutMs);

      if (this.process) {
        this.process.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      } else {
        clearTimeout(timeout);
        resolve();
      }
    });
  }

  /**
   * Forceful termination.
   *
   * Also kills this worker's whole descendant process tree, not just the
   * single worker-script.js PID.
   *
   * Why a plain SIGKILL of `this.process` isn't enough: a governed
   * shell.exec (node-backend.ts) executed by the handler this worker is
   * running spawns its subprocess with `detached: true` so ITS OWN
   * execution-timeout kill can clean up ITS OWN subtree without touching
   * unrelated processes. But `detached: true` makes that subprocess the
   * leader of a brand-new process group — it does NOT stay a member of this
   * worker's process group. That means neither a bare `this.process.kill()`
   * (single PID) nor even a process-group kill of this worker's own group
   * (`process.kill(-pid, ...)`, the pattern services/workflow/steps/src/
   * shell.ts uses for its own direct children) reaches it: it already
   * escaped into a different group by design.
   *
   * A `release checks` run is the concrete case this guards: worker-script
   * runs the checks handler, which shell.execs `release clean install`
   * per package (detached, own group) — and THAT process itself forks
   * further worker-pool children. If this worker is killed (e.g. an
   * execution timeout) while that's in flight, the install process and its
   * own children were being silently orphaned — left running, consuming
   * CPU, indefinitely (confirmed in production: ~10 such orphans
   * accumulated across failed runs).
   *
   * Fix: walk the real process tree by ppid (which persists across process
   * groups) instead of relying on group membership, and SIGKILL every PID
   * found, deepest descendants first. This works regardless of how many
   * levels down something else also happens to `detached: true`.
   */
  kill(): void {
    this.stopTransportServer();

    if (this.process) {
      const pid = this.process.pid;
      if (pid) {
        if (!this.termination) {
          this.termination = terminateProcessTree(pid, this.options.processTableSource).then(result => {
            if (!result.verified) {
              this._treeUnverified = true;
              this.emit('treeUnverified', this, result);
            }
            return result;
          }).catch(error => {
            const result: ProcessTreeResult = { verified: false, descendants: [], reason: 'enumeration-failed', error: error instanceof Error ? error.message : String(error) };
            this._treeUnverified = true;
            this.emit('treeUnverified', this, result);
            return result;
          });
        }
      } else {
        // No PID to walk a tree from (process failed to spawn) — fall back
        // to the plain single-handle kill.
        this.process.kill('SIGKILL');
      }
    }

    // Reject all pending requests
    for (const [_id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeoutId);
      if (pending.abortHandler) { pending.signal?.removeEventListener('abort', pending.abortHandler); }
      pending.reject(new WorkerCrashedError(this.id));
    }
    this.pendingRequests.clear();
    this.releaseAllBackgroundExecutions();

    // Keep the worker unavailable until ChildProcess emits exit. The lifecycle
    // manager removes it and restores min capacity from that event.
    this._state = 'stopped';
    this._info.healthy = false;
  }

  private deferBackgroundExecution(requestId: string, release: () => void, ttlMs: number): void {
    const existing = this.activeBackgroundExecutions.get(requestId);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      this.completeBackgroundExecution(requestId);
    }, ttlMs);
    timer.unref?.();
    this.activeBackgroundExecutions.set(requestId, { release, timer });
  }

  private completeBackgroundExecution(requestId: string): void {
    const entry = this.activeBackgroundExecutions.get(requestId);
    if (!entry) { return; }
    clearTimeout(entry.timer);
    this.activeBackgroundExecutions.delete(requestId);
    entry.release();
  }

  private releaseAllBackgroundExecutions(): void {
    for (const [requestId] of this.activeBackgroundExecutions) {
      this.completeBackgroundExecution(requestId);
    }
  }

  private stopTransportServer(): void {
    this.transportServer?.stop();
    this.transportServer = null;
  }

  /**
   * Check if worker should be recycled.
   */
  shouldRecycle(maxRequests: number, maxUptimeMs: number): boolean {
    if (this.activeBackgroundExecutions.size > 0) {
      return false;
    }

    if (this._info.requestCount >= maxRequests) {
      return true;
    }

    const uptime = Date.now() - this._info.createdAt;
    if (uptime >= maxUptimeMs) {
      return true;
    }

    return false;
  }

  /**
   * Handle incoming message from worker process.
   */
  private handleMessage(message: WorkerMessage): void {
    switch (message.type) {
      case 'accepted': {
        const pending = this.pendingRequests.get(message.requestId);
        if (pending?.request.descriptor.hostType === 'rest') {
          this.emit('accepted', pending.request, message.result);
        }
        // Only a terminal result/error, cancellation or timeout releases the
        // execution token, the worker and its per-plugin concurrency slot.
        break;
      }
      case 'result': {
        const msg = message as ResultMessage;
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending) {
          if (msg.hasBackgroundWork) {
            pending.deferRelease?.();
          }
          pending.resolve(msg.result);
        }
        break;
      }

      case 'backgroundComplete': {
        const msg = message as BackgroundCompleteMessage;
        this.completeBackgroundExecution(msg.requestId);
        break;
      }

      case 'error': {
        const msg = message as ErrorMessage;
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending) {
          const { error: serializedError, ...envelope } = msg.error;
          pending.reject(new SerializedErrorEnvelopeError(envelope, serializedError));
        }
        break;
      }

      case 'log': {
        const msg = message as LogWorkerMessage;
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending) {
          // Tracked unconditionally (not just when a caller wired onLog) so
          // an execution-timeout error has something real to report even
          // when nothing downstream is consuming live log streaming — see
          // execute()'s timeout handler.
          const safeMessage = pending.logRedactors[msg.entry.stream].write(msg.entry.message);
          if (safeMessage) {
            const entry = { ...msg.entry, message: safeMessage, lineNo: ++pending.logLineNo };
            pending.lastActivity = { message: safeMessage, stream: msg.entry.stream, at: Date.now() };
            pending.onLog?.(entry);
          }
        }
        break;
      }

      case 'loggerLog': {
        // ctx.logger.* entries — base logger already wrote to SQLite. See ADR-0019.
        const msg = message as { type: 'loggerLog'; requestId: string; entry: LogWorkerMessage['entry'] };
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending) {
          pending.lastActivity = { message: msg.entry.message, stream: msg.entry.stream, at: Date.now() };
          pending.onLoggerLog?.(msg.entry);
        }
        break;
      }


      case 'uiPrompt': {
        const msg = message as UIPromptMessage;
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending?.onUIPrompt && this.process) {
          const proc = this.process;
          pending.onUIPrompt(msg).then((value) => {
            const result: UIPromptResultMessage = { type: 'uiPromptResult', promptId: msg.promptId, value };
            proc.send(result);
          }).catch((error: unknown) => {
            const result: UIPromptResultMessage = {
              type: 'uiPromptResult',
              promptId: msg.promptId,
              value: undefined,
              failure: normalizeExecutionFailure(error).error,
            };
            proc.send(result);
          });
        } else if (this.process) {
          const error = new InteractiveInputRequiredError(
            pending?.uiPromptHint ?? `Supply the value requested by "${msg.message}" as command or request input.`,
            `The prompt "${msg.message}" has no responder in this execution context.`,
          );
          const result: UIPromptResultMessage = {
            type: 'uiPromptResult',
            promptId: msg.promptId,
            value: undefined,
            failure: normalizeExecutionFailure(error).error,
          };
          this.process.send(result);
        }
        break;
      }

      case 'processStarted': {
        const msg = message as ProcessStartedMessage;
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) { break; }
        Promise.resolve(pending.onProcessStarted?.(msg.identity)).then(
          () => this.process?.send({ type: 'processStartedAck', requestId: msg.requestId } satisfies ProcessStartedAckMessage),
          (error: unknown) => this.process?.send({
            type: 'processStartedAck',
            requestId: msg.requestId,
            failure: error instanceof Error ? error.message : String(error),
          } satisfies ProcessStartedAckMessage),
        );
        break;
      }

      case 'healthOk': {
        // Handled in healthCheck()
        break;
      }

      case 'ready': {
        // Handled in spawn()
        break;
      }
    }
  }

  /**
   * Handle worker process exit.
   */
  private handleExit(code: number | null, signal: string | null): void {
    const wasRunning = this._state !== 'stopped' || this.process !== null;
    this._state = 'stopped';
    this._info.healthy = false;
    this.process = null;

    // Reject all pending requests
    for (const [_id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeoutId);
      if (pending.abortHandler) { pending.signal?.removeEventListener('abort', pending.abortHandler); }
      pending.reject(new WorkerCrashedError(this.id, code ?? undefined, signal ?? undefined));
    }
    this.pendingRequests.clear();
    this.releaseAllBackgroundExecutions();

    if (wasRunning) {
      this.emit('exit', this, code, signal);
    }
  }
}
