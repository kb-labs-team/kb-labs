/**
 * @module @kb-labs/host-app/mcp-server-proposals
 *
 * Host-owned outbound MCP server change proposals backed by Activity Center
 * `operatorOnly` approval interactions (ADR-0068 / S-429).
 *
 * Security invariants:
 *   - Interactions are opened via `activity.execute(ownerCtx, 'activity.create', ...)`
 *     and `activity.execute(ownerCtx, 'activity.interaction.open', { ..., operatorOnly: true })`.
 *     Fails closed if `interaction.operatorOnly !== true`.
 *   - Proposed configs are validated strictly against `mcpServerConfigSchema`
 *     (no plaintext secrets — `${KB_MCP_*}` references only) and stored
 *     immutably at proposal time alongside `expectedServerHash` (SHA-256).
 *   - Decisions are serialized per `proposalId` (`inFlightDecisions`) and
 *     claimed atomically (`status: 'pending'` -> `'approving' | 'declining'`)
 *     so concurrent approvals/declines never both succeed.
 *   - Approval re-validates target SSRF/transport policy (`assertSafeMcpTarget`),
 *     verifies `expectedServerHash` atomically under the registry lock
 *     (`applyMcpServerChangeIfHashMatches`), and applies once.
 *   - Polled Activity Center answers reauthorize the answering actor via
 *     `options.authorizeActor` before applying (fail closed when absent/denied).
 */

import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  applyMcpServerChangeIfHashMatches,
  assertSafeMcpTarget,
  hashMcpServerConfig,
  mcpServerConfigSchema,
  platformMcpServersPath,
  readMcpPolicy,
  readMcpServersFile,
  readPlatformMcpServers,
  withMcpFileLock,
  type McpServerConfig,
} from "@kb-labs/core-config";
import type {
  ActivityContext,
  ActivityService,
  BaseDocument,
  IDocumentDatabase,
} from "@kb-labs/core-platform";

export const MCP_PROPOSAL_OWNER_ACTOR_ID = "host:mcp-server-approvals";
export const MCP_PROPOSAL_ACTIVITY_SOURCE = "mcp-server-proposal";
export const MCP_PROPOSAL_CHOICES = ["approve", "reject"] as const;
const PLATFORM_ACTIVITY_PROJECT_ID = "_platform";
const PROPOSALS_COLLECTION = "host_mcp_server_proposals_v1";

export type McpProposalScope = "platform" | "project";
export type McpProposalOperation = "add" | "update" | "remove";
export type McpProposalStatus = "pending" | "approving" | "declining" | "approved" | "declined";

export interface McpServerProposalRecord {
  readonly proposalId: string;
  readonly scope: McpProposalScope;
  readonly projectId?: string;
  readonly projectRoot?: string;
  readonly projectStateFile?: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly operation: McpProposalOperation;
  readonly serverId: string;
  readonly expectedServerHash: string;
  readonly config?: McpServerConfig;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly activityId?: string;
  readonly interactionId?: string;
  readonly status: McpProposalStatus;
  readonly applied: boolean;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly resolvedByActorId?: string;
  readonly receiptId?: string;
}

interface StoredProposalDoc extends BaseDocument {
  readonly proposalId: string;
  readonly scope: McpProposalScope;
  readonly projectId?: string;
  readonly projectRoot?: string;
  readonly projectStateFile?: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly operation: McpProposalOperation;
  readonly serverId: string;
  readonly expectedServerHash: string;
  readonly config?: McpServerConfig;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly activityId?: string;
  readonly interactionId?: string;
  readonly status: McpProposalStatus;
  readonly applied: boolean;
  readonly proposalCreatedAt: string;
  readonly resolvedAt?: string;
  readonly resolvedByActorId?: string;
  readonly receiptId?: string;
}

function isMissingCollectionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /no such table|collection.*does not exist/i.test(msg);
}

