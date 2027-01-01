/**
 * Run Manager - tracks active agent runs for REST/WS API
 *
 * Uses platform cache for persistence and in-memory Map for active agents.
 * Cache stores serializable run state, Map stores live agent references.
 */

import type { IAgentRunner } from '../sdk/index.js';
import type { SessionManager } from '../core/index.js';
import type { Turn, TurnDelta } from '../contracts/index.js';
import { useCache } from '@kb-labs/sdk';
import { resolve } from 'node:path';

const CACHE_PREFIX = 'agent:run:';
const CACHE_TTL = 3600000; // 1 hour

/**
 * Run status
 */
export type RunStatus = 'pending' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped';

/**
 * Serializable run state (stored in cache)
 */
export interface RunState {
  runId: string;
  task: string;
  status: RunStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
  stopReasonCode?: string;
  errorEnvelope?: import('@kb-labs/sdk').ErrorEnvelope;
  resumable?: boolean;
  tracePersisted?: boolean;
}

/**
 * Active run with live agent (in-memory only)
 */
export interface ActiveRun extends RunState {
  agent?: IAgentRunner;
  sessionManager: SessionManager;
  sessionId?: string;
  projectRoot?: string;
  sessionScope?: string;
}

/**
 * Payload delivered to session-level listeners — the sole live-update
 * channel for a session's WS connection(s). `deltas` carries incremental
 * turn changes (see TurnDelta); `run:completed` is a terminal signal
 * carrying the finished run's outcome and, when available, the final
 * state of the assistant turn it produced.
 */
export type SessionBroadcastPayload = (
  | { kind: 'deltas'; deltas: TurnDelta[] }
  | { kind: 'queue'; pendingMessages: import('../contracts/index.js').PendingMessage[]; queueRevision: number }
  | { kind: 'started'; runId: string; userTurn: Turn }
  | { kind: 'correction'; correctionId: string; runId: string; sessionId: string; routedTo: string[]; applied: boolean; reason: string }
  | {
      kind: 'run:completed';
      runId: string;
      success: boolean;
      stopped?: boolean;
      summary: string;
      durationMs: number;
      seq: number;
      turn?: Turn;
      stopReasonCode?: string;
      errorEnvelope?: import('@kb-labs/sdk').ErrorEnvelope;
      resumable?: boolean;
      tracePersisted?: boolean;
    }) & { projectRoot?: string };

type SessionListenerCallback = (payload: SessionBroadcastPayload) => void;

/**
 * Run Manager implementation
 */
class RunManagerImpl {
  private reservations = new Set<string>();
  private corrections = new Map<string, Map<string, () => void>>();
  /** Live agents (not cacheable) */
  private activeRuns: Map<string, ActiveRun> = new Map();

  /** Session-level listeners: sessionId → Set<callback> — receive updates from ALL runs in session */
  private sessionListeners: Map<string, Set<SessionListenerCallback>> = new Map();

