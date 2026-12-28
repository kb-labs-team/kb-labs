/**
 * @module @kb-labs/host-app/plugin-enable-proposals
 *
 * Agent-initiated plugin-enable proposals backed by Activity Center `operatorOnly`
 * approval interactions.
 *
 * Security invariants:
 *  - Approval summaries are built strictly from real Host catalog manifests and
 *    marketplace inventory — NEVER from agent-supplied permission/capability text.
 *  - Interactions are opened with `operatorOnly: true` and `choices: ['approve', 'reject']`
 *    under a dedicated Host owner identity that lacks `activity.answer`.
 *  - Machine and PAT callers fail closed with 403 and cannot self-approve proposals.
 *  - Only a verified human (`actorType: 'human'`) or trusted local Studio operator
 *    (`localOperator: true`) can approve or reject enabling a plugin.
 *  - Duplicate answers are handled idempotently without calling `marketplace.setEnabled` twice.
 */

import { randomUUID } from "node:crypto";
import { PERMISSIONS, type AuthenticatedPrincipal } from "@kb-labs/core-contracts";
import {
  ActivityError,
  createErrorEnvelope,
  type ActivityContext,
  type ActivityReceipt,
  type ActivityService,
  type BaseDocument,
  type ErrorEnvelope,
  type IDocumentDatabase,
} from "@kb-labs/core-platform";
import type { PluginDefaultGrantTier } from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { MarketplaceClient, MarketplacePackageEntry } from "./marketplace-client.js";

export const PLUGIN_ENABLE_OWNER_ACTOR_ID = "host:plugin-enable-approvals";
export const PLUGIN_ENABLE_ACTIVITY_SOURCE = "plugin-enable-proposal";
export const PLUGIN_ENABLE_CHOICES = ["approve", "reject"] as const;
export type PluginEnableChoice = (typeof PLUGIN_ENABLE_CHOICES)[number];
const PROPOSALS_COLLECTION = "host_plugin_enable_proposals_v1";
const MAX_RESOLVED_CACHE = 200;

interface StoredProposalDocument extends BaseDocument {
  readonly proposalId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly packageId: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly activityId: string;
  readonly activityVersion: number;
  readonly interactionId: string;
  readonly interactionVersion: number;
  readonly summary: PluginEnableProposalSummary;
  readonly status: "pending" | "approved" | "rejected";
  readonly enableApplied?: boolean;
  readonly proposalCreatedAt: string;
  readonly resolvedAt?: string;
  readonly resolvedByActorId?: string;
  readonly receiptId?: string;
  readonly receiptStatus?: ActivityReceipt["status"];
}

const MAX_REASON_LENGTH = 240;

export interface PluginManifestPermissionsShape {
  readonly fs?: { readonly read?: readonly string[]; readonly write?: readonly string[] };
  readonly network?: {
    readonly fetch?: readonly string[];
    readonly tcp?: { readonly connect?: readonly string[] };
    readonly ws?: { readonly connect?: readonly string[] };
  };
  readonly env?: { readonly read?: readonly string[] };
  readonly shell?: unknown;
  readonly subprocess?: unknown;
  readonly platform?: Readonly<Record<string, unknown>>;
}

export interface PluginManifestStudioShape {
  readonly pages?: ReadonlyArray<{
    readonly id?: string;
    readonly title?: string;
    readonly route?: string;
  }>;
  readonly menus?: ReadonlyArray<{
    readonly id?: string;
    readonly label?: string;
    readonly target?: string;
  }>;
}

export interface PluginCatalogManifestEntry {
  readonly pluginId: string;
  readonly manifest: {
    readonly id?: string;
    readonly version?: string;
    readonly display?: {
      readonly name?: string;
      readonly description?: string;
    };
    readonly permissions?: PluginManifestPermissionsShape;
    readonly rbac?: {
      readonly permissions?: ReadonlyArray<{
        readonly id?: string;
        readonly title?: string;
        readonly description?: string;
        readonly defaultGrant?: PluginDefaultGrantTier;
      }>;
    };
    readonly studio?: PluginManifestStudioShape;
  };
}

export interface PluginEnableProposalSummary {
  readonly packageId: string;
  readonly displayName?: string;
  readonly version: string;
  readonly alreadyEnabled: boolean;
  readonly permissions: readonly string[];
  readonly rbacCapabilities: readonly string[];
  readonly studioPages: readonly string[];
  readonly studioMenus: readonly string[];
  readonly note?: string;
  readonly promptText: string;
}