function fromStoredDoc(doc: StoredProposalDoc): McpServerProposalRecord {
  const { id: _id, createdAt: _docCreated, updatedAt: _docUpdated, proposalCreatedAt, ...rest } = doc;
  return {
    ...rest,
    expectedServerHash: rest.expectedServerHash ?? "",
    createdAt: proposalCreatedAt,
  };
}

export interface CreateMcpProposalInput {
  readonly scope: McpProposalScope;
  readonly projectId?: string;
  readonly projectRoot?: string;
  readonly projectStateFile?: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly operation: McpProposalOperation;
  readonly serverId: string;
  readonly config?: unknown;
  readonly reason?: string;
  readonly sessionId?: string;
}

export interface McpProposalActorAuthInput {
  readonly actorId: string;
  readonly proposal: McpServerProposalRecord;
}

export interface McpServerProposalServiceOptions {
  readonly platformRoot: string;
  readonly docs?: IDocumentDatabase;
  readonly activity?: ActivityService;
  /** Test-only opt-in to create proposals without an Activity service. */
  readonly allowWithoutActivity?: boolean;
  /** Enforce real durable `docs` storage (no file fallback) for Host production runs. */
  readonly requireDurableDocs?: boolean;
  readonly securedMode: boolean;
  readonly trustedBuiltinUrlFor?: (scope: McpProposalScope, projectId?: string) => string | undefined;
  /** Reauthorize an answering actor from Activity Center against the proposal's scope. */
  readonly authorizeActor?: (input: McpProposalActorAuthInput) => Promise<boolean>;
}

export type McpProposalErrorCode =
  | "KB_RUNTIME_INPUT_INVALID"
  | "KB_RUNTIME_RESOURCE_NOT_FOUND"
  | "KB_CONFIG_CONFLICT"
  | "KB_ACTIVITY_UNAVAILABLE"
  | "KB_AUTH_FORBIDDEN";

export class McpProposalError extends Error {
  constructor(
    public readonly code: McpProposalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpProposalError";
  }
}

export function toPublicProposal(record: McpServerProposalRecord) {
  return {
    proposalId: record.proposalId,
    scope: record.scope,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    tenantId: record.tenantId,
    requestedByActorId: record.requestedByActorId,
    operation: record.operation,
    serverId: record.serverId,
    ...(record.config ? { config: record.config } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.activityId ? { activityId: record.activityId } : {}),
    ...(record.interactionId ? { interactionId: record.interactionId } : {}),
    status: record.status,
    applied: record.applied,
    createdAt: record.createdAt,
    ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}),
    ...(record.resolvedByActorId ? { resolvedByActorId: record.resolvedByActorId } : {}),
    ...(record.receiptId ? { receiptId: record.receiptId } : {}),
  };
}

function ownerContextFor(tenantId: string, projectId: string): ActivityContext {
  return {
    tenantId,
    projectId,
    actorId: MCP_PROPOSAL_OWNER_ACTOR_ID,
    actorType: "machine",
    permissions: ["activity.read", "activity.publish", "activity.update"],
  };
}

export class McpServerProposalService {
  private readonly fallbackFile: string;
  private ensureCollectionPromise: Promise<void> | undefined;
  private readonly inFlightDecisions = new Map<string, Promise<McpServerProposalRecord>>();

  constructor(private readonly options: McpServerProposalServiceOptions) {
    this.fallbackFile = path.join(options.platformRoot, ".kb", "mcp-proposals.json");
  }

  private async ensureDocsCollection(): Promise<void> {
    if (!this.options.docs) {
      return;
    }
    if (!this.ensureCollectionPromise) {
      this.ensureCollectionPromise = this.options.docs
        .ensureCollection(PROPOSALS_COLLECTION, {
          indexes: [
            { path: ["proposalId"], unique: true },
            { path: ["tenantId", "scope"] },
            { path: ["status"] },
          ],
        })
        .catch((err) => {
          this.ensureCollectionPromise = undefined;
          throw err;
        });
    }
    await this.ensureCollectionPromise;
  }

