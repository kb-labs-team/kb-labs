/**
 * Pull-lease execution worker for `kb-node` (`S-421.2`, `S-421.3`, `S-422.2`).
 *
 * - Claims pending tasks via `POST /hosts/<hostId>/leases/claim`.
 * - Runs the claimed task via injected `executeTask(task)`.
 * - Commits results via `POST /hosts/<hostId>/leases/<leaseId>/complete`
 *   with `{ epoch, result, s3SnapshotKey?, workspaceRevision? }`.
 * - Treats HTTP `409` as stale-epoch fencing and returns `{ status: 'fenced' }`
 *   immediately without retrying stale commits.
 * - Supports graceful drain via `startDraining()` / `isDraining()`.
 */

import { assertSecureGatewayUrl } from './enroll.js';
import type { HostLifecycleEventCode, HostLifecycleParams, LogExportPolicy } from './log-contracts.js';

export interface ClaimedLeaseTask {
  readonly leaseId: string;
  readonly taskId: string;
  readonly epoch: number;
  readonly leaseExpiresAt?: number;
  readonly namespaceId?: string;
  readonly projectId?: string;
  readonly pluginId?: string;
  readonly handlerRef?: string;
  readonly workspaceMode?: 'sticky' | 'clean-ref' | 'none';
  readonly stickyInteractive?: boolean;
  readonly payload?: unknown;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
  readonly logExportPolicy?: LogExportPolicy;
  readonly logExportPermitUntil?: number;
}

export interface LeaseTaskExecutionResult {
  readonly result: unknown;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
}

export type LeasePollOutcome =
  | { readonly status: 'idle' }
  | { readonly status: 'draining' }
  | {
      readonly status: 'completed';
      readonly taskId: string;
      readonly leaseId: string;
      readonly epoch: number;
      readonly result: unknown;
    }
  | {
      readonly status: 'fenced';
      readonly taskId: string;
      readonly leaseId: string;
      readonly epoch: number;
    };

export interface PullLeaseWorkerOptions {
  readonly gatewayUrl: string;
  readonly hostId: string;
  readonly getMachineToken: () => string;
  readonly executeTask: (
    task: ClaimedLeaseTask,
    signal?: AbortSignal,
  ) => Promise<LeaseTaskExecutionResult>;
  readonly pollIntervalMs?: number;
  readonly renewIntervalMs?: number;
  readonly completeRetryDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onOutcome?: (outcome: LeasePollOutcome) => void;
  readonly onError?: (err: Error) => void;
  readonly onLifecycleEvent?: (
    level: 'info' | 'warn' | 'error',
    eventCode: HostLifecycleEventCode,
    params?: HostLifecycleParams,
  ) => void;
  readonly onLogPermit?: (
    task: ClaimedLeaseTask,
    permit: { policy: LogExportPolicy; permitUntil: number },
  ) => void;
  readonly beforeComplete?: (task: ClaimedLeaseTask) => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RENEW_INTERVAL_MS = 20_000;
const DEFAULT_COMPLETE_RETRY_DELAY_MS = 100;
const MAX_COMPLETE_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseClaimedLease(body: unknown): ClaimedLeaseTask | null {
  const container = isRecord(body) && isRecord(body.data) ? body.data : body;
  if (!isRecord(container)) {
    throw new Error('Lease claim failed: unexpected response payload');
  }
  const rawLease = container.lease;
  if (rawLease === null || rawLease === undefined) {
    return null;
  }
  if (!isRecord(rawLease)) {
    throw new Error('Lease claim failed: invalid lease descriptor');
  }

  const { leaseId, taskId, epoch } = rawLease;
  if (typeof leaseId !== 'string' || leaseId.length === 0) {
    throw new Error('Lease claim failed: lease missing valid leaseId');
  }
  if (typeof taskId !== 'string' || taskId.length === 0) {
    throw new Error('Lease claim failed: lease missing valid taskId');
  }
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
    throw new Error('Lease claim failed: lease missing valid non-negative integer epoch');
  }