export interface PluginEnableProposalRecord {
  readonly proposalId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly packageId: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly activityId: string;
  activityVersion: number;
  readonly interactionId: string;
  readonly interactionVersion: number;
  readonly summary: PluginEnableProposalSummary;
  status: "pending" | "approved" | "rejected";
  enableApplied?: boolean;
  readonly createdAt: string;
  resolvedAt?: string;
  resolvedByActorId?: string;
  receiptId?: string;
  receiptStatus?: ActivityReceipt["status"];
}

export interface ProposePluginEnableInput {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly packageId: string;
  readonly tenantId: string;
  readonly requestedByActorId: string;
  readonly reason?: string;
  readonly auth?: AuthContext;
  readonly sharedPlatformScope?: boolean;
}

export interface HandlePluginEnableAnswerInput {
  readonly interactionId: string;
  readonly answer: unknown;
  /** Optional caller context; when provided, enforced as human/localOperator and submitted to ActivityService. */
  readonly actor?: ActivityContext;
  readonly expectedVersion?: number;
  readonly requestKey?: string;
  readonly receiptId?: string;
  readonly resolvedByActorId?: string;
}

export interface PluginEnableAnswerResult {
  readonly proposal: PluginEnableProposalRecord;
  readonly action: "approved" | "rejected";
  readonly alreadyResolved: boolean;
  readonly receiptId?: string;
  readonly receiptStatus?: ActivityReceipt["status"];
}

export class PluginEnableProposalError extends Error {
  constructor(
    readonly statusCode: number,
    readonly envelope: ErrorEnvelope,
  ) {
    super(envelope.message);
    this.name = "PluginEnableProposalError";
  }
}

export interface ProposalRbacDeps {
  readonly pdp?: {
    authorize(input: {
      principal: AuthenticatedPrincipal;
      action: string;
      resource: { type: "project" | "plugin"; projectId: string; scope: "project" };
    }): Promise<{ allow: boolean }>;
  };
}

export interface PluginEnableProposalServiceOptions {
  readonly activity?: ActivityService;
  readonly marketplace: MarketplaceClient;
  readonly getCatalogManifests?: () => ReadonlyArray<PluginCatalogManifestEntry>;
  readonly onPluginEnabled?: (tenantId: string) => Promise<void> | void;
  readonly authEnabled?: boolean;
  readonly getRbac?: () => ProposalRbacDeps | undefined;
  readonly docs?: IDocumentDatabase;
  readonly logger?: { warn: (message: string, meta?: Record<string, unknown>) => void };
  readonly now?: () => number;
}

function ownerContextFor(tenantId: string, projectId: string): ActivityContext {
  return {
    tenantId,
    projectId,
    actorId: PLUGIN_ENABLE_OWNER_ACTOR_ID,
    actorType: "machine",
    permissions: ["activity.read", "activity.publish", "activity.update"],
  };
}

function isAuthorizedOperator(actor: ActivityContext): boolean {
  return actor.actorType === "human" || actor.localOperator === true;
}