  private async readFallback(): Promise<McpServerProposalRecord[]> {
    try {
      const raw = JSON.parse(await fs.readFile(this.fallbackFile, "utf8")) as unknown;
      return Array.isArray(raw) ? (raw as McpServerProposalRecord[]) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  private async writeFallback(records: McpServerProposalRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.fallbackFile), { recursive: true, mode: 0o700 });
    const tempPath = `${this.fallbackFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(records, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, this.fallbackFile);
  }

  private async saveRecord(record: McpServerProposalRecord): Promise<void> {
    if (this.options.docs) {
      await this.ensureDocsCollection();
      const { createdAt, ...rest } = record;
      await this.options.docs.updateOne<StoredProposalDoc>(
        PROPOSALS_COLLECTION,
        { proposalId: record.proposalId },
        { $set: { ...rest, proposalCreatedAt: createdAt } },
        { upsert: true },
      );
      return;
    }
    await withMcpFileLock(this.fallbackFile, async () => {
      const all = await this.readFallback();
      const idx = all.findIndex((item) => item.proposalId === record.proposalId);
      if (idx >= 0) {
        all[idx] = record;
      } else {
        all.push(record);
      }
      await this.writeFallback(all);
    });
  }

  /**
   * Atomically transition a `pending` proposal into `approving` or `declining`
   * so concurrent approve/decline calls cannot both win (P1 #10).
   */
  private async claimDecision(
    proposalId: string,
    target: "approving" | "declining",
    idempotentStatus: "approved" | "declined",
  ): Promise<{ state: "claimed"; record: McpServerProposalRecord } | { state: "idempotent"; record: McpServerProposalRecord }> {
    if (this.options.docs) {
      await this.ensureDocsCollection();
      const claim = await this.options.docs.updateOne<StoredProposalDoc>(
        PROPOSALS_COLLECTION,
        { proposalId, status: "pending" },
        { $set: { status: target } },
      );
      if (claim) {
        return { state: "claimed", record: fromStoredDoc(claim) };
      }
      const existing = await this.loadRecord(proposalId);
      if (!existing) {
        throw new McpProposalError("KB_RUNTIME_RESOURCE_NOT_FOUND", `MCP proposal "${proposalId}" was not found.`);
      }
      if (existing.status === idempotentStatus && (idempotentStatus === "declined" || existing.applied)) {
        return { state: "idempotent", record: existing };
      }
      throw new McpProposalError("KB_CONFIG_CONFLICT", `MCP proposal "${proposalId}" is already ${existing.status}.`);
    }

    return withMcpFileLock(this.fallbackFile, async () => {
      const all = await this.readFallback();
      const idx = all.findIndex((item) => item.proposalId === proposalId);
      if (idx < 0) {
        throw new McpProposalError("KB_RUNTIME_RESOURCE_NOT_FOUND", `MCP proposal "${proposalId}" was not found.`);
      }
      const existing = all[idx]!;
      if (existing.status === idempotentStatus && (idempotentStatus === "declined" || existing.applied)) {
        return { state: "idempotent" as const, record: existing };
      }
      if (existing.status !== "pending") {
        throw new McpProposalError("KB_CONFIG_CONFLICT", `MCP proposal "${proposalId}" is already ${existing.status}.`);
      }
      const claimed: McpServerProposalRecord = { ...existing, status: target };
      all[idx] = claimed;
      await this.writeFallback(all);
      return { state: "claimed" as const, record: claimed };
    });
  }

  private async releaseClaim(proposalId: string): Promise<void> {
    if (this.options.docs) {
      await this.ensureDocsCollection();
      await this.options.docs.updateOne<StoredProposalDoc>(
        PROPOSALS_COLLECTION,
        { proposalId, status: { $in: ["approving", "declining"] } as never },
        { $set: { status: "pending" } },
      );
      return;
    }
    await withMcpFileLock(this.fallbackFile, async () => {
      const all = await this.readFallback();
      const idx = all.findIndex((item) => item.proposalId === proposalId);
      if (idx >= 0 && (all[idx]!.status === "approving" || all[idx]!.status === "declining")) {
        all[idx] = { ...all[idx]!, status: "pending" };
        await this.writeFallback(all);
      }
    });
  }

  private async loadRecord(proposalId: string): Promise<McpServerProposalRecord | null> {
    if (this.options.docs) {
      await this.ensureDocsCollection();
      try {
        const rows = await this.options.docs.find<StoredProposalDoc>(
          PROPOSALS_COLLECTION,
          { proposalId },
          { limit: 1 },
        );
        return rows[0] ? fromStoredDoc(rows[0]) : null;
      } catch (error) {
        if (isMissingCollectionError(error)) {
          return null;
        }
        throw error;
      }
    }
    const all = await this.readFallback();
    return all.find((item) => item.proposalId === proposalId) ?? null;
  }

  private runSerialized(
    proposalId: string,
    fn: () => Promise<McpServerProposalRecord>,
  ): Promise<McpServerProposalRecord> {
    const previous = this.inFlightDecisions.get(proposalId);
    const next = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(fn);
    this.inFlightDecisions.set(proposalId, next);
    const cleanup = () => {
      if (this.inFlightDecisions.get(proposalId) === next) {
        this.inFlightDecisions.delete(proposalId);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private assertDurableDocsForMutation(): void {
    if (this.options.requireDurableDocs && !this.options.docs) {
      throw new McpProposalError(
        "KB_ACTIVITY_UNAVAILABLE",
        "Durable document storage is required for MCP server proposals.",
      );
    }
  }

  async get(proposalId: string): Promise<McpServerProposalRecord | null> {
    if (this.options.requireDurableDocs && !this.options.docs) {
      return null;
    }
    return this.loadRecord(proposalId);
  }

  async list(filter?: { scope?: McpProposalScope; projectId?: string; tenantId?: string }): Promise<McpServerProposalRecord[]> {
    if (this.options.requireDurableDocs && !this.options.docs) {
      return [];
    }
    let records: McpServerProposalRecord[];
    if (this.options.docs) {
      await this.ensureDocsCollection();
      try {
        const rows = await this.options.docs.find<StoredProposalDoc>(PROPOSALS_COLLECTION, {});
        records = rows.map(fromStoredDoc);
      } catch (error) {
        if (isMissingCollectionError(error)) {
          return [];
        }
        throw error;
      }
    } else {
      records = await this.readFallback();
    }
    return records
      .filter((item) => {
        if (filter?.scope && item.scope !== filter.scope) {
          return false;
        }
        if (filter?.projectId && item.projectId !== filter.projectId) {
          return false;
        }
        if (filter?.tenantId && item.tenantId !== filter.tenantId) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async create(input: CreateMcpProposalInput): Promise<McpServerProposalRecord> {
    this.assertDurableDocsForMutation();
    if (!["add", "update", "remove"].includes(input.operation)) {
      throw new McpProposalError("KB_RUNTIME_INPUT_INVALID", "Invalid MCP proposal operation.");
    }
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.serverId)) {
      throw new McpProposalError("KB_RUNTIME_INPUT_INVALID", "Invalid MCP server ID.");
    }
    if (input.scope === "project" && (!input.projectId || !input.projectStateFile)) {
      throw new McpProposalError("KB_RUNTIME_INPUT_INVALID", "projectId is required for project MCP proposals.");
    }

    let config: McpServerConfig | undefined;
    if (input.operation !== "remove") {
      const parsed = mcpServerConfigSchema.safeParse(input.config);
      if (!parsed.success) {
        throw new McpProposalError(
          "KB_RUNTIME_INPUT_INVALID",
          parsed.error.issues[0]?.message ?? "Invalid MCP server config.",
        );
      }
      if (parsed.data.id !== input.serverId) {
        throw new McpProposalError("KB_RUNTIME_INPUT_INVALID", "config.id must match serverId.");
      }
      config = parsed.data;
    }

    const currentServers = input.scope === "platform"
      ? await readPlatformMcpServers(this.options.platformRoot)
      : await readMcpServersFile(input.projectStateFile!);
    const existingServer = currentServers.find((server) => server.id === input.serverId);
    if ((input.operation === "add" && existingServer) || (input.operation !== "add" && !existingServer)) {
      throw new McpProposalError(
        "KB_CONFIG_CONFLICT",
        `Cannot propose "${input.operation}" for MCP server "${input.serverId}" in current state.`,
      );
    }
    const expectedServerHash = hashMcpServerConfig(existingServer);
    if (input.operation === "update" && config && hashMcpServerConfig(config) === expectedServerHash) {
      throw new McpProposalError(
        "KB_CONFIG_CONFLICT",
        `Proposed configuration for MCP server "${input.serverId}" matches the current state.`,
      );
    }

    const proposalId = randomUUID();
    const createdAt = new Date().toISOString();
    let activityId: string | undefined;
    let interactionId: string | undefined;

    if (!this.options.activity) {
      if (!this.options.allowWithoutActivity) {
        throw new McpProposalError(
          "KB_ACTIVITY_UNAVAILABLE",
          "Activity service is required to open operator-only MCP server approvals.",
        );
      }
    } else {
      const activityProjectId = input.scope === "platform" ? PLATFORM_ACTIVITY_PROJECT_ID : input.projectId!;
      const ownerCtx = ownerContextFor(input.tenantId, activityProjectId);
      const requestKey = randomUUID();
      const title = `${input.operation} MCP server · ${config?.name ?? input.serverId}`;
      const prompt = input.reason
        ? `${title}\n${input.reason.slice(0, 240)}`
        : `Approve ${input.operation} for MCP server "${config?.name ?? input.serverId}"?`;

      const createdActivity = await this.options.activity.execute(ownerCtx, "activity.create", {
        source: MCP_PROPOSAL_ACTIVITY_SOURCE,
        title,
        requestKey,
        references: [
          {
            label: config?.name ?? input.serverId,
            entityRef: { kind: "mcp-server", id: input.serverId },
          },
        ],
      });
      const interaction = await this.options.activity.execute(ownerCtx, "activity.interaction.open", {
        activityId: createdActivity.id,
        kind: "choice",
        choices: [...MCP_PROPOSAL_CHOICES],
        inputSchema: { type: "string", enum: [...MCP_PROPOSAL_CHOICES] },
        operatorOnly: true,
        prompt,
        requestKey: `${requestKey}-interaction`,
      });
      // P1 #8: Fail closed if Activity Service does not enforce operatorOnly.
      if (interaction.operatorOnly !== true) {
        throw new McpProposalError(
          "KB_ACTIVITY_UNAVAILABLE",
          "Activity service must enforce operatorOnly interactions for MCP server approvals.",
        );
      }
      activityId = createdActivity.id;
      interactionId = interaction.id;
    }

    const record: McpServerProposalRecord = {
      proposalId,
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
      ...(input.projectStateFile ? { projectStateFile: input.projectStateFile } : {}),
      tenantId: input.tenantId,
      requestedByActorId: input.requestedByActorId,
      operation: input.operation,
      serverId: input.serverId,
      expectedServerHash,
      ...(config ? { config } : {}),
      ...(input.reason ? { reason: input.reason.slice(0, 240) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(activityId ? { activityId } : {}),
      ...(interactionId ? { interactionId } : {}),
      status: "pending",
      applied: false,
      createdAt,
    };

    await this.saveRecord(record);
    return record;
  }

  private async targetRegistryFile(record: McpServerProposalRecord): Promise<string> {
    return record.scope === "platform"
      ? platformMcpServersPath(this.options.platformRoot)
      : record.projectStateFile!;
  }

  private async isPostApplyStatePresent(record: McpServerProposalRecord): Promise<boolean> {
    const targetFile = await this.targetRegistryFile(record);
    const currentServers = await readMcpServersFile(targetFile);
    const currentServer = currentServers.find((server) => server.id === record.serverId);
    const currentHash = hashMcpServerConfig(currentServer);
    if (record.operation === "remove") {
      return !currentServer && record.expectedServerHash !== "";
    }
    const expectedAfterHash = hashMcpServerConfig(record.config);
    return currentHash === expectedAfterHash && currentHash !== record.expectedServerHash;
  }

  private async persistResolvedWithRetry(record: McpServerProposalRecord): Promise<void> {
    try {
      await this.saveRecord(record);
    } catch {
      await this.saveRecord(record);
    }
  }

  async approve(proposalId: string, resolvedByActorId: string): Promise<McpServerProposalRecord> {
    this.assertDurableDocsForMutation();
    return this.runSerialized(proposalId, async () => {
      let existing: McpServerProposalRecord;
      try {
        const claimed = await this.claimDecision(proposalId, "approving", "approved");
        if (claimed.state === "idempotent") {
          return claimed.record;
        }
        existing = claimed.record;
      } catch (err) {
        // Recover durably when a prior approve mutated the registry but failed before persisting `approved` (P1 #10).
        if (err instanceof McpProposalError && err.code === "KB_CONFIG_CONFLICT") {
          const current = await this.loadRecord(proposalId);
          if (current?.status === "approving" && await this.isPostApplyStatePresent(current)) {
            const finalized: McpServerProposalRecord = {
              ...current,
              status: "approved",
              applied: true,
              resolvedAt: current.resolvedAt ?? new Date().toISOString(),
              resolvedByActorId: current.resolvedByActorId ?? resolvedByActorId,
              receiptId: current.receiptId ?? randomUUID(),
            };
            await this.persistResolvedWithRetry(finalized);
            return finalized;
          }
        }
        throw err;
      }

      let mutationApplied = false;
      try {
        if (existing.config) {
          const mcpPolicy = await readMcpPolicy(this.options.platformRoot, {
            securedMode: this.options.securedMode,
          });
          await assertSafeMcpTarget(existing.config, {
            securedMode: this.options.securedMode,
            trustedBuiltinUrl: this.options.trustedBuiltinUrlFor?.(existing.scope, existing.projectId),
            ...(mcpPolicy.allowedRemoteDomains.length > 0
              ? { allowedDomains: mcpPolicy.allowedRemoteDomains }
              : {}),
          });
        }

        const targetFile = await this.targetRegistryFile(existing);

        const outcome = await applyMcpServerChangeIfHashMatches(
          targetFile,
          existing.serverId,
          existing.expectedServerHash,
          existing.operation === "remove" ? undefined : existing.config,
        );
        if (!outcome.applied) {
          throw new McpProposalError(
            "KB_CONFIG_CONFLICT",
            `Server "${existing.serverId}" changed after proposal creation. Create a new proposal.`,
          );
        }
        mutationApplied = true;

        const resolved: McpServerProposalRecord = {
          ...existing,
          status: "approved",
          applied: true,
          resolvedAt: new Date().toISOString(),
          resolvedByActorId,
          receiptId: randomUUID(),
        };
        await this.persistResolvedWithRetry(resolved);
        return resolved;
      } catch (err) {
        // NEVER revert to `pending` after the registry mutation succeeded (P1 #10).
        if (!mutationApplied) {
          await this.releaseClaim(proposalId).catch(() => undefined);
        }
        throw err;
      }
    });
  }

  async decline(proposalId: string, resolvedByActorId: string): Promise<McpServerProposalRecord> {
    this.assertDurableDocsForMutation();
    return this.runSerialized(proposalId, async () => {
      const claimed = await this.claimDecision(proposalId, "declining", "declined");
      if (claimed.state === "idempotent") {
        return claimed.record;
      }
      const existing = claimed.record;
      try {
        const resolved: McpServerProposalRecord = {
          ...existing,
          status: "declined",
          applied: false,
          resolvedAt: new Date().toISOString(),
          resolvedByActorId,
          receiptId: randomUUID(),
        };
        await this.saveRecord(resolved);
        return resolved;
      } catch (err) {
        await this.releaseClaim(proposalId).catch(() => undefined);
        throw err;
      }
    });
  }

  private async updateInteractionIdIfPending(
    proposalId: string,
    previousInteractionId: string,
    nextInteractionId: string,
  ): Promise<void> {
    if (this.options.docs) {
      await this.ensureDocsCollection();
      await this.options.docs.updateOne<StoredProposalDoc>(
        PROPOSALS_COLLECTION,
        { proposalId, status: "pending", interactionId: previousInteractionId },
        { $set: { interactionId: nextInteractionId } },
      );
      return;
    }
    await withMcpFileLock(this.fallbackFile, async () => {
      const all = await this.readFallback();
      const idx = all.findIndex(
        (item) =>
          item.proposalId === proposalId &&
          item.status === "pending" &&
          item.interactionId === previousInteractionId,
      );
      if (idx >= 0) {
        all[idx] = { ...all[idx]!, interactionId: nextInteractionId };
        await this.writeFallback(all);
      }
    });
  }

  /**
   * Pull pending answers written through Activity Center (`activity.interaction.answer`)
   * and apply/decline matching MCP server proposals idempotently after reauthorizing
   * the answering actor (P1 #8).
   */
  async reconcilePendingAnswers(): Promise<McpServerProposalRecord[]> {
    const activity = this.options.activity;
    if (!activity || typeof activity.execute !== "function") {
      return [];
    }
    const pending = (await this.list()).filter(
      (item) => item.status === "pending" && Boolean(item.interactionId),
    );
    const results: McpServerProposalRecord[] = [];
    for (const proposal of pending) {
      try {
        const ownerCtx = ownerContextFor(
          proposal.tenantId,
          proposal.scope === "platform" ? PLATFORM_ACTIVITY_PROJECT_ID : proposal.projectId!,
        );
        const pulled = await activity.execute(ownerCtx, "activity.interaction.pull", {
          id: proposal.interactionId!,
        });
        const receipt = pulled.records.find((entry) => entry.interactionId === proposal.interactionId);
        if (!receipt) {
          continue;
        }
        const raw = typeof receipt.answer === "string" ? receipt.answer.trim().toLowerCase() : "";
        const actorId = receipt.actorId?.trim() || "";
        if (!actorId || !this.options.authorizeActor) {
          continue;
        }
        const allowed = await this.options.authorizeActor({ actorId, proposal });
        if (!allowed) {
          // Preserve current status and atomically swap only `interactionId` if still pending on the same interaction.
          if (proposal.activityId) {
            const title = `${proposal.operation} MCP server · ${proposal.config?.name ?? proposal.serverId}`;
            const prompt = proposal.reason
              ? `${title}\n${proposal.reason.slice(0, 240)}`
              : `Approve ${proposal.operation} for MCP server "${proposal.config?.name ?? proposal.serverId}"?`;
            const reopened = await activity.execute(ownerCtx, "activity.interaction.open", {
              activityId: proposal.activityId,
              kind: "choice",
              choices: [...MCP_PROPOSAL_CHOICES],
              inputSchema: { type: "string", enum: [...MCP_PROPOSAL_CHOICES] },
              operatorOnly: true,
              prompt,
              requestKey: randomUUID(),
            });
            if (reopened.operatorOnly === true) {
              await this.updateInteractionIdIfPending(
                proposal.proposalId,
                proposal.interactionId!,
                reopened.id,
              );
            }
          }
          continue;
        }
        if (raw === "approve") {
          results.push(await this.approve(proposal.proposalId, actorId));
        } else if (raw === "reject" || raw === "decline") {
          results.push(await this.decline(proposal.proposalId, actorId));
        }
      } catch {
        // Keep pending proposal for manual review or next polling tick.
      }
    }
    return results;
  }

  /** Start a best-effort background poller for Activity Center MCP proposal answers. */
  startPolling(intervalMs = 2000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) {
        return;
      }
      running = true;
      void this.reconcilePendingAnswers()
        .catch(() => {
          // Best-effort polling; direct Host routes remain authoritative.
        })
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }
}