  const workspaceMode =
    rawLease.workspaceMode === 'sticky' ||
    rawLease.workspaceMode === 'clean-ref' ||
    rawLease.workspaceMode === 'none'
      ? rawLease.workspaceMode
      : undefined;

  return {
    leaseId,
    taskId,
    epoch,
    ...(typeof rawLease.leaseExpiresAt === 'number' && Number.isFinite(rawLease.leaseExpiresAt)
      ? { leaseExpiresAt: rawLease.leaseExpiresAt }
      : {}),
    ...(typeof rawLease.namespaceId === 'string' ? { namespaceId: rawLease.namespaceId } : {}),
    ...(typeof rawLease.projectId === 'string' ? { projectId: rawLease.projectId } : {}),
    ...(typeof rawLease.pluginId === 'string' ? { pluginId: rawLease.pluginId } : {}),
    ...(typeof rawLease.handlerRef === 'string' ? { handlerRef: rawLease.handlerRef } : {}),
    ...(workspaceMode !== undefined ? { workspaceMode } : {}),
    ...(typeof rawLease.stickyInteractive === 'boolean'
      ? { stickyInteractive: rawLease.stickyInteractive }
      : {}),
    ...(rawLease.payload !== undefined ? { payload: rawLease.payload } : {}),
    ...(typeof rawLease.s3SnapshotKey === 'string' ? { s3SnapshotKey: rawLease.s3SnapshotKey } : {}),
    ...(typeof rawLease.workspaceRevision === 'string'
      ? { workspaceRevision: rawLease.workspaceRevision }
      : {}),
    ...(rawLease.logExportPolicy === 'local-only' || rawLease.logExportPolicy === 'remote-allowed'
      ? { logExportPolicy: rawLease.logExportPolicy }
      : {}),
    ...(typeof rawLease.logExportPermitUntil === 'number' && Number.isFinite(rawLease.logExportPermitUntil)
      ? { logExportPermitUntil: rawLease.logExportPermitUntil }
      : {}),
  };
}

export class PullLeaseWorker {
  private readonly gatewayUrl: string;
  private readonly hostId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private draining = false;
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activePoll: Promise<LeasePollOutcome> | null = null;