function sanitizeNote(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw.replaceAll(/[\u0000-\u001f\u007f]+/g, " ").replaceAll(/\s+/g, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_REASON_LENGTH
    ? `${cleaned.slice(0, MAX_REASON_LENGTH - 3)}...`
    : cleaned;
}

function formatListSample(values: readonly string[], max = 4): string {
  const unique = [...new Set(values.map((v) => v.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return "";
  }
  if (unique.length <= max) {
    return unique.join(", ");
  }
  return `${unique.slice(0, max).join(", ")} (+${unique.length - max} more)`;
}

function formatDeclaredPermissions(spec: PluginManifestPermissionsShape | undefined): string[] {
  if (!spec) {
    return [];
  }
  const items: string[] = [];
  if (spec.fs?.read?.length) {
    items.push(`fs.read: ${formatListSample(spec.fs.read)}`);
  }
  if (spec.fs?.write?.length) {
    items.push(`fs.write: ${formatListSample(spec.fs.write)}`);
  }
  if (spec.network?.fetch?.length) {
    items.push(`network.fetch: ${formatListSample(spec.network.fetch)}`);
  }
  if (spec.network?.tcp?.connect?.length) {
    items.push(`network.tcp: ${formatListSample(spec.network.tcp.connect)}`);
  }
  if (spec.network?.ws?.connect?.length) {
    items.push(`network.ws: ${formatListSample(spec.network.ws.connect)}`);
  }
  if (spec.env?.read?.length) {
    items.push(`env.read: ${formatListSample(spec.env.read)}`);
  }
  if (spec.shell) {
    items.push("shell");
  }
  if (spec.subprocess) {
    items.push("subprocess");
  }
  if (spec.platform) {
    for (const [key, value] of Object.entries(spec.platform)) {
      if (value !== false && value !== undefined && value !== null) {
        items.push(`platform.${key}`);
      }
    }
  }
  return items;
}

export function formatPluginManifestSummary(input: {
  packageId: string;
  manifest?: PluginCatalogManifestEntry["manifest"];
  marketplaceEntry?: MarketplacePackageEntry;
  note?: string;
}): PluginEnableProposalSummary {
  const { packageId, manifest, marketplaceEntry } = input;
  const displayName = manifest?.display?.name ?? marketplaceEntry?.displayName;
  const version = manifest?.version ?? marketplaceEntry?.version ?? "unknown";
  const permissions = formatDeclaredPermissions(manifest?.permissions);
  const rbacCapabilities = (manifest?.rbac?.permissions ?? [])
    .map((decl) => {
      if (!decl?.id) {
        return "";
      }
      return decl.title ? `${decl.id} (${decl.title})` : decl.id;
    })
    .filter(Boolean);
  const studioPages = (manifest?.studio?.pages ?? [])
    .map((page) => {
      const label = page.title ?? page.id ?? "";
      if (!label) {
        return "";
      }
      return page.route ? `${label} (${page.route})` : label;
    })
    .filter(Boolean);
  const studioMenus = (manifest?.studio?.menus ?? [])
    .map((menu) => menu.label ?? menu.id ?? "")
    .filter(Boolean);
  const note = sanitizeNote(input.note);

  const heading = displayName && displayName !== packageId
    ? `Enable plugin ${displayName} (${packageId}@${version})`
    : `Enable plugin ${packageId}@${version}`;
  const lines: string[] = [heading];
  lines.push(
    permissions.length > 0
      ? `Permissions: ${permissions.join("; ")}`
      : "Permissions: none declared in manifest",
  );
  if (rbacCapabilities.length > 0) {
    lines.push(`Capabilities: ${rbacCapabilities.join(", ")}`);
  }
  if (studioPages.length > 0) {
    lines.push(`Studio pages: ${studioPages.join(", ")}`);
  }
  if (studioMenus.length > 0) {
    lines.push(`Studio menus: ${studioMenus.join(", ")}`);
  }
  if (marketplaceEntry?.provides?.length) {
    lines.push(`Provides: ${marketplaceEntry.provides.join(", ")}`);
  }
  if (note) {
    lines.push(`Requested note (unverified): ${note}`);
  }

  return {
    packageId,
    ...(displayName ? { displayName } : {}),
    version,
    alreadyEnabled: marketplaceEntry?.enabled === true,
    permissions,
    rbacCapabilities,
    studioPages,
    studioMenus,
    ...(note ? { note } : {}),
    promptText: lines.join("\n"),
  };
}

function mapActivityError(error: ActivityError): PluginEnableProposalError {
  if (error.code === "FORBIDDEN") {
    return new PluginEnableProposalError(
      403,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: "operator decision" },
        message: error.message,
        hint: error.hint,
      }),
    );
  }
  if (error.code === "UNAUTHENTICATED") {
    return new PluginEnableProposalError(
      401,
      createErrorEnvelope("KB_AUTH_REQUIRED", {
        message: error.message,
        hint: error.hint,
      }),
    );
  }
  if (error.code === "NOT_FOUND") {
    return new PluginEnableProposalError(
      404,
      createErrorEnvelope("KB_ACTIVITY_NOT_FOUND", {
        message: error.message,
        hint: error.hint,
      }),
    );
  }
  if (error.code === "INVALID_INPUT") {
    return new PluginEnableProposalError(
      400,
      createErrorEnvelope("KB_ACTIVITY_INVALID_INPUT", {
        message: error.message,
        hint: error.hint,
      }),
    );
  }
  return new PluginEnableProposalError(
    409,
    createErrorEnvelope("KB_ACTIVITY_CONFLICT", {
      message: error.message,
      hint: error.hint,
    }),
  );
}

