/**
 * Durable pull-lease execution queue with monotonic epoch fencing,
 * sticky interactive affinity, host draining failover, lease expiry,
 * project-assignment fencing, and admin node onboarding bundle builder
 * (`S-421`, `S-422`).
 */

import { randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';

const TASKS_COLLECTION = 'execution_lease_tasks';
const PROJECT_STATE_COLLECTION = 'execution_lease_project_state';
const DRAINING_HOSTS_COLLECTION = 'execution_lease_draining_hosts';
const LEASE_HISTORY_COLLECTION = 'execution_lease_history';

export const DEFAULT_LEASE_DURATION_MS = 60_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

export type ExecutionLeaseTaskStatus = 'queued' | 'leased' | 'completed' | 'failed';

export type ExecutionWorkspaceMode = 'sticky' | 'clean-ref' | 'none';

export interface AdminNodeOnboardingBundleInput {
  readonly gatewayPublicUrl: string;
  readonly namespaceId: string;
  readonly docsUrl?: string;
  readonly locale?: 'en' | 'ru';
}

export interface AdminNodeOnboardingBundle {
  readonly tokenEnvSnippet: string;
  readonly enrollCommand: string;
  readonly agentPrompt: string;
  readonly docsUrl: string;
}

/**
 * Build operator copy-paste instructions for enrolling a new execution node.
 *
 * Security invariant: `enrollCommand` and `agentPrompt` reference `$KB_ENROLL_TOKEN`
 * strictly from the operator's shell environment and NEVER embed raw `kbl_enroll_*`
 * tokens or fake `--token` CLI flag phrasing.
 */
export function buildAdminNodeOnboardingBundle(
  input: AdminNodeOnboardingBundleInput,
): AdminNodeOnboardingBundle {
  const gatewayUrl = input.gatewayPublicUrl.trim().replace(/\/+$/, '');
  const namespaceId = input.namespaceId.trim();
  const docsUrl = (input.docsUrl?.trim() || `${gatewayUrl}/docs/nodes/enroll`).replace(/\/+$/, '');

  const ru = input.locale === 'ru';
  const tokenEnvSnippet = ru
    ? 'export KB_ENROLL_TOKEN="<вставьте-одноразовый-токен>"'
    : 'export KB_ENROLL_TOKEN="<paste-single-use-token>"';
  const enrollCommand = `KB_ENROLL_TOKEN="$KB_ENROLL_TOKEN" kb-host-agent enroll --gateway-url "${gatewayUrl}" --namespace "${namespaceId}" --workspace "$HOME/.kb/workspaces" --host-type local --connect`;
  const agentPrompt = ru
    ? [
        `Зарегистрируй и подключи этот хост как вычислительную ноду KB Labs для пространства имён "${namespaceId}".`,
        `При необходимости сверься с руководством: ${docsUrl}.`,
        'НЕ проси вставлять токен подключения в чат и НЕ передавай его флагом в аргументах CLI. Считай KB_ENROLL_TOKEN строго из переменной окружения оболочки ($KB_ENROLL_TOKEN).',
        `Выбери доступную для записи директорию рабочих пространств (/srv/kb-node/workspaces на Linux VPS или $HOME/.kb/workspaces на macOS/рабочей станции) и выполни: kb-host-agent enroll --gateway-url "${gatewayUrl}" --namespace "${namespaceId}" --workspace "/srv/kb-node/workspaces" --connect (для личной рабочей станции добавь --host-type local).`,
        `Если используешь прямой HTTP API, отправь POST ${gatewayUrl}/hosts/register с заголовком Authorization: Bearer $KB_ENROLL_TOKEN, сохрани credentials с правами 0600 и запусти kb-host-agent start.`,
        'Убедись, что нода подключилась по исходящему WSS и отображается в статусе «Онлайн» с аппаратным паспортом.',
      ].join('\n')
    : [
        `Enroll and connect this host as a KB Labs execution node for namespace "${namespaceId}".`,
        `Read the setup guide at ${docsUrl} if needed.`,
        'Do NOT ask me to paste the enrollment token into chat or pass it as a CLI flag. Read KB_ENROLL_TOKEN strictly from the shell environment ($KB_ENROLL_TOKEN).',
        `Choose a writable workspace directory (/srv/kb-node/workspaces on Linux VPS or $HOME/.kb/workspaces on macOS/workstation) and run: kb-host-agent enroll --gateway-url "${gatewayUrl}" --namespace "${namespaceId}" --workspace "/srv/kb-node/workspaces" --connect (add --host-type local for a personal workstation).`,
        `If enrolling via HTTP API directly, POST ${gatewayUrl}/hosts/register with Authorization: Bearer $KB_ENROLL_TOKEN, save credentials with mode 0600, and run kb-host-agent start.`,
        'Verify the node connects outbound over WSS and reports status "online" with its hardware passport.',
      ].join('\n');

  return {
    tokenEnvSnippet,
    enrollCommand,
    agentPrompt,
    docsUrl,
  };
}

export class StaleLeaseEpochError extends Error {
  public readonly code = 'STALE_LEASE_EPOCH' as const;
  public readonly leaseId: string;
  public readonly expectedEpoch: number;
  public readonly receivedEpoch: number;

  constructor(
    leaseId: string,
    expectedEpoch: number,
    receivedEpoch: number,
    message?: string,
  ) {
    super(
      message ??
        `Stale lease epoch for lease "${leaseId}": expected epoch ${expectedEpoch}, received ${receivedEpoch}`,
    );
    this.name = 'StaleLeaseEpochError';
    this.leaseId = leaseId;
    this.expectedEpoch = expectedEpoch;
    this.receivedEpoch = receivedEpoch;
  }
}

export type LeaseOwnershipMismatchReason =
  | 'namespace_mismatch'
  | 'project_mismatch'
  | 'host_mismatch';

export class LeaseOwnershipError extends Error {
  public readonly code = 'LEASE_OWNERSHIP_MISMATCH' as const;
  public readonly leaseId: string;
  public readonly reason: LeaseOwnershipMismatchReason;

  constructor(
    leaseId: string,
    reason: LeaseOwnershipMismatchReason,
    message?: string,
  ) {
    super(message ?? `Lease ownership mismatch for lease "${leaseId}": ${reason}`);
    this.name = 'LeaseOwnershipError';
    this.leaseId = leaseId;
    this.reason = reason;
  }
}

export interface ExecutionLeaseTask {
  readonly taskId: string;
  readonly namespaceId: string;
  readonly projectId: string;
  readonly pluginId: string;
  readonly handlerRef: string;
  readonly workspaceMode: ExecutionWorkspaceMode;
  readonly stickyInteractive: boolean;
  readonly payload: unknown;
  readonly status: ExecutionLeaseTaskStatus;
  readonly epoch: number;
  readonly attempts?: number;
  readonly maxAttempts?: number;
  readonly leaseId?: string;
  readonly assignedHostId?: string;
  readonly leasedAt?: number;
  readonly leaseExpiresAt?: number;
  readonly completedAt?: number;
  readonly failureReason?: string;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
  readonly result?: unknown;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface EnqueueLeaseTaskInput {
  readonly taskId?: string;
  readonly namespaceId: string;
  readonly projectId: string;
  readonly pluginId: string;
  readonly handlerRef: string;
  readonly workspaceMode?: ExecutionWorkspaceMode;
  readonly stickyInteractive?: boolean;
  readonly payload?: unknown;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
  readonly maxAttempts?: number;
}

export interface ClaimNextForHostInput {
  readonly namespaceId: string;
  readonly hostId: string;
  readonly assignedProjectIds: readonly string[];
  readonly isDraining?: boolean;
  readonly drainingAt?: number;
  readonly leaseDurationMs?: number;
  readonly resolveClaimContext?: () => Promise<{
    assignedProjectIds: readonly string[];
    isDraining: boolean;
    drainingAt?: number;
  } | null>;
  readonly authorizeClaim?: (
    task: ExecutionLeaseTask,
  ) => Promise<
    | { allow: true; payload?: Record<string, unknown> }
    | { allow: false; reason: string }
  >;
}

export interface RenewLeaseInput {
  readonly leaseId: string;
  readonly epoch: number;
  readonly namespaceId: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly durationMs?: number;
  readonly nowMs?: number;
}

export interface WaitForTaskCompletionOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ClaimedLeaseTask extends ExecutionLeaseTask {
  readonly status: 'leased';
  readonly leaseId: string;
  readonly assignedHostId: string;
  readonly leaseExpiresAt: number;
  readonly attempts: number;
}

export interface CommitLeaseResultInput {
  readonly namespaceId: string;
  readonly projectId: string;
  readonly hostId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly nowMs?: number;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
  readonly result: unknown;
}

export interface ProjectSnapshotRef {
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
}

export interface DrainHostInput {
  readonly namespaceId: string;
  readonly hostId: string;
  readonly s3SnapshotKey?: string;
  readonly workspaceRevision?: string;
  readonly projectSnapshots?: Readonly<Record<string, ProjectSnapshotRef>>;
}

export interface DrainHostResult {
  readonly draining: true;
  readonly requeuedTaskIds: string[];
  readonly releasedProjectIds: string[];
}

export interface FenceRemovedProjectsResult {
  readonly requeuedTaskIds: string[];
  readonly releasedProjectIds: string[];
}

export interface ExpireStaleLeasesResult {
  readonly requeuedTaskIds: string[];
  readonly failedTaskIds: string[];
}

export interface ListLeaseTasksFilter {
  readonly namespaceId?: string;
  readonly projectId?: string;
  readonly status?: ExecutionLeaseTaskStatus;
  readonly assignedHostId?: string;
}

export interface ExecutionLeaseQueueOptions {
  readonly docs?: IDocumentDatabase;
  readonly now?: () => number;
  readonly defaultLeaseDurationMs?: number;
  readonly defaultMaxAttempts?: number;
}

interface ProjectStateRecord {
  namespaceId: string;
  projectId: string;
  stickyHostId?: string;
  s3SnapshotKey?: string;
  workspaceRevision?: string;
  cleanSourceSnapshotKey?: string;
  cleanSourceRevision?: string;
  confirmedEpoch?: number;
  maxEpoch: number;
}

interface TaskDoc extends BaseDocument {
  taskId: string;
  namespaceId: string;
  projectId: string;
  pluginId: string;
  handlerRef: string;
  workspaceMode: ExecutionWorkspaceMode;
  stickyInteractive: boolean;
  payload: unknown;
  status: ExecutionLeaseTaskStatus;
  epoch: number;
  attempts?: number;
  maxAttempts?: number;
  leaseId?: string;
  assignedHostId?: string;
  leasedAt?: number;
  leaseExpiresAt?: number;
  completedAt?: number;
  failureReason?: string;
  s3SnapshotKey?: string;
  workspaceRevision?: string;
  result?: unknown;
  taskCreatedAt: number;
  taskUpdatedAt: number;
}

interface ProjectStateDoc extends BaseDocument {
  key: string;
  namespaceId: string;
  projectId: string;
  stickyHostId?: string;
  s3SnapshotKey?: string;
  workspaceRevision?: string;
  cleanSourceSnapshotKey?: string;
  cleanSourceRevision?: string;
  confirmedEpoch?: number;
  maxEpoch: number;
}

interface DrainingHostDoc extends BaseDocument {
  key: string;
  namespaceId: string;
  hostId: string;
}

interface LeaseHistoryDoc extends BaseDocument {
  leaseId: string;
  taskId: string;
}

const projectKey = (namespaceId: string, projectId: string): string =>
  `${namespaceId}::${projectId}`;

const hostKey = (namespaceId: string, hostId: string): string =>
  `${namespaceId}::${hostId}`;

function normalizeProjectIds(ids: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string') {
      const trimmed = id.trim();
      if (trimmed !== '') {
        out.add(trimmed);
      }
    }
  }
  return out;
}