  constructor(private readonly opts: PullLeaseWorkerOptions) {
    this.gatewayUrl = assertSecureGatewayUrl(opts.gatewayUrl);
    if (!opts.hostId.trim()) {
      throw new Error('PullLeaseWorker requires a non-empty hostId');
    }
    this.hostId = opts.hostId.trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /**
   * Immediately stop claiming new leases while allowing any active task to
   * finish and report its outcome.
   */
  startDraining(): void {
    this.draining = true;
    this.clearTimer();
  }

  /** Whether this worker is currently draining. */
  isDraining(): boolean {
    return this.draining;
  }

  /** Start background polling for queued leases. */
  start(): void {
    if (!this.stopped || this.draining) {
      return;
    }
    this.stopped = false;
    this.scheduleNext(0);
  }

  /** Stop background polling and wait for any in-flight poll to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    if (this.activePoll) {
      await this.activePoll.catch(() => {});
    }
  }

  /**
   * Claim at most one lease, execute it, and commit the result with its epoch.
   * Returns `{ status: 'draining' }` immediately when draining without calling claim.
   */
  async pollOnce(): Promise<LeasePollOutcome> {
    if (this.draining) {
      return { status: 'draining' };
    }

    const work = this.executeSinglePoll();
    this.activePoll = work;
    try {
      const outcome = await work;
      this.opts.onOutcome?.(outcome);
      return outcome;
    } finally {
      if (this.activePoll === work) {
        this.activePoll = null;
      }
    }
  }

  private async executeSinglePoll(): Promise<LeasePollOutcome> {
    const token = this.opts.getMachineToken();
    const encodedHostId = encodeURIComponent(this.hostId);

    const claimRes = await this.fetchImpl(`${this.gatewayUrl}/hosts/${encodedHostId}/leases/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });

    if (!claimRes.ok) {
      if (claimRes.status === 404) {
        const errText = await claimRes.text().catch(() => '');
        if (errText.includes('Execution lease queue is not enabled')) {
          return { status: 'idle' };
        }
      }
      throw new Error(`Lease claim failed: HTTP ${claimRes.status}`);
    }

    const claimBody: unknown = await claimRes.json();
    const lease = parseClaimedLease(claimBody);
    if (!lease) {
      return { status: 'idle' };
    }

    if (!lease.projectId || lease.projectId.trim().length === 0) {
      throw new Error(`Claimed lease "${lease.leaseId}" is missing required projectId`);
    }
    const projectId = lease.projectId.trim();

    this.opts.onLifecycleEvent?.('info', 'host-agent.lease_claimed', { epoch: lease.epoch });
    if (lease.logExportPolicy && typeof lease.logExportPermitUntil === 'number') {
      this.opts.onLogPermit?.(lease, {
        policy: lease.logExportPolicy,
        permitUntil: lease.logExportPermitUntil,
      });
    } else {
      this.opts.onLogPermit?.(lease, { policy: 'local-only', permitUntil: 0 });
    }

    const renewIntervalMs =
      this.opts.renewIntervalMs ??
      (typeof lease.leaseExpiresAt === 'number' && lease.leaseExpiresAt > Date.now()
        ? Math.max(1_000, Math.floor((lease.leaseExpiresAt - Date.now()) / 3))
        : DEFAULT_RENEW_INTERVAL_MS);

    const controller = new AbortController();
    let fenced = false;
    let settled = false;
    let inFlight = false;
    let currentLeaseExpiresAt = lease.leaseExpiresAt;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const timers: { renew?: ReturnType<typeof setInterval> } = {};

    const clearTimers = (): void => {
      if (timers.renew) {
        clearInterval(timers.renew);
        timers.renew = undefined;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const armDeadlineTimer = (expiresAt: number | undefined): void => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (settled || fenced || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
        return;
      }
      const remainingMs = Math.max(0, expiresAt - Date.now());
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        if (settled || fenced) {
          return;
        }
        fenced = true;
        clearTimers();
        controller.abort(new Error('Lease expired without renewal'));
      }, remainingMs);
      deadlineTimer.unref?.();
    };

    timers.renew = setInterval(() => {
      if (inFlight || fenced || settled || controller.signal.aborted) {
        return;
      }
      inFlight = true;
      void (async () => {
        try {
          const renewRes = await this.fetchImpl(
            `${this.gatewayUrl}/hosts/${encodedHostId}/leases/${encodeURIComponent(lease.leaseId)}/renew`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${this.opts.getMachineToken()}`,
              },
              body: JSON.stringify({
                epoch: lease.epoch,
                projectId,
              }),
            },
          );
          if (settled) {
            return;
          }
          if (renewRes.status === 409 || renewRes.status === 403) {
            fenced = true;
            this.opts.onLogPermit?.(lease, { policy: 'local-only', permitUntil: 0 });
            this.opts.onLifecycleEvent?.('warn', 'host-agent.lease_fenced', {
              epoch: lease.epoch,
              httpStatus: renewRes.status,
            });
            clearTimers();
            controller.abort();
          } else if (renewRes.status === 200) {
            try {
              const renewBody: unknown = await renewRes.json();
              const candidate =
                isRecord(renewBody) && isRecord(renewBody.data) ? renewBody.data : renewBody;
              if (
                isRecord(candidate) &&
                typeof candidate.leaseExpiresAt === 'number' &&
                Number.isFinite(candidate.leaseExpiresAt)
              ) {
                currentLeaseExpiresAt = candidate.leaseExpiresAt;
                armDeadlineTimer(currentLeaseExpiresAt);
              }
              if (
                isRecord(candidate) &&
                (candidate.logExportPolicy === 'local-only' ||
                  candidate.logExportPolicy === 'remote-allowed') &&
                typeof candidate.logExportPermitUntil === 'number' &&
                Number.isFinite(candidate.logExportPermitUntil)
              ) {
                this.opts.onLogPermit?.(lease, {
                  policy: candidate.logExportPolicy,
                  permitUntil: candidate.logExportPermitUntil,
                });
              }
            } catch {
              // Empty or non-JSON 200 renewal body keeps existing deadline.
            }
          } else if (!renewRes.ok) {
            this.opts.onLifecycleEvent?.('warn', 'host-agent.lease_renew_failed', {
              epoch: lease.epoch,
              httpStatus: renewRes.status,
            });
            this.opts.onError?.(new Error(`Lease renew failed: HTTP ${renewRes.status}`));
          }
        } catch (err) {
          if (!settled) {
            this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        } finally {
          inFlight = false;
        }
      })();
    }, renewIntervalMs);
    timers.renew.unref?.();
    armDeadlineTimer(currentLeaseExpiresAt);

    let execution: LeaseTaskExecutionResult;
    try {
      execution = await this.opts.executeTask(lease, controller.signal);
    } catch (err) {
      if (fenced) {
        return {
          status: 'fenced',
          taskId: lease.taskId,
          leaseId: lease.leaseId,
          epoch: lease.epoch,
        };
      }
      throw err;
    } finally {
      settled = true;
      clearTimers();
    }

    if (fenced) {
      return {
        status: 'fenced',
        taskId: lease.taskId,
        leaseId: lease.leaseId,
        epoch: lease.epoch,
      };
    }

    await this.opts.beforeComplete?.(lease).catch(() => {});

    const commitBody: Record<string, unknown> = {
      epoch: lease.epoch,
      projectId,
      result: execution.result,
      ...(execution.s3SnapshotKey !== undefined ? { s3SnapshotKey: execution.s3SnapshotKey } : {}),
      ...(execution.workspaceRevision !== undefined
        ? { workspaceRevision: execution.workspaceRevision }
        : {}),
    };

    const baseRetryDelayMs = this.opts.completeRetryDelayMs ?? DEFAULT_COMPLETE_RETRY_DELAY_MS;
    let completeRes: Response | undefined;
    let lastCompleteError: Error | undefined;

    for (let attempt = 1; attempt <= MAX_COMPLETE_ATTEMPTS; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(
          `${this.gatewayUrl}/hosts/${encodedHostId}/leases/${encodeURIComponent(lease.leaseId)}/complete`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.opts.getMachineToken()}`,
            },
            body: JSON.stringify(commitBody),
          },
        );
      } catch (err) {
        lastCompleteError = err instanceof Error ? err : new Error(String(err));
        if (attempt < MAX_COMPLETE_ATTEMPTS && baseRetryDelayMs > 0) {
          await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, baseRetryDelayMs * attempt); });
        }
        continue;
      }

      if (res.status === 409) {
        return {
          status: 'fenced',
          taskId: lease.taskId,
          leaseId: lease.leaseId,
          epoch: lease.epoch,
        };
      }

      if (res.ok) {
        completeRes = res;
        break;
      }

      if (res.status < 500) {
        throw new Error(`Lease complete failed: HTTP ${res.status}`);
      }

      lastCompleteError = new Error(`Lease complete failed: HTTP ${res.status}`);
      if (attempt < MAX_COMPLETE_ATTEMPTS && baseRetryDelayMs > 0) {
        await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, baseRetryDelayMs * attempt); });
      }
    }

    if (!completeRes) {
      throw lastCompleteError ?? new Error('Lease complete failed');
    }

    return {
      status: 'completed',
      taskId: lease.taskId,
      leaseId: lease.leaseId,
      epoch: lease.epoch,
      result: execution.result,
    };
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || this.draining) {
      return;
    }
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (this.stopped || this.draining) {
        return;
      }
      try {
        const outcome = await this.pollOnce();
        if (outcome.status === 'draining') {
          return;
        }
        this.scheduleNext(outcome.status === 'idle' ? this.pollIntervalMs : 0);
      } catch (err) {
        this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        this.scheduleNext(this.pollIntervalMs);
      }
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