export class PluginEnableProposalService {
  private readonly proposalsByInteraction = new Map<string, PluginEnableProposalRecord>();
  private readonly proposalsById = new Map<string, PluginEnableProposalRecord>();
  private readonly resolvedByInteraction = new Map<string, PluginEnableProposalRecord>();
  private readonly resolvedById = new Map<string, PluginEnableProposalRecord>();
  private readonly inFlight = new Map<string, Promise<PluginEnableAnswerResult>>();
  private rehydrated = false;
  private rehydratePromise?: Promise<void>;
  private ensureCollectionPromise?: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: PluginEnableProposalServiceOptions) {
    this.now = options.now ?? Date.now;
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
            { path: ["projectId", "status"] },
            { path: ["status"] },
            { path: ["interactionId"] },
          ],
        })
        .catch((error: unknown) => {
          this.ensureCollectionPromise = undefined;
          throw error;
        });
    }
    await this.ensureCollectionPromise;
  }

  private async persistProposal(proposal: PluginEnableProposalRecord): Promise<void> {
    if (!this.options.docs) {
      return;
    }
    await this.ensureDocsCollection();
    const payload: Omit<StoredProposalDocument, "id" | "createdAt" | "updatedAt"> = {
      proposalId: proposal.proposalId,
      projectId: proposal.projectId,
      projectRoot: proposal.projectRoot,
      packageId: proposal.packageId,
      tenantId: proposal.tenantId,
      requestedByActorId: proposal.requestedByActorId,
      activityId: proposal.activityId,
      activityVersion: proposal.activityVersion,
      interactionId: proposal.interactionId,
      interactionVersion: proposal.interactionVersion,
      summary: proposal.summary,
      status: proposal.status,
      ...(proposal.enableApplied !== undefined ? { enableApplied: proposal.enableApplied } : {}),
      proposalCreatedAt: proposal.createdAt,
      ...(proposal.resolvedAt !== undefined ? { resolvedAt: proposal.resolvedAt } : {}),
      ...(proposal.resolvedByActorId !== undefined ? { resolvedByActorId: proposal.resolvedByActorId } : {}),
      ...(proposal.receiptId !== undefined ? { receiptId: proposal.receiptId } : {}),
      ...(proposal.receiptStatus !== undefined ? { receiptStatus: proposal.receiptStatus } : {}),
    };
    await this.options.docs.updateOne<StoredProposalDocument>(
      PROPOSALS_COLLECTION,
      { proposalId: proposal.proposalId },
      { $set: payload },
      { upsert: true },
    );
  }

  private recordResolved(proposal: PluginEnableProposalRecord): void {
    this.proposalsByInteraction.delete(proposal.interactionId);
    this.proposalsById.delete(proposal.proposalId);
    this.resolvedByInteraction.delete(proposal.interactionId);
    this.resolvedById.delete(proposal.proposalId);
    this.resolvedByInteraction.set(proposal.interactionId, proposal);
    this.resolvedById.set(proposal.proposalId, proposal);
    while (this.resolvedByInteraction.size > MAX_RESOLVED_CACHE) {
      const oldestKey = this.resolvedByInteraction.keys().next().value;
      if (oldestKey === undefined) { break; }
      const oldest = this.resolvedByInteraction.get(oldestKey);
      this.resolvedByInteraction.delete(oldestKey);
      if (oldest) {
        this.resolvedById.delete(oldest.proposalId);
      }
    }
  }

  async rehydrate(): Promise<void> {
    if (this.rehydrated || !this.options.docs) {
      this.rehydrated = true;
      return;
    }
    if (!this.rehydratePromise) {
      const docs = this.options.docs;
      this.rehydratePromise = this.ensureDocsCollection()
        .then(() => docs.find<StoredProposalDocument>(PROPOSALS_COLLECTION, { status: "pending" }))
        .then((rows) => {
          for (const row of rows) {
            if (
              this.proposalsByInteraction.has(row.interactionId) ||
              this.resolvedByInteraction.has(row.interactionId)
            ) {
              continue;
            }
            const record: PluginEnableProposalRecord = {
              proposalId: row.proposalId,
              projectId: row.projectId,
              projectRoot: row.projectRoot,
              packageId: row.packageId,
              tenantId: row.tenantId,
              requestedByActorId: row.requestedByActorId,
              activityId: row.activityId,
              activityVersion: row.activityVersion,
              interactionId: row.interactionId,
              interactionVersion: row.interactionVersion,
              summary: row.summary,
              status: row.status,
              ...(row.enableApplied !== undefined ? { enableApplied: row.enableApplied } : {}),
              createdAt: row.proposalCreatedAt,
              ...(row.resolvedAt !== undefined ? { resolvedAt: row.resolvedAt } : {}),
              ...(row.resolvedByActorId !== undefined ? { resolvedByActorId: row.resolvedByActorId } : {}),
              ...(row.receiptId !== undefined ? { receiptId: row.receiptId } : {}),
              ...(row.receiptStatus !== undefined ? { receiptStatus: row.receiptStatus } : {}),
            };
            this.proposalsByInteraction.set(record.interactionId, record);
            this.proposalsById.set(record.proposalId, record);
          }
          this.rehydrated = true;
        })
        .catch((error: unknown) => {
          this.rehydratePromise = undefined;
          this.options.logger?.warn("Failed to rehydrate pending plugin-enable proposals", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    await this.rehydratePromise;
  }

  private async verifyApproverWriteAccess(
    proposal: PluginEnableProposalRecord,
    approverActorId: string | undefined,
    actor: ActivityContext | undefined,
  ): Promise<{ allowed: true; auth: AuthContext } | { allowed: false; reason: string }> {
    const authEnabled = this.options.authEnabled === true;
    const isLocalAdmin =
      !authEnabled && (actor?.localOperator === true || approverActorId === "local-admin");

    if (isLocalAdmin) {
      return {
        allowed: true,
        auth: {
          type: "user",
          userId: approverActorId || "local-admin",
          namespaceId: proposal.tenantId,
          projectId: proposal.projectId,
          source: "local-studio",
          assurance: "owner-reauthenticated",
          tier: "free",
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, PERMISSIONS.PLUGINS_WRITE],
        },
      };
    }

    if (!approverActorId) {
      return { allowed: false, reason: "Verified approver identity is missing." };
    }

    const rbac = this.options.getRbac?.();
    if (authEnabled && !rbac?.pdp) {
      return { allowed: false, reason: "Policy decision point is unavailable to verify plugins:write." };
    }

    if (rbac?.pdp) {
      const principal: AuthenticatedPrincipal = {
        kind: "human",
        userId: approverActorId,
        tenantId: proposal.tenantId,
        source: "browser-session",
        assurance: "human-session",
      };
      const projectsReadDecision = await rbac.pdp.authorize({
        principal,
        action: PERMISSIONS.PROJECTS_READ,
        resource: { type: "project", projectId: proposal.projectId, scope: "project" },
      });
      if (!projectsReadDecision.allow) {
        return { allowed: false, reason: "Approver lacks projects:read permission for this project." };
      }
      const decision = await rbac.pdp.authorize({
        principal,
        action: PERMISSIONS.PLUGINS_WRITE,
        resource: { type: "plugin", projectId: proposal.projectId, scope: "project" },
      });
      if (!decision.allow) {
        return { allowed: false, reason: "Approver lacks plugins:write permission for this project." };
      }
    }

    return {
      allowed: true,
      auth: {
        type: "user",
        userId: approverActorId,
        namespaceId: proposal.tenantId,
        projectId: proposal.projectId,
        source: "browser-session",
        assurance: "human-session",
        tier: "free",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, PERMISSIONS.PLUGINS_WRITE],
      },
    };
  }

  private requireActivity(): ActivityService {
    if (!this.options.activity) {
      throw new PluginEnableProposalError(
        503,
        createErrorEnvelope("KB_ACTIVITY_UNAVAILABLE", {
          message: "Activity service is required for plugin-enable approval proposals.",
          hint: "Enable the Activity resource broker and retry.",
        }),
      );
    }
    return this.options.activity;
  }

  private async resolveRealPluginMetadata(input: ProposePluginEnableInput): Promise<{
    manifest?: PluginCatalogManifestEntry["manifest"];
    marketplaceEntry?: MarketplacePackageEntry;
  }> {
    const manifests = this.options.getCatalogManifests?.() ?? [];
    const manifestEntry = manifests.find(
      (entry) => entry.pluginId === input.packageId || entry.manifest.id === input.packageId,
    );

    const listParams = input.sharedPlatformScope
      ? { kind: "plugin", scope: "platform" as const }
      : { kind: "plugin", scope: "project" as const, projectRoot: input.projectRoot };
    const listed = await (input.auth
      ? this.options.marketplace.listPackages(listParams, input.auth)
      : this.options.marketplace.listPackages(listParams));
    const marketplaceEntry = listed.entries.find((entry) => entry.id === input.packageId);

    if (!manifestEntry && !marketplaceEntry) {
      throw new PluginEnableProposalError(
        404,
        createErrorEnvelope("KB_PLUGIN_NOT_FOUND", {
          details: { plugin: input.packageId },
          cause: "The plugin was not found in Host discovery or Marketplace inventory.",
        }),
      );
    }

    return {
      ...(manifestEntry ? { manifest: manifestEntry.manifest } : {}),
      ...(marketplaceEntry ? { marketplaceEntry } : {}),
    };
  }

  async proposePluginEnable(input: ProposePluginEnableInput): Promise<PluginEnableProposalRecord> {
    const activity = this.requireActivity();
    const { manifest, marketplaceEntry } = await this.resolveRealPluginMetadata(input);
    const summary = formatPluginManifestSummary({
      packageId: input.packageId,
      manifest,
      marketplaceEntry,
      note: input.reason,
    });

    const ownerCtx = ownerContextFor(input.tenantId, input.projectId);
    const requestKey = randomUUID();
    const title = `Enable plugin ${input.packageId}`;

    let createdActivity;
    let interaction;
    try {
      createdActivity = await activity.execute(ownerCtx, "activity.create", {
        source: PLUGIN_ENABLE_ACTIVITY_SOURCE,
        title,
        requestKey,
        references: [
          {
            label: `${input.packageId}@${summary.version}`,
            entityRef: { kind: "plugin", id: input.packageId },
          },
        ],
      });
      interaction = await activity.execute(ownerCtx, "activity.interaction.open", {
        activityId: createdActivity.id,
        kind: "choice",
        choices: [...PLUGIN_ENABLE_CHOICES],
        inputSchema: { type: "string", enum: [...PLUGIN_ENABLE_CHOICES] },
        operatorOnly: true,
        prompt: summary.promptText,
        requestKey: `${requestKey}-interaction`,
      });
    } catch (error) {
      if (error instanceof ActivityError) {
        throw mapActivityError(error);
      }
      throw error;
    }

    if (interaction.operatorOnly !== true) {
      throw new PluginEnableProposalError(
        503,
        createErrorEnvelope("KB_ACTIVITY_UNAVAILABLE", {
          message: "Activity service must enforce operatorOnly interactions for plugin approvals.",
        }),
      );
    }

    const proposal: PluginEnableProposalRecord = {
      proposalId: `prop-${randomUUID()}`,
      projectId: input.projectId,
      projectRoot: input.projectRoot,
      packageId: input.packageId,
      tenantId: input.tenantId,
      requestedByActorId: input.requestedByActorId,
      activityId: createdActivity.id,
      activityVersion: createdActivity.version,
      interactionId: interaction.id,
      interactionVersion: interaction.version,
      summary,
      status: "pending",
      createdAt: new Date(this.now()).toISOString(),
    };

    this.proposalsByInteraction.set(proposal.interactionId, proposal);
    this.proposalsById.set(proposal.proposalId, proposal);
    await this.persistProposal(proposal);
    return proposal;
  }

  getProposalByInteraction(interactionId: string): PluginEnableProposalRecord | undefined {
    return this.proposalsByInteraction.get(interactionId) ?? this.resolvedByInteraction.get(interactionId);
  }

  getProposal(proposalId: string): PluginEnableProposalRecord | undefined {
    return this.proposalsById.get(proposalId) ?? this.resolvedById.get(proposalId);
  }

  async handlePluginEnableInteractionAnswer(
    input: HandlePluginEnableAnswerInput,
  ): Promise<PluginEnableAnswerResult> {
    await this.rehydrate();
    const existing = this.inFlight.get(input.interactionId);
    if (existing) {
      await existing;
      const settled = this.getProposalByInteraction(input.interactionId);
      if (settled && (settled.status === "approved" || settled.status === "rejected")) {
        return {
          proposal: settled,
          action: settled.status,
          alreadyResolved: true,
          ...(settled.receiptId ? { receiptId: settled.receiptId } : {}),
          ...(settled.receiptStatus ? { receiptStatus: settled.receiptStatus } : {}),
        };
      }
    }

    const work = this.processInteractionAnswer(input);
    this.inFlight.set(input.interactionId, work);
    try {
      return await work;
    } finally {
      if (this.inFlight.get(input.interactionId) === work) {
        this.inFlight.delete(input.interactionId);
      }
    }
  }

  private async processInteractionAnswer(
    input: HandlePluginEnableAnswerInput,
  ): Promise<PluginEnableAnswerResult> {
    const activity = this.requireActivity();
    const proposal = this.getProposalByInteraction(input.interactionId);
    if (!proposal) {
      throw new PluginEnableProposalError(
        404,
        createErrorEnvelope("KB_ACTIVITY_NOT_FOUND", {
          message: `No plugin-enable proposal found for interaction "${input.interactionId}".`,
        }),
      );
    }

    // Fail closed before disclosing state if a non-operator attempts to answer.
    if (input.actor && !isAuthorizedOperator(input.actor)) {
      throw new PluginEnableProposalError(
        403,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "operator decision" },
          message: "An operator decision is required to approve or reject enabling a plugin.",
          hint: "Approve or reject this request in Studio Activity Center.",
        }),
      );
    }

    // Idempotent handling of duplicate answers for an already-resolved proposal.
    if (proposal.status === "approved" || proposal.status === "rejected") {
      return {
        proposal,
        action: proposal.status,
        alreadyResolved: true,
        ...(proposal.receiptId ? { receiptId: proposal.receiptId } : {}),
        ...(proposal.receiptStatus ? { receiptStatus: proposal.receiptStatus } : {}),
      };
    }

    const approverActorId = input.actor?.actorId ?? input.resolvedByActorId;
    const isDirectCall = input.actor !== undefined;

    if (input.answer === "approve") {
      let enableAuth: AuthContext | undefined;
      if (!proposal.enableApplied) {
        const authz = await this.verifyApproverWriteAccess(proposal, approverActorId, input.actor);
        if (!authz.allowed) {
          if (isDirectCall) {
            throw new PluginEnableProposalError(
              403,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: PERMISSIONS.PLUGINS_WRITE },
                message: authz.reason,
                hint: "Ask a project administrator with plugins:write to approve enabling this plugin.",
              }),
            );
          }
          // Polled answer from project-runtime: reject without enabling the plugin.
          const ownerCtx = ownerContextFor(proposal.tenantId, proposal.projectId);
          const ack = await activity.execute(ownerCtx, "activity.interaction.acknowledge", {
            id: proposal.interactionId,
            outcome: "rejected",
            requestKey: `ack-${proposal.proposalId}-denied`,
          });
          const updated = await activity.execute(ownerCtx, "activity.update", {
            id: proposal.activityId,
            expectedVersion: proposal.activityVersion,
            requestKey: `update-${proposal.proposalId}-denied`,
            patch: {
              status: "cancelled",
              outcome: "denied",
              summary: `Denied enabling ${proposal.packageId}@${proposal.summary.version}: ${authz.reason}`,
            },
          });
          proposal.activityVersion = updated.version;
          proposal.status = "rejected";
          proposal.resolvedAt = new Date(this.now()).toISOString();
          proposal.resolvedByActorId = approverActorId;
          proposal.receiptId = input.receiptId ?? ack.id;
          proposal.receiptStatus = ack.status;
          await this.persistProposal(proposal);
          this.recordResolved(proposal);
          return {
            proposal,
            action: "rejected",
            alreadyResolved: false,
            receiptId: proposal.receiptId,
            receiptStatus: ack.status,
          };
        }
        enableAuth = authz.auth;
      }

      let receiptId = input.receiptId;
      if (input.actor) {
        try {
          const receipt = await activity.execute(input.actor, "activity.interaction.answer", {
            id: proposal.interactionId,
            expectedVersion: input.expectedVersion ?? proposal.interactionVersion,
            answer: input.answer,
            requestKey: input.requestKey ?? randomUUID(),
          });
          receiptId = receipt.id;
        } catch (error) {
          if (error instanceof ActivityError) {
            throw mapActivityError(error);
          }
          throw error;
        }
      }

      const ownerCtx = ownerContextFor(proposal.tenantId, proposal.projectId);
      if (!proposal.enableApplied) {
        await this.options.marketplace.setEnabled(
          {
            packageId: proposal.packageId,
            scope: "project",
            projectRoot: proposal.projectRoot,
          },
          true,
          enableAuth!,
        );
        proposal.enableApplied = true;
        await this.persistProposal(proposal);
      }
      await this.options.onPluginEnabled?.(proposal.tenantId);
      const ack = await activity.execute(ownerCtx, "activity.interaction.acknowledge", {
        id: proposal.interactionId,
        outcome: "delivered",
        requestKey: `ack-${proposal.proposalId}-approve`,
      });
      const updated = await activity.execute(ownerCtx, "activity.update", {
        id: proposal.activityId,
        expectedVersion: proposal.activityVersion,
        requestKey: `update-${proposal.proposalId}-approve`,
        patch: {
          status: "completed",
          outcome: "approved",
          summary: `Enabled ${proposal.packageId}@${proposal.summary.version}`,
        },
      });
      proposal.activityVersion = updated.version;
      proposal.status = "approved";
      proposal.resolvedAt = new Date(this.now()).toISOString();
      proposal.resolvedByActorId = approverActorId;
      proposal.receiptId = receiptId ?? ack.id;
      proposal.receiptStatus = ack.status;
      await this.persistProposal(proposal);
      this.recordResolved(proposal);
      return {
        proposal,
        action: "approved",
        alreadyResolved: false,
        receiptId: proposal.receiptId,
        receiptStatus: ack.status,
      };
    }

    if (input.answer !== "reject") {
      throw new PluginEnableProposalError(
        400,
        createErrorEnvelope("KB_ACTIVITY_INVALID_INPUT", {
          message: "Answer must be 'approve' or 'reject'.",
        }),
      );
    }

    let receiptId = input.receiptId;
    if (input.actor) {
      try {
        const receipt = await activity.execute(input.actor, "activity.interaction.answer", {
          id: proposal.interactionId,
          expectedVersion: input.expectedVersion ?? proposal.interactionVersion,
          answer: input.answer,
          requestKey: input.requestKey ?? randomUUID(),
        });
        receiptId = receipt.id;
      } catch (error) {
        if (error instanceof ActivityError) {
          throw mapActivityError(error);
        }
        throw error;
      }
    }

    const ownerCtx = ownerContextFor(proposal.tenantId, proposal.projectId);
    const ack = await activity.execute(ownerCtx, "activity.interaction.acknowledge", {
      id: proposal.interactionId,
      outcome: "rejected",
      requestKey: `ack-${proposal.proposalId}-reject`,
    });
    const updated = await activity.execute(ownerCtx, "activity.update", {
      id: proposal.activityId,
      expectedVersion: proposal.activityVersion,
      requestKey: `update-${proposal.proposalId}-reject`,
      patch: {
        status: "cancelled",
        outcome: "rejected",
        summary: `Rejected enabling ${proposal.packageId}@${proposal.summary.version}`,
      },
    });
    proposal.activityVersion = updated.version;
    proposal.status = "rejected";
    proposal.resolvedAt = new Date(this.now()).toISOString();
    proposal.resolvedByActorId = approverActorId;
    proposal.receiptId = receiptId ?? ack.id;
    proposal.receiptStatus = ack.status;
    await this.persistProposal(proposal);
    this.recordResolved(proposal);
    return {
      proposal,
      action: "rejected",
      alreadyResolved: false,
      receiptId: proposal.receiptId,
      receiptStatus: ack.status,
    };
  }

  /**
   * Pull pending answers written by project-runtime's `/api/v1/activity/activity.interaction.answer`
   * endpoint and resolve matching proposals on the Host side.
   */
  async reconcilePendingAnswers(projectId?: string): Promise<PluginEnableAnswerResult[]> {
    const activity = this.options.activity;
    if (!activity) {
      return [];
    }
    await this.rehydrate();
    const results: PluginEnableAnswerResult[] = [];
    for (const proposal of [...this.proposalsByInteraction.values()]) {
      if (proposal.status !== "pending") {
        continue;
      }
      if (projectId && proposal.projectId !== projectId) {
        continue;
      }
      try {
        const ownerCtx = ownerContextFor(proposal.tenantId, proposal.projectId);
        const pulled = await activity.execute(ownerCtx, "activity.interaction.pull", {
          id: proposal.interactionId,
        });
        const receipt = pulled.records.find((entry) => entry.interactionId === proposal.interactionId);
        if (!receipt) {
          continue;
        }
        results.push(
          await this.handlePluginEnableInteractionAnswer({
            interactionId: proposal.interactionId,
            answer: receipt.answer,
            receiptId: receipt.id,
            ...(receipt.actorId ? { resolvedByActorId: receipt.actorId } : {}),
          }),
        );
      } catch (error) {
        this.options.logger?.warn("Failed to reconcile plugin-enable proposal answer", {
          proposalId: proposal.proposalId,
          interactionId: proposal.interactionId,
          packageId: proposal.packageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }

  /** Start a best-effort background poller for Activity answers originating in project runtimes. */
  startPolling(intervalMs = 2000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) {
        return;
      }
      running = true;
      void this.reconcilePendingAnswers()
        .catch((error: unknown) => {
          this.options.logger?.warn("Plugin-enable proposal polling tick failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }
}

export function createPluginEnableProposalService(
  options: PluginEnableProposalServiceOptions,
): PluginEnableProposalService {
  return new PluginEnableProposalService(options);
}

export function proposePluginEnable(
  service: PluginEnableProposalService,
  input: ProposePluginEnableInput,
): Promise<PluginEnableProposalRecord> {
  return service.proposePluginEnable(input);
}

export function handlePluginEnableInteractionAnswer(
  service: PluginEnableProposalService,
  input: HandlePluginEnableAnswerInput,
): Promise<PluginEnableAnswerResult> {
  return service.handlePluginEnableInteractionAnswer(input);
}