function assertPositiveMs(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive finite number`);
  }
  return value;
}

function assertPositiveInteger(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be a positive integer`);
  }
  return value;
}

function docToTask(doc: TaskDoc): ExecutionLeaseTask {
  return {
    taskId: doc.taskId,
    namespaceId: doc.namespaceId,
    projectId: doc.projectId,
    pluginId: doc.pluginId,
    handlerRef: doc.handlerRef,
    workspaceMode: doc.workspaceMode,
    stickyInteractive: doc.stickyInteractive,
    payload: doc.payload,
    status: doc.status,
    epoch: doc.epoch,
    ...(doc.attempts !== undefined ? { attempts: doc.attempts } : {}),
    ...(doc.maxAttempts !== undefined ? { maxAttempts: doc.maxAttempts } : {}),
    ...(doc.leaseId !== undefined ? { leaseId: doc.leaseId } : {}),
    ...(doc.assignedHostId !== undefined ? { assignedHostId: doc.assignedHostId } : {}),
    ...(doc.leasedAt !== undefined ? { leasedAt: doc.leasedAt } : {}),
    ...(doc.leaseExpiresAt !== undefined ? { leaseExpiresAt: doc.leaseExpiresAt } : {}),
    ...(doc.completedAt !== undefined ? { completedAt: doc.completedAt } : {}),
    ...(doc.failureReason !== undefined ? { failureReason: doc.failureReason } : {}),
    ...(doc.s3SnapshotKey !== undefined ? { s3SnapshotKey: doc.s3SnapshotKey } : {}),
    ...(doc.workspaceRevision !== undefined ? { workspaceRevision: doc.workspaceRevision } : {}),
    ...(doc.result !== undefined ? { result: doc.result } : {}),
    createdAt: doc.taskCreatedAt,
    updatedAt: doc.taskUpdatedAt,
  };
}

function docToProjectState(doc: ProjectStateDoc): ProjectStateRecord {
  return {
    namespaceId: doc.namespaceId,
    projectId: doc.projectId,
    ...(doc.stickyHostId !== undefined ? { stickyHostId: doc.stickyHostId } : {}),
    ...(doc.s3SnapshotKey !== undefined ? { s3SnapshotKey: doc.s3SnapshotKey } : {}),
    ...(doc.workspaceRevision !== undefined ? { workspaceRevision: doc.workspaceRevision } : {}),
    ...(doc.cleanSourceSnapshotKey !== undefined
      ? { cleanSourceSnapshotKey: doc.cleanSourceSnapshotKey }
      : {}),
    ...(doc.cleanSourceRevision !== undefined
      ? { cleanSourceRevision: doc.cleanSourceRevision }
      : {}),
    ...(doc.confirmedEpoch !== undefined ? { confirmedEpoch: doc.confirmedEpoch } : {}),
    maxEpoch: doc.maxEpoch,
  };
}

export class ExecutionLeaseQueue {
  private readonly docs?: IDocumentDatabase;
  private readonly now: () => number;
  private readonly defaultLeaseDurationMs: number;
  private readonly defaultMaxAttempts: number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();
  private readonly completionWaiters = new Map<
    string,
    Set<(task: ExecutionLeaseTask) => void>
  >();

  // In-memory backing store used when no IDocumentDatabase is provided.
  private readonly memTasks = new Map<string, ExecutionLeaseTask>();
  private readonly memProjects = new Map<string, ProjectStateRecord>();
  private readonly memDraining = new Set<string>();
  private readonly memLeaseHistory = new Map<string, string>();