  /**
   * Generate unique run ID
   */
  generateRunId(): string {
    return `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  /**
   * Register a new run
   */
  async register(
    runId: string,
    task: string,
    agent: IAgentRunner | undefined,
    sessionManager: SessionManager,
    sessionId?: string,
    projectRoot?: string,
  ): Promise<ActiveRun> {
    const now = new Date().toISOString();

    const run: ActiveRun = {
      runId,
      task,
      status: 'pending',
      agent,
      sessionManager,
      sessionId,
      projectRoot,
      startedAt: now,
    };

    // Store in memory (for live agent)
    this.activeRuns.set(runId, run);

    // Store serializable state in cache
    await this.saveToCache(run);

    return run;
  }

  /**
   * Get run by ID (from memory first, then cache for state)
   */
  get(runId: string): ActiveRun | undefined {
    return this.activeRuns.get(runId);
  }

  reserveSession(projectRoot: string, sessionId: string): boolean {
    const key = JSON.stringify([resolve(projectRoot), sessionId]);
    if (this.reservations.has(key) || this.getActiveRunId(sessionId, projectRoot)) { return false; }
    this.reservations.add(key);
    return true;
  }

  releaseSession(projectRoot: string, sessionId: string): void {
    this.reservations.delete(JSON.stringify([resolve(projectRoot), sessionId]));
  }

  /** Resolve the live, stoppable run for this session in this project. */
  getActiveRunId(sessionId: string, workingDir: string): string | undefined {
    const root = resolve(workingDir);
    let found: string | undefined;
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId && (run.status === 'running' || run.status === 'stopping') && run.agent &&
          run.projectRoot && resolve(run.projectRoot) === root) {
        if (found) { return undefined; }
        found = run.runId;
      }
    }
    return found;
  }

  /**
   * Check if run exists (in memory or cache)
   */
  async exists(runId: string): Promise<boolean> {
    // Check memory first
    if (this.activeRuns.has(runId)) {
      return true;
    }
    // Fallback to cache
    const state = await this.getState(runId);
    return state !== null;
  }

  /**
   * Get run state from cache (for completed runs or cross-process access)
   */
  async getState(runId: string): Promise<RunState | null> {
    const cache = useCache();
    if (!cache) {return null;}

    return cache.get<RunState>(`${CACHE_PREFIX}${runId}`);
  }

  /**
   * Update run status
   */
  async updateStatus(runId: string, status: RunStatus, extra?: Partial<RunState>): Promise<void> {
    const run = this.activeRuns.get(runId);
    if (run) {
      run.status = status;
      if (status === 'completed' || status === 'failed' || status === 'stopped') {
        const pending = this.corrections.get(runId);
        if (pending) {
          for (const reject of pending.values()) { reject(); }
          this.corrections.delete(runId);
        }
      }
      if (extra) {
        Object.assign(run, extra);
      }
      await this.saveToCache(run);
    }
  }

  routeCorrection(runId: string, correctionId: string, message: string, publish?: (payload: SessionBroadcastPayload) => void): boolean {
    const run = this.activeRuns.get(runId);
    if (!run?.agent || !run.sessionId || run.status !== 'running') { return false; }
    const sessionId = run.sessionId;
    const routedTo = [run.agent.agentId];
    const pending = this.corrections.get(runId) ?? new Map<string, () => void>();
    this.corrections.set(runId, pending);
    const acknowledge = (applied: boolean) => {
      if (!pending.delete(correctionId)) { return; }
      const payload: SessionBroadcastPayload = {
        kind: 'correction', correctionId, runId, sessionId, routedTo, applied,
        projectRoot: run.projectRoot,
        reason: applied ? 'Applied to the next iteration' : 'Run ended before correction was applied',
      };
      if (publish) { publish(payload); } else { this.notifySessionListeners(sessionId, payload); }
    };
    pending.set(correctionId, () => acknowledge(false));
    run.agent.injectUserContext(message, () => acknowledge(true));
    return true;
  }

  broadcastQueue(sessionId: string, pendingMessages: import('../contracts/index.js').PendingMessage[], queueRevision: number, projectRoot: string): void {
    this.notifySessionListeners(sessionId, { kind: 'queue', pendingMessages, queueRevision, projectRoot });
  }

  broadcastStarted(sessionId: string, runId: string, userTurn: Turn, projectRoot: string): void {
    this.notifySessionListeners(sessionId, { kind: 'started', runId, userTurn, projectRoot });
  }

  /**
   * Save run state to cache
   */
  private async saveToCache(run: ActiveRun): Promise<void> {
    const cache = useCache();
    if (!cache) {return;}

    const state: RunState = {
      runId: run.runId,
      task: run.task,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      durationMs: run.durationMs,
      summary: run.summary,
      error: run.error,
    };

    await cache.set(`${CACHE_PREFIX}${run.runId}`, state, CACHE_TTL);
  }

  /**
   * Broadcast turn deltas to all session-level listeners. Callers MUST await
   * persistence (sessionManager.addEvent) before calling this, so listeners
   * never observe a delta whose underlying turn state isn't on disk yet —
   * that ordering is what makes gap-recovery / reconnect resume correct.
   */
  broadcastSessionDeltas(sessionId: string, deltas: TurnDelta[], projectRoot?: string): void {
    if (deltas.length === 0) { return; }
    this.notifySessionListeners(sessionId, { kind: 'deltas', deltas, projectRoot });
  }

  /**
   * Broadcast a run's terminal outcome to session-level listeners. Called
   * directly from the run's own completion handler (after `agent.execute()`
   * resolves) rather than derived reactively from an `agent:end` event —
   * the completion handler already has definitive success/summary/duration,
   * and this guarantees the message fires exactly once, deterministically.
   */
  broadcastRunCompleted(sessionId: string, payload: Omit<Extract<SessionBroadcastPayload, { kind: 'run:completed' }>, 'kind'>): void {
    this.notifySessionListeners(sessionId, { kind: 'run:completed', ...payload });
  }

  private notifySessionListeners(sessionId: string, payload: SessionBroadcastPayload): void {
    const listeners = this.sessionListeners.get(sessionId);
    if (!listeners) { return; }
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore listener errors — one bad WS connection shouldn't affect others
      }
    }
  }

  /**
   * Add a session-level listener — receives updates from ALL runs in this session.
   */
  addSessionListener(sessionId: string, callback: SessionListenerCallback): void {
    if (!this.sessionListeners.has(sessionId)) {
      this.sessionListeners.set(sessionId, new Set());
    }
    this.sessionListeners.get(sessionId)!.add(callback);
  }

  /**
   * Remove a session-level listener.
   */
  removeSessionListener(sessionId: string, callback: SessionListenerCallback): void {
    const listeners = this.sessionListeners.get(sessionId);
    if (listeners) {
      listeners.delete(callback);
      if (listeners.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    }
  }

  /**
   * List all active runs
   */
  listActive(): Array<{ runId: string; task: string; status: RunStatus; startedAt: string }> {
    return Array.from(this.activeRuns.values()).map(r => ({
      runId: r.runId,
      task: r.task,
      status: r.status,
      startedAt: r.startedAt,
    }));
  }

  /**
   * Request graceful stop of a running agent (and its child agents via propagated AbortSignal).
   * Agent finishes its current tool call then exits at the next iteration boundary.
   */
  requestStop(runId: string): boolean {
    const run = this.activeRuns.get(runId);
    if (!run || run.status !== 'running' || !run.agent) {
      return false;
    }
    run.agent.requestStop();
    return true;
  }

  /**
   * Clean up completed runs from memory (cache handles its own TTL)
   */
  cleanup(): void {
    for (const [runId, run] of this.activeRuns) {
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'stopped') {
        // Remove from memory but keep in cache
        this.activeRuns.delete(runId);
      }
    }
  }
}

/**
 * Singleton instance — stored on globalThis so all bundled modules share one instance.
 * When tsup compiles multiple entry points, each gets its own module scope,
 * so a plain `export const RunManager = new RunManagerImpl()` creates separate instances.
 * Using globalThis ensures run-handler.js and session-stream-handler.js share one RunManager.
 */
const GLOBAL_KEY = '__kb_agent_run_manager__';
if (!(globalThis as Record<string, unknown>)[GLOBAL_KEY]) {
  (globalThis as Record<string, unknown>)[GLOBAL_KEY] = new RunManagerImpl();
}
export const RunManager = (globalThis as Record<string, unknown>)[GLOBAL_KEY] as RunManagerImpl;