  constructor(options: ExecutionLeaseQueueOptions = {}) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
    this.defaultLeaseDurationMs = assertPositiveMs(
      options.defaultLeaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
      'defaultLeaseDurationMs',
    );
    this.defaultMaxAttempts = assertPositiveInteger(
      options.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      'defaultMaxAttempts',
    );
  }

  /** Serialize state mutations so concurrent claimers, commits, drains, and sweeps never race. */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureSchema(): Promise<void> {
    if (!this.docs) {
      return;
    }
    if (!this.initialised) {
      this.initialised = (async () => {
        await this.docs!.ensureCollection(TASKS_COLLECTION, {
          indexes: [
            { path: 'taskId', unique: true },
            { path: ['namespaceId', 'status'] },
            { path: ['namespaceId', 'projectId'] },
            { path: 'leaseId' },
          ],
        });
        await this.docs!.ensureCollection(PROJECT_STATE_COLLECTION, {
          indexes: [
            { path: 'key', unique: true },
            { path: 'namespaceId' },
          ],
        });
        await this.docs!.ensureCollection(DRAINING_HOSTS_COLLECTION, {
          indexes: [
            { path: 'key', unique: true },
            { path: 'namespaceId' },
          ],
        });
        await this.docs!.ensureCollection(LEASE_HISTORY_COLLECTION, {
          indexes: [{ path: 'leaseId', unique: true }],
        });
      })();
    }
    await this.initialised;
  }

  private async saveTask(task: ExecutionLeaseTask): Promise<void> {
    if (!this.docs) {
      this.memTasks.set(task.taskId, task);
      return;
    }
    const $set: Record<string, unknown> = {
      taskId: task.taskId,
      namespaceId: task.namespaceId,
      projectId: task.projectId,
      pluginId: task.pluginId,
      handlerRef: task.handlerRef,
      workspaceMode: task.workspaceMode,
      stickyInteractive: task.stickyInteractive,
      payload: task.payload,
      status: task.status,
      epoch: task.epoch,
      taskCreatedAt: task.createdAt,
      taskUpdatedAt: task.updatedAt,
    };
    const $unset: Record<string, 1> = {};

    const optionalFields: Array<[keyof ExecutionLeaseTask, unknown]> = [
      ['attempts', task.attempts],
      ['maxAttempts', task.maxAttempts],
      ['leaseId', task.leaseId],
      ['assignedHostId', task.assignedHostId],
      ['leasedAt', task.leasedAt],
      ['leaseExpiresAt', task.leaseExpiresAt],
      ['completedAt', task.completedAt],
      ['failureReason', task.failureReason],
      ['s3SnapshotKey', task.s3SnapshotKey],
      ['workspaceRevision', task.workspaceRevision],
      ['result', task.result],
    ];
    for (const [key, value] of optionalFields) {
      if (value !== undefined) {
        $set[key] = value;
      } else {
        $unset[key] = 1;
      }
    }

    await this.docs.updateOne<TaskDoc>(
      TASKS_COLLECTION,
      { taskId: { $eq: task.taskId } },
      {
        $set: $set as Partial<TaskDoc>,
        ...(Object.keys($unset).length > 0 ? { $unset: $unset as Partial<Record<keyof TaskDoc, 1>> } : {}),
      },
      { upsert: true },
    );
  }

  private async getProjectState(
    namespaceId: string,
    projectId: string,
  ): Promise<ProjectStateRecord> {
    const key = projectKey(namespaceId, projectId);
    if (!this.docs) {
      return (
        this.memProjects.get(key) ?? {
          namespaceId,
          projectId,
          maxEpoch: 0,
        }
      );
    }
    const [doc] = await this.docs.find<ProjectStateDoc>(
      PROJECT_STATE_COLLECTION,
      { key: { $eq: key } },
      { limit: 1 },
    );
    return doc ? docToProjectState(doc) : { namespaceId, projectId, maxEpoch: 0 };
  }

  private async listProjectStates(namespaceId: string): Promise<ProjectStateRecord[]> {
    if (!this.docs) {
      return [...this.memProjects.values()].filter((p) => p.namespaceId === namespaceId);
    }
    const docs = await this.docs.find<ProjectStateDoc>(PROJECT_STATE_COLLECTION, {
      namespaceId: { $eq: namespaceId },
    });
    return docs.map(docToProjectState);
  }

  private async saveProjectState(state: ProjectStateRecord): Promise<void> {
    const key = projectKey(state.namespaceId, state.projectId);
    if (!this.docs) {
      this.memProjects.set(key, state);
      return;
    }
    const $set: Record<string, unknown> = {
      key,
      namespaceId: state.namespaceId,
      projectId: state.projectId,
      maxEpoch: state.maxEpoch,
    };
    const $unset: Record<string, 1> = {};

    const optionalFields: Array<[keyof ProjectStateRecord, unknown]> = [
      ['stickyHostId', state.stickyHostId],
      ['s3SnapshotKey', state.s3SnapshotKey],
      ['workspaceRevision', state.workspaceRevision],
      ['cleanSourceSnapshotKey', state.cleanSourceSnapshotKey],
      ['cleanSourceRevision', state.cleanSourceRevision],
      ['confirmedEpoch', state.confirmedEpoch],
    ];
    for (const [field, value] of optionalFields) {
      if (value !== undefined) {
        $set[field] = value;
      } else {
        $unset[field] = 1;
      }
    }

    await this.docs.updateOne<ProjectStateDoc>(
      PROJECT_STATE_COLLECTION,
      { key: { $eq: key } },
      {
        $set: $set as Partial<ProjectStateDoc>,
        ...(Object.keys($unset).length > 0
          ? { $unset: $unset as Partial<Record<keyof ProjectStateDoc, 1>> }
          : {}),
      },
      { upsert: true },
    );
  }

  private async isHostDrainingInQueue(namespaceId: string, hostId: string): Promise<boolean> {
    const key = hostKey(namespaceId, hostId);
    if (!this.docs) {
      return this.memDraining.has(key);
    }
    const [doc] = await this.docs.find<DrainingHostDoc>(
      DRAINING_HOSTS_COLLECTION,
      { key: { $eq: key } },
      { limit: 1 },
    );
    return Boolean(doc);
  }

  private async markHostDraining(namespaceId: string, hostId: string): Promise<void> {
    const key = hostKey(namespaceId, hostId);
    if (!this.docs) {
      this.memDraining.add(key);
      return;
    }
    await this.docs.updateOne<DrainingHostDoc>(
      DRAINING_HOSTS_COLLECTION,
      { key: { $eq: key } },
      { $set: { key, namespaceId, hostId } },
      { upsert: true },
    );
  }

  private async recordLeaseHistory(leaseId: string, taskId: string): Promise<void> {
    if (!this.docs) {
      this.memLeaseHistory.set(leaseId, taskId);
      return;
    }
    await this.docs.updateOne<LeaseHistoryDoc>(
      LEASE_HISTORY_COLLECTION,
      { leaseId: { $eq: leaseId } },
      { $set: { leaseId, taskId } },
      { upsert: true },
    );
  }

  private async resolveTaskIdByLeaseId(leaseId: string): Promise<string | undefined> {
    if (!this.docs) {
      return this.memLeaseHistory.get(leaseId);
    }
    const [doc] = await this.docs.find<LeaseHistoryDoc>(
      LEASE_HISTORY_COLLECTION,
      { leaseId: { $eq: leaseId } },
      { limit: 1 },
    );
    return doc?.taskId;
  }

  private async getTaskInternal(taskId: string): Promise<ExecutionLeaseTask | null> {
    if (!this.docs) {
      return this.memTasks.get(taskId) ?? null;
    }
    const [doc] = await this.docs.find<TaskDoc>(
      TASKS_COLLECTION,
      { taskId: { $eq: taskId } },
      { limit: 1 },
    );
    return doc ? docToTask(doc) : null;
  }

  private async listTasksInternal(
    filter: ListLeaseTasksFilter = {},
  ): Promise<ExecutionLeaseTask[]> {
    if (!this.docs) {
      return [...this.memTasks.values()].filter((task) => {
        if (filter.namespaceId !== undefined && task.namespaceId !== filter.namespaceId) {
          return false;
        }
        if (filter.projectId !== undefined && task.projectId !== filter.projectId) {
          return false;
        }
        if (filter.status !== undefined && task.status !== filter.status) {
          return false;
        }
        if (
          filter.assignedHostId !== undefined &&
          task.assignedHostId !== filter.assignedHostId
        ) {
          return false;
        }
        return true;
      });
    }

    const clauses: Record<string, unknown>[] = [];
    if (filter.namespaceId !== undefined) {
      clauses.push({ namespaceId: { $eq: filter.namespaceId } });
    }
    if (filter.projectId !== undefined) {
      clauses.push({ projectId: { $eq: filter.projectId } });
    }
    if (filter.status !== undefined) {
      clauses.push({ status: { $eq: filter.status } });
    }
    if (filter.assignedHostId !== undefined) {
      clauses.push({ assignedHostId: { $eq: filter.assignedHostId } });
    }

    const docFilter =
      clauses.length === 0
        ? {}
        : clauses.length === 1
          ? clauses[0]!
          : { $and: clauses };

    const docs = await this.docs.find<TaskDoc>(TASKS_COLLECTION, docFilter);
    return docs.map(docToTask);
  }

  /**
   * Publish an immutable clean source baseline snapshot for a project (`P1-9`).
   * Used by `clean-ref` tasks (`workflow`, `cron`, `webhook`) and never
   * overwritten by interactive `sticky` session commits or drains.
   */
  async setProjectCleanSource(
    namespaceId: string,
    projectId: string,
    ref: { s3SnapshotKey: string; workspaceRevision: string },
  ): Promise<void> {
    const ns = namespaceId.trim();
    const proj = projectId.trim();
    const key = ref.s3SnapshotKey.trim();
    const rev = ref.workspaceRevision.trim();
    if (!ns || !proj || !key || !rev) {
      throw new Error(
        'setProjectCleanSource requires non-empty namespaceId, projectId, s3SnapshotKey, and workspaceRevision.',
      );
    }
    return this.withLock(async () => {
      await this.ensureSchema();
      const current = await this.getProjectState(ns, proj);
      await this.saveProjectState({
        ...current,
        cleanSourceSnapshotKey: key,
        cleanSourceRevision: rev,
      });
    });
  }

  /** Retrieve the project's immutable clean source baseline snapshot, if registered. */
  async getProjectCleanSource(
    namespaceId: string,
    projectId: string,
  ): Promise<{ s3SnapshotKey: string; workspaceRevision: string } | null> {
    await this.ensureSchema();
    const state = await this.getProjectState(namespaceId.trim(), projectId.trim());
    if (state.cleanSourceSnapshotKey && state.cleanSourceRevision) {
      return {
        s3SnapshotKey: state.cleanSourceSnapshotKey,
        workspaceRevision: state.cleanSourceRevision,
      };
    }
    return null;
  }

  async enqueue(input: EnqueueLeaseTaskInput): Promise<ExecutionLeaseTask> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const ts = this.now();
      const stickyInteractive = input.stickyInteractive ?? input.workspaceMode === 'sticky';
      const workspaceMode: ExecutionWorkspaceMode =
        input.workspaceMode ?? (stickyInteractive ? 'sticky' : 'clean-ref');
      const maxAttempts = assertPositiveInteger(
        input.maxAttempts ?? this.defaultMaxAttempts,
        'maxAttempts',
      );

      let s3SnapshotKey = input.s3SnapshotKey;
      let workspaceRevision = input.workspaceRevision;
      if (
        workspaceMode === 'clean-ref' &&
        s3SnapshotKey === undefined &&
        workspaceRevision === undefined
      ) {
        const projectState = await this.getProjectState(input.namespaceId, input.projectId);
        if (projectState.cleanSourceSnapshotKey && projectState.cleanSourceRevision) {
          s3SnapshotKey = projectState.cleanSourceSnapshotKey;
          workspaceRevision = projectState.cleanSourceRevision;
        }
      }

      const task: ExecutionLeaseTask = {
        taskId: input.taskId ?? randomUUID(),
        namespaceId: input.namespaceId,
        projectId: input.projectId,
        pluginId: input.pluginId,
        handlerRef: input.handlerRef,
        workspaceMode,
        stickyInteractive,
        payload: input.payload,
        status: 'queued',
        epoch: 0,
        attempts: 0,
        maxAttempts,
        ...(s3SnapshotKey !== undefined ? { s3SnapshotKey } : {}),
        ...(workspaceRevision !== undefined ? { workspaceRevision } : {}),
        createdAt: ts,
        updatedAt: ts,
      };

      await this.saveTask(task);
      return task;
    });
  }

  private notifyCompletionWaiters(task: ExecutionLeaseTask): void {
    if (task.status !== 'completed' && task.status !== 'failed') {
      return;
    }
    const waiters = this.completionWaiters.get(task.taskId);
    if (!waiters || waiters.size === 0) {
      return;
    }
    this.completionWaiters.delete(task.taskId);
    for (const waiter of waiters) {
      waiter(task);
    }
  }

  async claimNextForHost(input: ClaimNextForHostInput): Promise<ClaimedLeaseTask | null> {
    return this.withLock(async () => {
      await this.ensureSchema();
      let effectiveAssignedProjectIds = input.assignedProjectIds;
      if (input.resolveClaimContext) {
        const ctx = await input.resolveClaimContext();
        if (!ctx || ctx.isDraining || ctx.drainingAt !== undefined) {
          return null;
        }
        effectiveAssignedProjectIds = ctx.assignedProjectIds;
      } else if (input.isDraining === true || input.drainingAt !== undefined) {
        return null;
      }
      if (await this.isHostDrainingInQueue(input.namespaceId, input.hostId)) {
        return null;
      }

      const assigned = normalizeProjectIds(effectiveAssignedProjectIds);
      if (assigned.size === 0) {
        return null;
      }

      const leaseDurationMs = assertPositiveMs(
        input.leaseDurationMs ?? this.defaultLeaseDurationMs,
        'leaseDurationMs',
      );

      const queued = await this.listTasksInternal({
        namespaceId: input.namespaceId,
        status: 'queued',
      });
      queued.sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId));

      for (const candidate of queued) {
        if (!assigned.has(candidate.projectId)) {
          continue;
        }

        const projectState = await this.getProjectState(candidate.namespaceId, candidate.projectId);

        if (candidate.stickyInteractive) {
          const pinnedHost = projectState.stickyHostId;
          if (
            pinnedHost !== undefined &&
            pinnedHost !== input.hostId &&
            !(await this.isHostDrainingInQueue(candidate.namespaceId, pinnedHost))
          ) {
            // Honor sticky interactive affinity while the pinned node is healthy.
            continue;
          }
        }

        let candidatePayload = candidate.payload;
        if (input.authorizeClaim) {
          const decision = await input.authorizeClaim(candidate);
          if (!decision.allow) {
            const failTs = this.now();
            const failed: ExecutionLeaseTask = {
              ...candidate,
              status: 'failed',
              failureReason: decision.reason,
              result: { ok: false, error: decision.reason },
              updatedAt: failTs,
            };
            await this.saveTask(failed);
            this.notifyCompletionWaiters(failed);
            continue;
          }
          if (decision.payload !== undefined) {
            candidatePayload = decision.payload;
          }
        }

        if (this.docs) {
          // Execute conditional CAS claim inside a transaction so losing replicas never mutate
          // lease history or project state (`P2-1`).
          const txResult = await this.docs.transaction<
            | { kind: 'claimed'; task: ClaimedLeaseTask }
            | { kind: 'draining' }
            | { kind: 'skip' }
          >(async (tx) => {
            const [txDrainingHost] = await tx.find<DrainingHostDoc>(
              DRAINING_HOSTS_COLLECTION,
              { key: { $eq: hostKey(candidate.namespaceId, input.hostId) } },
              { limit: 1 },
            );
            if (txDrainingHost) {
              return { kind: 'draining' };
            }

            const projKey = projectKey(candidate.namespaceId, candidate.projectId);
            const [txProjectStateDoc] = await tx.find<ProjectStateDoc>(
              PROJECT_STATE_COLLECTION,
              { key: { $eq: projKey } },
              { limit: 1 },
            );
            const txProjectState: ProjectStateRecord = txProjectStateDoc
              ? docToProjectState(txProjectStateDoc)
              : {
                  namespaceId: candidate.namespaceId,
                  projectId: candidate.projectId,
                  maxEpoch: 0,
                };

            if (candidate.stickyInteractive) {
              const pinnedHost = txProjectState.stickyHostId;
              if (pinnedHost !== undefined && pinnedHost !== input.hostId) {
                const [pinnedDraining] = await tx.find<DrainingHostDoc>(
                  DRAINING_HOSTS_COLLECTION,
                  { key: { $eq: hostKey(candidate.namespaceId, pinnedHost) } },
                  { limit: 1 },
                );
                if (!pinnedDraining) {
                  return { kind: 'skip' };
                }
              }
            }

            const txNextEpoch = Math.max(candidate.epoch, txProjectState.maxEpoch) + 1;
            const txLeaseId = randomUUID();
            const txTs = this.now();
            const txAttempts = (candidate.attempts ?? 0) + 1;
            const txLeaseExpiresAt = txTs + leaseDurationMs;

            // Clean-ref tasks bind strictly to immutable cleanSource baseline, NEVER dirty interactive snapshots.
            const txSnapshotKey = candidate.stickyInteractive
              ? (txProjectState.s3SnapshotKey ?? candidate.s3SnapshotKey)
              : candidate.workspaceMode === 'clean-ref'
                ? (candidate.s3SnapshotKey ?? txProjectState.cleanSourceSnapshotKey)
                : undefined;
            const txWorkspaceRevision = candidate.stickyInteractive
              ? (txProjectState.workspaceRevision ?? candidate.workspaceRevision)
              : candidate.workspaceMode === 'clean-ref'
                ? (candidate.workspaceRevision ?? txProjectState.cleanSourceRevision)
                : undefined;

            const txClaimed: ClaimedLeaseTask = {
              ...candidate,
              payload: candidatePayload,
              status: 'leased',
              epoch: txNextEpoch,
              attempts: txAttempts,
              maxAttempts: candidate.maxAttempts ?? this.defaultMaxAttempts,
              leaseId: txLeaseId,
              assignedHostId: input.hostId,
              leasedAt: txTs,
              leaseExpiresAt: txLeaseExpiresAt,
              ...(txSnapshotKey !== undefined ? { s3SnapshotKey: txSnapshotKey } : {}),
              ...(txWorkspaceRevision !== undefined ? { workspaceRevision: txWorkspaceRevision } : {}),
              updatedAt: txTs,
            };

            // Conditional CAS claim MUST succeed BEFORE mutating lease history or project state.
            const casUpdated = await tx.updateOne<TaskDoc>(
              TASKS_COLLECTION,
              {
                taskId: { $eq: candidate.taskId },
                status: { $eq: 'queued' },
                epoch: { $eq: candidate.epoch },
              },
              {
                $set: {
                  taskId: txClaimed.taskId,
                  namespaceId: txClaimed.namespaceId,
                  projectId: txClaimed.projectId,
                  pluginId: txClaimed.pluginId,
                  handlerRef: txClaimed.handlerRef,
                  workspaceMode: txClaimed.workspaceMode,
                  stickyInteractive: txClaimed.stickyInteractive,
                  payload: txClaimed.payload,
                  status: txClaimed.status,
                  epoch: txClaimed.epoch,
                  attempts: txClaimed.attempts,
                  maxAttempts: txClaimed.maxAttempts,
                  leaseId: txClaimed.leaseId,
                  assignedHostId: txClaimed.assignedHostId,
                  leasedAt: txClaimed.leasedAt,
                  leaseExpiresAt: txClaimed.leaseExpiresAt,
                  ...(txClaimed.s3SnapshotKey !== undefined ? { s3SnapshotKey: txClaimed.s3SnapshotKey } : {}),
                  ...(txClaimed.workspaceRevision !== undefined
                    ? { workspaceRevision: txClaimed.workspaceRevision }
                    : {}),
                  taskCreatedAt: txClaimed.createdAt,
                  taskUpdatedAt: txClaimed.updatedAt,
                } as Partial<TaskDoc>,
              },
              { upsert: false },
            );
            if (!casUpdated) {
              return { kind: 'skip' };
            }

            await tx.updateOne<LeaseHistoryDoc>(
              LEASE_HISTORY_COLLECTION,
              { leaseId: { $eq: txLeaseId } },
              { $set: { leaseId: txLeaseId, taskId: txClaimed.taskId } },
              { upsert: true },
            );

            const txNextProjectState: ProjectStateRecord = {
              ...txProjectState,
              maxEpoch: txNextEpoch,
              ...(candidate.stickyInteractive ? { stickyHostId: input.hostId } : {}),
            };
            const projSet: Record<string, unknown> = {
              key: projKey,
              namespaceId: txNextProjectState.namespaceId,
              projectId: txNextProjectState.projectId,
              maxEpoch: txNextProjectState.maxEpoch,
            };
            const projUnset: Record<string, 1> = {};
            const optionalProjFields: Array<[keyof ProjectStateRecord, unknown]> = [
              ['stickyHostId', txNextProjectState.stickyHostId],
              ['s3SnapshotKey', txNextProjectState.s3SnapshotKey],
              ['workspaceRevision', txNextProjectState.workspaceRevision],
              ['cleanSourceSnapshotKey', txNextProjectState.cleanSourceSnapshotKey],
              ['cleanSourceRevision', txNextProjectState.cleanSourceRevision],
              ['confirmedEpoch', txNextProjectState.confirmedEpoch],
            ];
            for (const [field, value] of optionalProjFields) {
              if (value !== undefined) {
                projSet[field] = value;
              } else {
                projUnset[field] = 1;
              }
            }
            await tx.updateOne<ProjectStateDoc>(
              PROJECT_STATE_COLLECTION,
              { key: { $eq: projKey } },
              {
                $set: projSet as Partial<ProjectStateDoc>,
                ...(Object.keys(projUnset).length > 0
                  ? { $unset: projUnset as Partial<Record<keyof ProjectStateDoc, 1>> }
                  : {}),
              },
              { upsert: true },
            );

            return { kind: 'claimed', task: txClaimed };
          });

          if (txResult.kind === 'draining') {
            return null;
          }
          if (txResult.kind === 'skip') {
            continue;
          }
          return txResult.task;
        } else {
          const nextEpoch = Math.max(candidate.epoch, projectState.maxEpoch) + 1;
          const leaseId = randomUUID();
          const ts = this.now();
          const attempts = (candidate.attempts ?? 0) + 1;
          const leaseExpiresAt = ts + leaseDurationMs;

          // Clean-ref tasks bind strictly to immutable cleanSource baseline, NEVER dirty interactive snapshots.
          const s3SnapshotKey = candidate.stickyInteractive
            ? (projectState.s3SnapshotKey ?? candidate.s3SnapshotKey)
            : candidate.workspaceMode === 'clean-ref'
              ? (candidate.s3SnapshotKey ?? projectState.cleanSourceSnapshotKey)
              : undefined;
          const workspaceRevision = candidate.stickyInteractive
            ? (projectState.workspaceRevision ?? candidate.workspaceRevision)
            : candidate.workspaceMode === 'clean-ref'
              ? (candidate.workspaceRevision ?? projectState.cleanSourceRevision)
              : undefined;

          const claimed: ClaimedLeaseTask = {
            ...candidate,
            payload: candidatePayload,
            status: 'leased',
            epoch: nextEpoch,
            attempts,
            maxAttempts: candidate.maxAttempts ?? this.defaultMaxAttempts,
            leaseId,
            assignedHostId: input.hostId,
            leasedAt: ts,
            leaseExpiresAt,
            ...(s3SnapshotKey !== undefined ? { s3SnapshotKey } : {}),
            ...(workspaceRevision !== undefined ? { workspaceRevision } : {}),
            updatedAt: ts,
          };

          const nextProjectState: ProjectStateRecord = {
            ...projectState,
            maxEpoch: nextEpoch,
            ...(candidate.stickyInteractive ? { stickyHostId: input.hostId } : {}),
          };

          await this.recordLeaseHistory(leaseId, claimed.taskId);
          await this.saveProjectState(nextProjectState);
          await this.saveTask(claimed);
          return claimed;
        }
      }

      return null;
    });
  }

  async renewLease(input: RenewLeaseInput): Promise<ExecutionLeaseTask> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const taskId = await this.resolveTaskIdByLeaseId(input.leaseId);
      if (!taskId) {
        throw new Error(`Unknown leaseId: ${input.leaseId}`);
      }

      const task = await this.getTaskInternal(taskId);
      if (!task) {
        throw new Error(`Task not found for leaseId: ${input.leaseId}`);
      }

      if (!input.namespaceId || task.namespaceId !== input.namespaceId) {
        throw new LeaseOwnershipError(input.leaseId, 'namespace_mismatch');
      }
      if (!input.projectId || task.projectId !== input.projectId) {
        throw new LeaseOwnershipError(input.leaseId, 'project_mismatch');
      }
      if (!input.hostId || task.assignedHostId !== input.hostId) {
        throw new LeaseOwnershipError(input.leaseId, 'host_mismatch');
      }

      if (
        task.status !== 'leased' ||
        task.leaseId !== input.leaseId ||
        task.epoch !== input.epoch
      ) {
        throw new StaleLeaseEpochError(input.leaseId, task.epoch, input.epoch);
      }

      const now = input.nowMs ?? this.now();
      if (task.leaseExpiresAt !== undefined && task.leaseExpiresAt <= now) {
        throw new StaleLeaseEpochError(
          input.leaseId,
          task.epoch,
          input.epoch,
          `Lease expired before renewal for lease "${input.leaseId}"`,
        );
      }

      const durationMs = assertPositiveMs(
        input.durationMs ?? this.defaultLeaseDurationMs,
        'durationMs',
      );
      const renewed: ExecutionLeaseTask = {
        ...task,
        leaseExpiresAt: now + durationMs,
        updatedAt: now,
      };
      await this.saveTask(renewed);
      return renewed;
    });
  }

  async commitLeaseResult(input: CommitLeaseResultInput): Promise<ExecutionLeaseTask> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const taskId = await this.resolveTaskIdByLeaseId(input.leaseId);
      if (!taskId) {
        throw new Error(`Unknown leaseId: ${input.leaseId}`);
      }

      const task = await this.getTaskInternal(taskId);
      if (!task) {
        throw new Error(`Task not found for leaseId: ${input.leaseId}`);
      }

      // Check tenant/namespace and project boundaries first so callers cannot probe epochs across scopes.
      if (!input.namespaceId || task.namespaceId !== input.namespaceId) {
        throw new LeaseOwnershipError(input.leaseId, 'namespace_mismatch');
      }
      if (!input.projectId || task.projectId !== input.projectId) {
        throw new LeaseOwnershipError(input.leaseId, 'project_mismatch');
      }

      // Idempotent completion retry for the same winning lease & epoch (`P2-2`).
      if (
        task.status === 'completed' &&
        task.leaseId === input.leaseId &&
        task.namespaceId === input.namespaceId &&
        task.projectId === input.projectId &&
        task.assignedHostId === input.hostId &&
        task.epoch === input.epoch
      ) {
        return { ...task };
      }

      if (
        task.status !== 'leased' ||
        task.leaseId !== input.leaseId ||
        task.epoch !== input.epoch
      ) {
        throw new StaleLeaseEpochError(input.leaseId, task.epoch, input.epoch);
      }

      if (!input.hostId || task.assignedHostId !== input.hostId) {
        throw new LeaseOwnershipError(input.leaseId, 'host_mismatch');
      }

      const ts = input.nowMs ?? this.now();
      if (task.leaseExpiresAt !== undefined && task.leaseExpiresAt <= ts) {
        throw new StaleLeaseEpochError(
          input.leaseId,
          task.epoch,
          input.epoch,
          `Lease expired before completion for lease "${input.leaseId}"`,
        );
      }
      const s3SnapshotKey = input.s3SnapshotKey ?? task.s3SnapshotKey;
      const workspaceRevision = input.workspaceRevision ?? task.workspaceRevision;

      // Only sticky interactive tasks update projectState's interactive snapshot,
      // and an older epoch must never overwrite a newer confirmed revision.
      if (
        task.stickyInteractive &&
        (input.s3SnapshotKey !== undefined || input.workspaceRevision !== undefined)
      ) {
        const projectState = await this.getProjectState(task.namespaceId, task.projectId);
        const currentConfirmedEpoch = projectState.confirmedEpoch ?? 0;
        const canAdvanceSnapshot = task.epoch >= currentConfirmedEpoch;
        await this.saveProjectState({
          ...projectState,
          ...(canAdvanceSnapshot && input.s3SnapshotKey !== undefined
            ? { s3SnapshotKey: input.s3SnapshotKey }
            : {}),
          ...(canAdvanceSnapshot && input.workspaceRevision !== undefined
            ? { workspaceRevision: input.workspaceRevision }
            : {}),
          ...(canAdvanceSnapshot ? { confirmedEpoch: task.epoch } : {}),
          maxEpoch: Math.max(projectState.maxEpoch, task.epoch),
        });
      }

      const completed: ExecutionLeaseTask = {
        ...task,
        status: 'completed',
        leaseExpiresAt: undefined,
        completedAt: ts,
        result: input.result,
        ...(s3SnapshotKey !== undefined ? { s3SnapshotKey } : {}),
        ...(workspaceRevision !== undefined ? { workspaceRevision } : {}),
        updatedAt: ts,
      };

      await this.saveTask(completed);
      this.notifyCompletionWaiters(completed);
      return completed;
    });
  }

  /**
   * Verify a pull-lease execution attempt proof for log ingestion.
   * Accepts active leased tasks or completed/failed tasks within `graceMs`
   * for the exact winning `(namespaceId, hostId, executionId, leaseId, epoch)`.
   * Stale epochs after failover are always rejected.
   */
  async verifyAttemptForLogs(input: {
    namespaceId: string;
    hostId: string;
    executionId: string;
    leaseId: string;
    epoch: number;
    graceMs?: number;
    nowMs?: number;
  }): Promise<
    | { ok: true; task: ExecutionLeaseTask }
    | { ok: false; status: 403 | 409; code: string; message: string }
  > {
    await this.ensureSchema();
    const taskId = await this.resolveTaskIdByLeaseId(input.leaseId);
    if (!taskId) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Unknown leaseId for execution log ingest.',
      };
    }
    const task = await this.getTaskInternal(taskId);
    if (!task) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Lease task record not found.',
      };
    }
    if (
      task.namespaceId !== input.namespaceId ||
      task.assignedHostId !== input.hostId ||
      task.taskId !== input.executionId ||
      task.leaseId !== input.leaseId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Lease proof does not match authenticated node or execution.',
      };
    }
    if (task.epoch !== input.epoch) {
      return {
        ok: false,
        status: 409,
        code: 'KB_CONFIG_CONFLICT',
        message: `Stale lease epoch ${input.epoch}; current epoch is ${task.epoch}.`,
      };
    }
    const now = input.nowMs ?? this.now();
    const graceMs = input.graceMs ?? 120_000;
    if (task.status === 'leased') {
      if (task.leaseExpiresAt !== undefined && task.leaseExpiresAt + graceMs < now) {
        return {
          ok: false,
          status: 409,
          code: 'KB_CONFIG_CONFLICT',
          message: 'Lease expired past log ingest grace window.',
        };
      }
      return { ok: true, task: { ...task } };
    }
    if (task.status === 'completed' || task.status === 'failed') {
      const completedAt = task.completedAt ?? task.updatedAt;
      if (completedAt + graceMs < now) {
        return {
          ok: false,
          status: 409,
          code: 'KB_CONFIG_CONFLICT',
          message: 'Lease log ingest grace window has expired.',
        };
      }
      return { ok: true, task: { ...task } };
    }
    return {
      ok: false,
      status: 409,
      code: 'KB_CONFIG_CONFLICT',
      message: `Lease is in non-executable status "${task.status}".`,
    };
  }

  async drainHost(input: DrainHostInput): Promise<DrainHostResult> {
    return this.withLock(async () => {
      await this.ensureSchema();
      await this.markHostDraining(input.namespaceId, input.hostId);

      const ts = this.now();
      const leasedOnHost = await this.listTasksInternal({
        namespaceId: input.namespaceId,
        status: 'leased',
        assignedHostId: input.hostId,
      });
      const projectStates = await this.listProjectStates(input.namespaceId);

      const affectedProjectIds = new Set<string>();
      for (const task of leasedOnHost) {
        affectedProjectIds.add(task.projectId);
      }
      for (const state of projectStates) {
        if (state.stickyHostId === input.hostId) {
          affectedProjectIds.add(state.projectId);
        }
      }

      // Single fallback snapshot may ONLY be applied when exactly 1 project is affected.
      const allowSingleFallback = affectedProjectIds.size === 1;
      const resolveProjectSnapshot = (projectId: string): ProjectSnapshotRef | undefined => {
        const explicit = input.projectSnapshots?.[projectId];
        if (explicit !== undefined) {
          return explicit;
        }
        if (
          allowSingleFallback &&
          (input.s3SnapshotKey !== undefined || input.workspaceRevision !== undefined)
        ) {
          return {
            ...(input.s3SnapshotKey !== undefined ? { s3SnapshotKey: input.s3SnapshotKey } : {}),
            ...(input.workspaceRevision !== undefined
              ? { workspaceRevision: input.workspaceRevision }
              : {}),
          };
        }
        return undefined;
      };

      const stickyAffectedProjects = new Set<string>();
      for (const task of leasedOnHost) {
        if (task.stickyInteractive) {
          stickyAffectedProjects.add(task.projectId);
        }
      }
      for (const state of projectStates) {
        if (state.stickyHostId === input.hostId) {
          stickyAffectedProjects.add(state.projectId);
        }
      }

      const projectStateMap = new Map<string, ProjectStateRecord>();
      for (const projectId of affectedProjectIds) {
        const current = await this.getProjectState(input.namespaceId, projectId);
        const snap = stickyAffectedProjects.has(projectId)
          ? resolveProjectSnapshot(projectId)
          : undefined;
        const next: ProjectStateRecord = {
          ...current,
          stickyHostId: current.stickyHostId === input.hostId ? undefined : current.stickyHostId,
          ...(snap?.s3SnapshotKey !== undefined ? { s3SnapshotKey: snap.s3SnapshotKey } : {}),
          ...(snap?.workspaceRevision !== undefined
            ? { workspaceRevision: snap.workspaceRevision }
            : {}),
        };
        projectStateMap.set(projectId, next);
      }

      const requeuedTaskIds: string[] = [];
      for (const task of leasedOnHost) {
        const state = projectStateMap.get(task.projectId) ?? {
          namespaceId: task.namespaceId,
          projectId: task.projectId,
          maxEpoch: task.epoch,
        };
        const fencedEpoch = Math.max(task.epoch, state.maxEpoch) + 1;
        state.maxEpoch = fencedEpoch;

        let s3SnapshotKey = task.s3SnapshotKey;
        let workspaceRevision = task.workspaceRevision;
        if (task.stickyInteractive) {
          const snap = resolveProjectSnapshot(task.projectId);
          if (snap?.s3SnapshotKey !== undefined || snap?.workspaceRevision !== undefined) {
            state.confirmedEpoch = Math.max(state.confirmedEpoch ?? 0, fencedEpoch);
          }
          s3SnapshotKey = snap?.s3SnapshotKey ?? state.s3SnapshotKey ?? task.s3SnapshotKey;
          workspaceRevision =
            snap?.workspaceRevision ?? state.workspaceRevision ?? task.workspaceRevision;
        }
        projectStateMap.set(task.projectId, state);

        const requeued: ExecutionLeaseTask = {
          taskId: task.taskId,
          namespaceId: task.namespaceId,
          projectId: task.projectId,
          pluginId: task.pluginId,
          handlerRef: task.handlerRef,
          workspaceMode: task.workspaceMode,
          stickyInteractive: task.stickyInteractive,
          payload: task.payload,
          status: 'queued',
          epoch: fencedEpoch,
          ...(task.attempts !== undefined ? { attempts: task.attempts } : {}),
          ...(task.maxAttempts !== undefined ? { maxAttempts: task.maxAttempts } : {}),
          ...(s3SnapshotKey !== undefined ? { s3SnapshotKey } : {}),
          ...(workspaceRevision !== undefined ? { workspaceRevision } : {}),
          createdAt: task.createdAt,
          updatedAt: ts,
        };
        await this.saveTask(requeued);
        requeuedTaskIds.push(task.taskId);
      }

      for (const state of projectStateMap.values()) {
        await this.saveProjectState(state);
      }

      return {
        draining: true,
        requeuedTaskIds,
        releasedProjectIds: [...affectedProjectIds].sort(),
      };
    });
  }

  private async fenceRemovedProjectsUnlocked(
    namespaceId: string,
    hostId: string,
    removedProjectIds: readonly string[],
  ): Promise<{ result: FenceRemovedProjectsResult; fencedTasks: ExecutionLeaseTask[] }> {
    const removed = normalizeProjectIds(removedProjectIds);
    if (removed.size === 0) {
      return {
        result: { requeuedTaskIds: [], releasedProjectIds: [] },
        fencedTasks: [],
      };
    }

    const ts = this.now();
    const leasedOnHost = await this.listTasksInternal({
      namespaceId,
      status: 'leased',
      assignedHostId: hostId,
    });

    const affectedProjects = new Set<string>();
    const projectStateMap = new Map<string, ProjectStateRecord>();
    for (const projectId of removed) {
      const state = await this.getProjectState(namespaceId, projectId);
      if (state.stickyHostId === hostId) {
        state.stickyHostId = undefined;
        affectedProjects.add(projectId);
        projectStateMap.set(projectId, state);
      }
    }

    const requeuedTaskIds: string[] = [];
    const fencedTasks: ExecutionLeaseTask[] = [];
    for (const task of leasedOnHost) {
      if (!removed.has(task.projectId)) {
        continue;
      }
      affectedProjects.add(task.projectId);
      const state =
        projectStateMap.get(task.projectId) ??
        (await this.getProjectState(namespaceId, task.projectId));
      if (state.stickyHostId === hostId) {
        state.stickyHostId = undefined;
      }
      const fencedEpoch = Math.max(task.epoch, state.maxEpoch) + 1;
      state.maxEpoch = fencedEpoch;
      projectStateMap.set(task.projectId, state);

      const requeued: ExecutionLeaseTask = {
        taskId: task.taskId,
        namespaceId: task.namespaceId,
        projectId: task.projectId,
        pluginId: task.pluginId,
        handlerRef: task.handlerRef,
        workspaceMode: task.workspaceMode,
        stickyInteractive: task.stickyInteractive,
        payload: task.payload,
        status: 'queued',
        epoch: fencedEpoch,
        ...(task.attempts !== undefined ? { attempts: task.attempts } : {}),
        ...(task.maxAttempts !== undefined ? { maxAttempts: task.maxAttempts } : {}),
        ...(task.s3SnapshotKey !== undefined ? { s3SnapshotKey: task.s3SnapshotKey } : {}),
        ...(task.workspaceRevision !== undefined
          ? { workspaceRevision: task.workspaceRevision }
          : {}),
        createdAt: task.createdAt,
        updatedAt: ts,
      };
      await this.saveTask(requeued);
      requeuedTaskIds.push(task.taskId);
      fencedTasks.push(requeued);
    }

    for (const state of projectStateMap.values()) {
      await this.saveProjectState(state);
    }

    return {
      result: {
        requeuedTaskIds,
        releasedProjectIds: [...affectedProjects].sort(),
      },
      fencedTasks,
    };
  }

  async fenceRemovedProjects(
    namespaceId: string,
    hostId: string,
    removedProjectIds: readonly string[],
  ): Promise<FenceRemovedProjectsResult> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const { result } = await this.fenceRemovedProjectsUnlocked(
        namespaceId,
        hostId,
        removedProjectIds,
      );
      return result;
    });
  }

  async mutateAndFenceProjects<T>(
    namespaceId: string,
    hostId: string,
    removedProjectIds: readonly string[],
    mutate: () => Promise<T>,
  ): Promise<{ mutation: T; fenced: ExecutionLeaseTask[] }> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const mutation = await mutate();
      const { fencedTasks } = await this.fenceRemovedProjectsUnlocked(
        namespaceId,
        hostId,
        removedProjectIds,
      );
      return { mutation, fenced: fencedTasks };
    });
  }

  async updateAndFenceProjects<T>(
    namespaceId: string,
    hostId: string,
    run: () => Promise<{ mutation: T; removedProjectIds: readonly string[] }>,
  ): Promise<{ mutation: T; fenced: ExecutionLeaseTask[] }> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const { mutation, removedProjectIds } = await run();
      const { fencedTasks } = await this.fenceRemovedProjectsUnlocked(
        namespaceId,
        hostId,
        removedProjectIds,
      );
      return { mutation, fenced: fencedTasks };
    });
  }

  async expireStaleLeases(nowMs?: number): Promise<ExpireStaleLeasesResult> {
    return this.withLock(async () => {
      await this.ensureSchema();
      const now = nowMs ?? this.now();
      const leased = await this.listTasksInternal({ status: 'leased' });

      const requeuedTaskIds: string[] = [];
      const failedTaskIds: string[] = [];

      for (const task of leased) {
        if (task.leaseExpiresAt === undefined || task.leaseExpiresAt > now) {
          continue;
        }

        const state = await this.getProjectState(task.namespaceId, task.projectId);
        const fencedEpoch = Math.max(task.epoch, state.maxEpoch) + 1;
        const nextState: ProjectStateRecord = {
          ...state,
          maxEpoch: fencedEpoch,
          ...(task.stickyInteractive && state.stickyHostId === task.assignedHostId
            ? { stickyHostId: undefined }
            : {}),
        };
        await this.saveProjectState(nextState);

        const attempts = task.attempts ?? 1;
        const maxAttempts = task.maxAttempts ?? this.defaultMaxAttempts;

        if (attempts >= maxAttempts) {
          const failed: ExecutionLeaseTask = {
            taskId: task.taskId,
            namespaceId: task.namespaceId,
            projectId: task.projectId,
            pluginId: task.pluginId,
            handlerRef: task.handlerRef,
            workspaceMode: task.workspaceMode,
            stickyInteractive: task.stickyInteractive,
            payload: task.payload,
            status: 'failed',
            epoch: fencedEpoch,
            attempts,
            maxAttempts,
            failureReason: 'lease_expired_max_attempts',
            ...(task.s3SnapshotKey !== undefined ? { s3SnapshotKey: task.s3SnapshotKey } : {}),
            ...(task.workspaceRevision !== undefined
              ? { workspaceRevision: task.workspaceRevision }
              : {}),
            createdAt: task.createdAt,
            updatedAt: now,
          };
          await this.saveTask(failed);
          this.notifyCompletionWaiters(failed);
          failedTaskIds.push(task.taskId);
        } else {
          const requeued: ExecutionLeaseTask = {
            taskId: task.taskId,
            namespaceId: task.namespaceId,
            projectId: task.projectId,
            pluginId: task.pluginId,
            handlerRef: task.handlerRef,
            workspaceMode: task.workspaceMode,
            stickyInteractive: task.stickyInteractive,
            payload: task.payload,
            status: 'queued',
            epoch: fencedEpoch,
            attempts,
            maxAttempts,
            ...(task.s3SnapshotKey !== undefined ? { s3SnapshotKey: task.s3SnapshotKey } : {}),
            ...(task.workspaceRevision !== undefined
              ? { workspaceRevision: task.workspaceRevision }
              : {}),
            createdAt: task.createdAt,
            updatedAt: now,
          };
          await this.saveTask(requeued);
          requeuedTaskIds.push(task.taskId);
        }
      }

      return { requeuedTaskIds, failedTaskIds };
    });
  }

  async getTask(taskId: string): Promise<ExecutionLeaseTask | null> {
    await this.ensureSchema();
    return this.getTaskInternal(taskId);
  }

  async waitForTaskCompletion(
    taskId: string,
    options: WaitForTaskCompletionOptions = {},
  ): Promise<ExecutionLeaseTask> {
    await this.ensureSchema();
    const { timeoutMs, signal } = options;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error(`Aborted waiting for task "${taskId}"`);
    }

    const existing = await this.getTaskInternal(taskId);
    if (existing && (existing.status === 'completed' || existing.status === 'failed')) {
      return existing;
    }

    return new Promise<ExecutionLeaseTask>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        const set = this.completionWaiters.get(taskId);
        if (set) {
          set.delete(onDone);
          if (set.size === 0) {
            this.completionWaiters.delete(taskId);
          }
        }
      };

      const onDone = (task: ExecutionLeaseTask) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(task);
      };

      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error(`Aborted waiting for task "${taskId}"`),
        );
      };

      let waiters = this.completionWaiters.get(taskId);
      if (!waiters) {
        waiters = new Set();
        this.completionWaiters.set(taskId, waiters);
      }
      waiters.add(onDone);

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new Error(`Timed out waiting for task "${taskId}" after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }

      // Re-check once after registering to close any microtask race window.
      void this.getTaskInternal(taskId).then(
        (latest) => {
          if (!settled && latest && (latest.status === 'completed' || latest.status === 'failed')) {
            onDone(latest);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        },
      );
    });
  }

  async listTasks(filter: ListLeaseTasksFilter = {}): Promise<ExecutionLeaseTask[]> {
    await this.ensureSchema();
    return this.listTasksInternal(filter);
  }
}
