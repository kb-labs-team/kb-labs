/**
 * @module @kb-labs/workflow-daemon/api/ai-proposals-api
 *
 * Governed AI co-authoring visual graph diff proposals (ADR-0072 §3.3, S-458).
 *
 * Security invariants:
 * - Every proposal binds to `(projectId, workflowKey, baseDocumentHash, proposedBy)`.
 * - Per-node review enforces dependency closure (`422 UNRESOLVED_PROPOSAL_DEPENDENCY`).
 * - Any `accept`, `reject`, or `tweak` recalculates `derivedPermissions` and `proposalDigest`.
 * - Any `tweak` invalidates any prior approval.
 * - Approval in secured mode requires verified `browser-operator` human identity
 *   (`403` for PAT/delegated/app/self-approval).
 * - Approval requires exact matching `expectedDigest` (`409`) and current disk
 *   `baseDocumentHash` (`409` stale proposal), and blocks double-approval (`409`).
 * - Approval writes a draft patch artifact only (live workflow YAML is NOT overwritten).
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  createErrorEnvelope,
  type BaseDocument,
  type IDocumentDatabase,
  type ILogger,
} from '@kb-labs/core-platform';
import type { ForwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { OperationObserver } from '@kb-labs/shared-http';
import {
  AiGraphPatchOpSchema,
  WorkflowSpecSchema,
  type AiGraphPatchOp,
  type DerivedPermissionsSummary,
  type IsolationProfile,
  type WorkflowSpec,
} from '@kb-labs/workflow-contracts';
import { parseWorkflowSource } from '@kb-labs/workflow-engine';
import {
  isWorkflowSecuredMode,
  requireWorkflowPermission,
  type WorkflowRequestIdentity,
} from './auth-guard.js';
import { deriveWorkflowPermissions } from './authoring-api.js';

export interface RegisterAiProposalsAPIOptions {
  readonly server: FastifyInstance;
  readonly workspaceRoot: string;
  readonly logger: ILogger;
  readonly observability: OperationObserver;
  readonly projectId?: string;
  readonly documentDatabase?: IDocumentDatabase;
}

export type AiProposalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'stale'
  | 'conflict';

export interface AiProposalPermissionDiff {
  readonly addedSecrets: readonly string[];
  readonly removedSecrets: readonly string[];
  readonly addedPlugins: readonly string[];
  readonly removedPlugins: readonly string[];
  readonly addedCommands: readonly string[];
  readonly removedCommands: readonly string[];
  readonly addedSubWorkflows: readonly string[];
  readonly removedSubWorkflows: readonly string[];
  readonly addedCapabilities: readonly string[];
  readonly removedCapabilities: readonly string[];
  readonly expandsPermissions: boolean;
}

export interface AiProposalApprovalReceipt {
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly proposalDigest: string;
  readonly baseDocumentHash: string;
  readonly draftPatchPath: string;
}

export interface AiProposalRecord {
  readonly proposalId: string;
  readonly projectId: string;
  readonly workflowKey: string;
  readonly baseDocumentHash: string;
  readonly sourceRevision: string;
  readonly proposedBy: string;
  readonly status: AiProposalStatus;
  readonly ops: readonly AiGraphPatchOp[];
  readonly acceptedNodeIds: readonly string[];
  readonly rejectedNodeIds: readonly string[];
  readonly tweaks: Readonly<Record<string, Record<string, unknown>>>;
  readonly basePermissions: DerivedPermissionsSummary;
  readonly derivedPermissions: DerivedPermissionsSummary;
  readonly permissionDiff: AiProposalPermissionDiff;
  readonly proposalDigest: string;
  readonly approvalInvalidated?: boolean;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly approvalReceipt?: AiProposalApprovalReceipt;
  readonly draftPatchPath?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface AiProposalDocument extends BaseDocument {
  proposalId: string;
  projectId: string;
  workflowKey: string;
  proposal: AiProposalRecord;
}

interface AiProposalStore {
  create(proposal: AiProposalRecord): Promise<void>;
  update(proposal: AiProposalRecord): Promise<void>;
  get(proposalId: string): Promise<AiProposalRecord | null>;
  list(projectId: string, workflowKey: string): Promise<AiProposalRecord[]>;
}

const PROPOSALS_COLLECTION = 'workflow_ai_proposals';
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isSafeId(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('..') &&
    SAFE_ID_RE.test(value)
  );
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyPermissions(): DerivedPermissionsSummary {
  return {
    secrets: [],
    plugins: [],
    commands: [],
    subWorkflows: [],
    usesShell: false,
    usesWorkspacePatch: false,
    usesApproval: false,
    usesWaitEvent: false,
    isolationProfiles: [],
  };
}

function createProposalStore(documentDatabase?: IDocumentDatabase): AiProposalStore {
  if (documentDatabase) {
    return {
      async create(proposal: AiProposalRecord): Promise<void> {
        await documentDatabase.insertOne<AiProposalDocument>(PROPOSALS_COLLECTION, {
          proposalId: proposal.proposalId,
          projectId: proposal.projectId,
          workflowKey: proposal.workflowKey,
          proposal,
        });
      },
      async update(proposal: AiProposalRecord): Promise<void> {
        await documentDatabase.updateOne<AiProposalDocument>(
          PROPOSALS_COLLECTION,
          { proposalId: proposal.proposalId },
          { $set: { proposal } },
        );
      },
      async get(proposalId: string): Promise<AiProposalRecord | null> {
        const docs = await documentDatabase.find<AiProposalDocument>(
          PROPOSALS_COLLECTION,
          { proposalId },
          { limit: 1 },
        );
        return docs[0]?.proposal ?? null;
      },
      async list(projectId: string, workflowKey: string): Promise<AiProposalRecord[]> {
        const docs = await documentDatabase.find<AiProposalDocument>(PROPOSALS_COLLECTION, {
          projectId,
          workflowKey,
        });
        return docs.map((doc) => doc.proposal);
      },
    };
  }

  const memory = new Map<string, AiProposalRecord>();
  return {
    async create(proposal: AiProposalRecord): Promise<void> {
      memory.set(proposal.proposalId, proposal);
    },
    async update(proposal: AiProposalRecord): Promise<void> {
      memory.set(proposal.proposalId, proposal);
    },
    async get(proposalId: string): Promise<AiProposalRecord | null> {
      return memory.get(proposalId) ?? null;
    },
    async list(projectId: string, workflowKey: string): Promise<AiProposalRecord[]> {
      return [...memory.values()].filter(
        (item) => item.projectId === projectId && item.workflowKey === workflowKey,
      );
    },
  };
}

async function readWorkflowDiskSource(
  workflowsDir: string,
  workflowId: string,
): Promise<{ readonly rawYaml: string; readonly documentHash: string } | null> {
  const stem = workflowId.replace(/\.(?:yaml|yml)$/, '');
  for (const fileName of [`${stem}.yaml`, `${stem}.yml`]) {
    try {
      const rawYaml = await readFile(resolve(workflowsDir, fileName), 'utf8');
      return { rawYaml, documentHash: sha256Hex(rawYaml) };
    } catch {
      // Try next extension.
    }
  }
  return null;
}

function parseBaseSpec(rawYaml: string): {
  readonly spec: WorkflowSpec | null;
  readonly permissions: DerivedPermissionsSummary;
} {
  const parsed = parseWorkflowSource(rawYaml);
  if (parsed.parseStatus === 'invalid' || !parsed.specPreview) {
    return { spec: null, permissions: emptyPermissions() };
  }
  const result = WorkflowSpecSchema.safeParse(parsed.specPreview);
  if (!result.success) {
    return { spec: null, permissions: emptyPermissions() };
  }
  return {
    spec: result.data,
    permissions: deriveWorkflowPermissions(result.data),
  };
}

function extractPluginId(uses: string): string {
  const trimmed = uses.replace(/^plugin:/, '').split('#')[0] ?? uses;
  const parts = trimmed.split('/');
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? trimmed;
}

const SECRET_EXPR_RE = /\bsecrets\.([a-zA-Z0-9_-]+)/g;

function collectStringsDeep(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringsDeep(item, out);
    }
    return;
  }
  if (isPlainRecord(value)) {
    for (const item of Object.values(value)) {
      collectStringsDeep(item, out);
    }
  }
}

function mergeOpWithTweak(
  op: AiGraphPatchOp,
  tweaks: Readonly<Record<string, Record<string, unknown>>>,
): AiGraphPatchOp {
  const tweak = tweaks[op.targetNodeId] ?? tweaks[op.opId];
  if (!tweak) {
    return op;
  }
  const baseAfter = isPlainRecord(op.after) ? op.after : {};
  const mergedAfter: Record<string, unknown> = {
    ...baseAfter,
    ...tweak,
    ...(isPlainRecord(baseAfter.with) && isPlainRecord(tweak.with)
      ? { with: { ...baseAfter.with, ...tweak.with } }
      : {}),
  };
  return { ...op, after: mergedAfter };
}

function deriveEffectivePermissionsForOps(
  basePermissions: DerivedPermissionsSummary,
  ops: readonly AiGraphPatchOp[],
  acceptedNodeIds: ReadonlySet<string>,
  tweaks: Readonly<Record<string, Record<string, unknown>>>,
): DerivedPermissionsSummary {
  const secrets = new Set(basePermissions.secrets);
  const plugins = new Set(basePermissions.plugins);
  const commands = new Set(basePermissions.commands);
  const subWorkflows = new Set(basePermissions.subWorkflows);
  const isolationProfiles = new Set<IsolationProfile>(basePermissions.isolationProfiles);

  let usesShell = basePermissions.usesShell;
  let usesWorkspacePatch = basePermissions.usesWorkspacePatch;
  let usesApproval = basePermissions.usesApproval;
  let usesWaitEvent = basePermissions.usesWaitEvent;

  for (const rawOp of ops) {
    const isAccepted =
      acceptedNodeIds.has(rawOp.targetNodeId) || acceptedNodeIds.has(rawOp.opId);
    if (!isAccepted) {
      continue;
    }
    const op = mergeOpWithTweak(rawOp, tweaks);
    if (op.kind === 'remove_step' || op.kind === 'remove_job') {
      continue;
    }
    const after = isPlainRecord(op.after) ? op.after : undefined;
    if (!after) {
      continue;
    }

    if (typeof after.run === 'string' && after.run.trim().length > 0) {
      usesShell = true;
    }
    if (typeof after.uses === 'string' && after.uses.trim().length > 0) {
      const uses = after.uses.trim();
      if (uses === 'builtin:shell') {
        usesShell = true;
      } else if (uses === 'builtin:workspace-patch') {
        usesWorkspacePatch = true;
      } else if (uses === 'builtin:approval') {
        usesApproval = true;
      } else if (uses === 'builtin:wait-event') {
        usesWaitEvent = true;
      } else if (uses.startsWith('command:')) {
        const cmd = uses.slice('command:'.length).trim();
        if (cmd) { commands.add(cmd); }
      } else if (uses.startsWith('workflow:')) {
        const wf = uses.slice('workflow:'.length).trim();
        if (wf) { subWorkflows.add(wf); }
      } else if (uses.startsWith('mcp:')) {
        plugins.add(uses);
      } else if (!uses.startsWith('builtin:')) {
        plugins.add(extractPluginId(uses));
      }
    }
    if (after.isolation === 'strict' || after.isolation === 'balanced' || after.isolation === 'relaxed') {
      isolationProfiles.add(after.isolation);
    }
    if (Array.isArray(after.secrets)) {
      for (const s of after.secrets) {
        if (typeof s === 'string' && s.trim()) {
          secrets.add(s.trim());
        }
      }
    }
    if (isPlainRecord(after.with) && typeof after.with.mcpServer === 'string' && after.with.mcpServer.trim()) {
      plugins.add(`mcp:${after.with.mcpServer.trim()}`);
    }

    const strings: string[] = [];
    collectStringsDeep(after, strings);
    for (const s of strings) {
      SECRET_EXPR_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SECRET_EXPR_RE.exec(s)) !== null) {
        if (match[1]) {
          secrets.add(match[1]);
        }
      }
    }
  }

  return {
    secrets: [...secrets].sort(),
    plugins: [...plugins].sort(),
    commands: [...commands].sort(),
    subWorkflows: [...subWorkflows].sort(),
    usesShell,
    usesWorkspacePatch,
    usesApproval,
    usesWaitEvent,
    isolationProfiles: [...isolationProfiles].sort(),
  };
}

function diffPermissions(
  before: DerivedPermissionsSummary,
  after: DerivedPermissionsSummary,
): AiProposalPermissionDiff {
  const diffSet = (a: readonly string[], b: readonly string[]) => {
    const aSet = new Set(a);
    const bSet = new Set(b);
    return {
      added: b.filter((x) => !aSet.has(x)),
      removed: a.filter((x) => !bSet.has(x)),
    };
  };

  const secrets = diffSet(before.secrets, after.secrets);
  const plugins = diffSet(before.plugins, after.plugins);
  const commands = diffSet(before.commands, after.commands);
  const subWorkflows = diffSet(before.subWorkflows, after.subWorkflows);

  const addedCapabilities: string[] = [];
  const removedCapabilities: string[] = [];
  if (!before.usesShell && after.usesShell) { addedCapabilities.push('builtin:shell'); }
  if (before.usesShell && !after.usesShell) { removedCapabilities.push('builtin:shell'); }
  if (!before.usesWorkspacePatch && after.usesWorkspacePatch) { addedCapabilities.push('builtin:workspace-patch'); }
  if (before.usesWorkspacePatch && !after.usesWorkspacePatch) { removedCapabilities.push('builtin:workspace-patch'); }
  if (!before.usesApproval && after.usesApproval) { addedCapabilities.push('builtin:approval'); }
  if (before.usesApproval && !after.usesApproval) { removedCapabilities.push('builtin:approval'); }
  if (!before.usesWaitEvent && after.usesWaitEvent) { addedCapabilities.push('builtin:wait-event'); }
  if (before.usesWaitEvent && !after.usesWaitEvent) { removedCapabilities.push('builtin:wait-event'); }

  const expandsPermissions =
    secrets.added.length > 0 ||
    plugins.added.length > 0 ||
    commands.added.length > 0 ||
    subWorkflows.added.length > 0 ||
    addedCapabilities.length > 0;

  return {
    addedSecrets: secrets.added,
    removedSecrets: secrets.removed,
    addedPlugins: plugins.added,
    removedPlugins: plugins.removed,
    addedCommands: commands.added,
    removedCommands: commands.removed,
    addedSubWorkflows: subWorkflows.added,
    removedSubWorkflows: subWorkflows.removed,
    addedCapabilities,
    removedCapabilities,
    expandsPermissions,
  };
}

function computeProposalDigest(input: {
  readonly proposalId: string;
  readonly projectId: string;
  readonly workflowKey: string;
  readonly baseDocumentHash: string;
  readonly ops: readonly AiGraphPatchOp[];
  readonly acceptedNodeIds: readonly string[];
  readonly rejectedNodeIds: readonly string[];
  readonly tweaks: Readonly<Record<string, Record<string, unknown>>>;
  readonly derivedPermissions: DerivedPermissionsSummary;
}): string {
  const effectiveOps = input.ops.map((op) => mergeOpWithTweak(op, input.tweaks));
  return sha256Hex(
    canonicalize({
      proposalId: input.proposalId,
      projectId: input.projectId,
      workflowKey: input.workflowKey,
      baseDocumentHash: input.baseDocumentHash,
      ops: effectiveOps,
      acceptedNodeIds: [...input.acceptedNodeIds].sort(),
      rejectedNodeIds: [...input.rejectedNodeIds].sort(),
      tweaks: input.tweaks,
      derivedPermissions: input.derivedPermissions,
    }),
  );
}

interface UnresolvedDependency {
  readonly opId: string;
  readonly targetNodeId: string;
  readonly missingDependencyId: string;
}

function validateDependencyClosure(
  ops: readonly AiGraphPatchOp[],
  acceptedIds: ReadonlySet<string>,
  rejectedIds: ReadonlySet<string>,
): UnresolvedDependency[] {
  const opById = new Map<string, AiGraphPatchOp>();
  const opByNodeId = new Map<string, AiGraphPatchOp[]>();
  for (const op of ops) {
    opById.set(op.opId, op);
    const list = opByNodeId.get(op.targetNodeId) ?? [];
    list.push(op);
    opByNodeId.set(op.targetNodeId, list);
  }

  const unresolved: UnresolvedDependency[] = [];
  for (const op of ops) {
    const isAccepted = acceptedIds.has(op.opId) || acceptedIds.has(op.targetNodeId);
    if (!isAccepted) {
      continue;
    }
    for (const depId of op.dependsOnOpIds) {
      const depOp = opById.get(depId);
      if (depOp) {
        const depRejected =
          rejectedIds.has(depOp.opId) || rejectedIds.has(depOp.targetNodeId);
        const depAccepted =
          acceptedIds.has(depOp.opId) || acceptedIds.has(depOp.targetNodeId);
        if (depRejected || !depAccepted) {
          unresolved.push({
            opId: op.opId,
            targetNodeId: op.targetNodeId,
            missingDependencyId: depOp.opId,
          });
        }
        continue;
      }
      // Also support dependency references expressed by nodeId.
      const nodeDeps = opByNodeId.get(depId);
      if (nodeDeps && nodeDeps.length > 0) {
        const anyRejected = nodeDeps.some(
          (d) => rejectedIds.has(d.opId) || rejectedIds.has(d.targetNodeId),
        );
        const anyAccepted = nodeDeps.some(
          (d) => acceptedIds.has(d.opId) || acceptedIds.has(d.targetNodeId),
        );
        if (anyRejected || !anyAccepted) {
          unresolved.push({
            opId: op.opId,
            targetNodeId: op.targetNodeId,
            missingDependencyId: depId,
          });
        }
      } else if (rejectedIds.has(depId)) {
        unresolved.push({
          opId: op.opId,
          targetNodeId: op.targetNodeId,
          missingDependencyId: depId,
        });
      }
    }
  }
  return unresolved;
}

function getApproverIdentity(
  identity: WorkflowRequestIdentity,
  bodyApproverId?: string,
): string {
  if (identity.kind === 'identity') {
    return identity.auth.userId;
  }
  return typeof bodyApproverId === 'string' && bodyApproverId.trim().length > 0
    ? bodyApproverId.trim()
    : 'local-operator';
}

function sendProposalError(
  reply: FastifyReply,
  statusCode: 400 | 403 | 404 | 409 | 422,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): FastifyReply {
  const envelopeCode =
    statusCode === 403
      ? 'KB_AUTH_FORBIDDEN'
      : statusCode === 404
        ? 'KB_RUNTIME_WORKFLOW_NOT_FOUND'
        : statusCode === 409
          ? 'KB_RUNTIME_WORKFLOW_CONFLICT'
          : 'KB_RUNTIME_WORKFLOW_INPUT_INVALID';
  return reply.code(statusCode).send({
    ok: false,
    code,
    error: createErrorEnvelope(envelopeCode, {
      ...(statusCode === 403 ? { details: { permission: PERMISSIONS.WORKFLOWS_WRITE } } : {}),
      message,
    }),
    message,
    ...(extra ?? {}),
  });
}

// ─── Route Registration ──────────────────────────────────────────────────────

interface WorkflowParams {
  id: string;
}

interface ProposalParams extends WorkflowParams {
  proposalId: string;
}

interface CreateProposalBody {
  baseDocumentHash?: string;
  sourceRevision?: string;
  proposedBy?: string;
  ops?: unknown[];
  operations?: unknown[];
  rawYaml?: string;
}

interface ReviewProposalBody {
  acceptNodeIds?: string[];
  rejectNodeIds?: string[];
  tweaks?: Record<string, Record<string, unknown>>;
}

interface ApproveProposalBody {
  expectedDigest?: string;
  approverId?: string;
}

export function registerAiProposalsAPI(options: RegisterAiProposalsAPIOptions): void {
  const { server, workspaceRoot, logger, observability, projectId, documentDatabase } = options;
  const resolvedProjectId = projectId ?? 'default';
  const workflowsDir = resolve(workspaceRoot, '.kb', 'workflows');
  const draftsDir = join(workflowsDir, '.drafts');
  const store = createProposalStore(documentDatabase);

  // POST /api/v1/workflows/:id/ai-proposals
  server.post<{ Params: WorkflowParams; Body: CreateProposalBody }>(
    '/api/v1/workflows/:id/ai-proposals',
    {
      schema: {
        tags: ['Workflow AI Proposals'],
        summary: 'Create a digest-bound AI visual graph diff proposal',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_WRITE,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const workflowId = request.params.id;
      if (!isSafeId(workflowId)) {
        return sendProposalError(reply, 400, 'KB_RUNTIME_WORKFLOW_INPUT_INVALID', `Invalid workflow ID "${workflowId}".`);
      }

      const body = request.body ?? {};
      const rawOps = body.ops ?? body.operations;
      if (!Array.isArray(rawOps) || rawOps.length === 0) {
        return sendProposalError(reply, 400, 'KB_RUNTIME_WORKFLOW_INPUT_INVALID', 'ops must be a non-empty array of AiGraphPatchOp objects.');
      }

      const parsedOps: AiGraphPatchOp[] = [];
      for (const candidate of rawOps) {
        const parsed = AiGraphPatchOpSchema.safeParse(candidate);
        if (!parsed.success) {
          return sendProposalError(
            reply,
            400,
            'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
            `Invalid patch operation: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}.`,
          );
        }
        parsedOps.push(parsed.data);
      }

      const disk = await readWorkflowDiskSource(workflowsDir, workflowId);
      const baseYaml = typeof body.rawYaml === 'string' ? body.rawYaml : disk?.rawYaml;
      const baseDocumentHash =
        typeof body.baseDocumentHash === 'string' && body.baseDocumentHash.trim().length > 0
          ? body.baseDocumentHash.trim()
          : disk?.documentHash ?? (baseYaml !== undefined ? sha256Hex(baseYaml) : undefined);

      if (!baseDocumentHash) {
        return sendProposalError(
          reply,
          404,
          'KB_RUNTIME_WORKFLOW_NOT_FOUND',
          `Workflow "${workflowId}" not found and no baseDocumentHash supplied.`,
        );
      }

      const proposedBy =
        identity.kind === 'identity'
          ? identity.auth.source === 'api-token'
            ? identity.auth.tokenId ?? identity.auth.userId
            : identity.auth.userId
          : typeof body.proposedBy === 'string' && body.proposedBy.trim().length > 0
            ? body.proposedBy.trim()
            : 'agent:local';

      const basePermissions = baseYaml ? parseBaseSpec(baseYaml).permissions : emptyPermissions();
      const acceptedNodeIds = [...new Set(parsedOps.map((op) => op.targetNodeId))];
      const rejectedNodeIds: string[] = [];
      const tweaks: Record<string, Record<string, unknown>> = {};
      const acceptedSet = new Set(acceptedNodeIds);
      const derivedPermissions = deriveEffectivePermissionsForOps(
        basePermissions,
        parsedOps,
        acceptedSet,
        tweaks,
      );
      const permissionDiff = diffPermissions(basePermissions, derivedPermissions);
      const proposalId = `prop_${randomUUID()}`;
      const now = new Date().toISOString();
      const proposalDigest = computeProposalDigest({
        proposalId,
        projectId: resolvedProjectId,
        workflowKey: workflowId,
        baseDocumentHash,
        ops: parsedOps,
        acceptedNodeIds,
        rejectedNodeIds,
        tweaks,
        derivedPermissions,
      });

      const proposal: AiProposalRecord = {
        proposalId,
        projectId: resolvedProjectId,
        workflowKey: workflowId,
        baseDocumentHash,
        sourceRevision: body.sourceRevision?.trim() || baseDocumentHash,
        proposedBy,
        status: 'pending',
        ops: parsedOps,
        acceptedNodeIds,
        rejectedNodeIds,
        tweaks,
        basePermissions,
        derivedPermissions,
        permissionDiff,
        proposalDigest,
        createdAt: now,
        updatedAt: now,
      };

      return observability.observeOperation('workflow.ai_proposals.create', async () => {
        await store.create(proposal);
        return reply.code(201).send({ ok: true, proposal });
      });
    },
  );

  // GET /api/v1/workflows/:id/ai-proposals
  server.get<{ Params: WorkflowParams }>(
    '/api/v1/workflows/:id/ai-proposals',
    {
      schema: {
        tags: ['Workflow AI Proposals'],
        summary: 'List AI graph diff proposals for a workflow',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          { projectId },
        )
      ) {
        return;
      }

      const workflowId = request.params.id;
      if (!isSafeId(workflowId)) {
        return sendProposalError(reply, 400, 'KB_RUNTIME_WORKFLOW_INPUT_INVALID', `Invalid workflow ID "${workflowId}".`);
      }

      const proposals = await store.list(resolvedProjectId, workflowId);
      return { ok: true, workflowId, proposals };
    },
  );

  // POST /api/v1/workflows/:id/ai-proposals/:proposalId/review
  server.post<{ Params: ProposalParams; Body: ReviewProposalBody }>(
    '/api/v1/workflows/:id/ai-proposals/:proposalId/review',
    {
      schema: {
        tags: ['Workflow AI Proposals'],
        summary: 'Accept, reject, or tweak proposal nodes with dependency closure and digest recalculation',
      },
    },
    async (request, reply) => {
      if (
        !requireWorkflowPermission(
          request.headers as ForwardedIdentityHeaders,
          reply,
          PERMISSIONS.WORKFLOWS_WRITE,
          { projectId },
        )
      ) {
        return;
      }

      const { id: workflowId, proposalId } = request.params;
      if (!isSafeId(workflowId) || !isSafeId(proposalId)) {
        return sendProposalError(reply, 400, 'KB_RUNTIME_WORKFLOW_INPUT_INVALID', 'Invalid workflow ID or proposal ID.');
      }

      const existing = await store.get(proposalId);
      if (!existing || existing.projectId !== resolvedProjectId || existing.workflowKey !== workflowId) {
        return sendProposalError(reply, 404, 'PROPOSAL_NOT_FOUND', `Proposal "${proposalId}" not found.`);
      }

      const body = request.body ?? {};
      const nextAccepted = new Set(existing.acceptedNodeIds);
      const nextRejected = new Set(existing.rejectedNodeIds);

      if (Array.isArray(body.acceptNodeIds)) {
        for (const id of body.acceptNodeIds) {
          if (typeof id === 'string' && id.trim()) {
            nextAccepted.add(id.trim());
            nextRejected.delete(id.trim());
          }
        }
      }
      if (Array.isArray(body.rejectNodeIds)) {
        for (const id of body.rejectNodeIds) {
          if (typeof id === 'string' && id.trim()) {
            nextRejected.add(id.trim());
            nextAccepted.delete(id.trim());
          }
        }
      }

      // Expand node/op ID mappings when checking dependency closure.
      const expandedAccepted = new Set<string>(nextAccepted);
      const expandedRejected = new Set<string>(nextRejected);
      for (const op of existing.ops) {
        if (nextAccepted.has(op.opId) || nextAccepted.has(op.targetNodeId)) {
          expandedAccepted.add(op.opId);
          expandedAccepted.add(op.targetNodeId);
        }
        if (nextRejected.has(op.opId) || nextRejected.has(op.targetNodeId)) {
          expandedRejected.add(op.opId);
          expandedRejected.add(op.targetNodeId);
        }
      }

      const unresolved = validateDependencyClosure(
        existing.ops,
        expandedAccepted,
        expandedRejected,
      );
      if (unresolved.length > 0) {
        return sendProposalError(
          reply,
          422,
          'UNRESOLVED_PROPOSAL_DEPENDENCY',
          `Cannot accept node "${unresolved[0]!.targetNodeId}" while required dependency "${unresolved[0]!.missingDependencyId}" is rejected or unselected.`,
          { unresolvedDependencies: unresolved },
        );
      }

      const hasTweaks = isPlainRecord(body.tweaks) && Object.keys(body.tweaks).length > 0;
      const nextTweaks: Record<string, Record<string, unknown>> = { ...existing.tweaks };
      if (hasTweaks && body.tweaks) {
        for (const [key, value] of Object.entries(body.tweaks)) {
          if (isPlainRecord(value)) {
            nextTweaks[key] = { ...(nextTweaks[key] ?? {}), ...value };
          }
        }
      }

      const acceptedNodeIds = [...nextAccepted].sort();
      const rejectedNodeIds = [...nextRejected].sort();
      const derivedPermissions = deriveEffectivePermissionsForOps(
        existing.basePermissions,
        existing.ops,
        expandedAccepted,
        nextTweaks,
      );
      const permissionDiff = diffPermissions(existing.basePermissions, derivedPermissions);
      const proposalDigest = computeProposalDigest({
        proposalId: existing.proposalId,
        projectId: existing.projectId,
        workflowKey: existing.workflowKey,
        baseDocumentHash: existing.baseDocumentHash,
        ops: existing.ops,
        acceptedNodeIds,
        rejectedNodeIds,
        tweaks: nextTweaks,
        derivedPermissions,
      });

      const wasApproved = existing.status === 'approved';
      const invalidatedPriorApproval = wasApproved && (hasTweaks || proposalDigest !== existing.proposalDigest);
      const now = new Date().toISOString();

      const updated: AiProposalRecord = {
        ...existing,
        status: invalidatedPriorApproval ? 'pending' : acceptedNodeIds.length === 0 && rejectedNodeIds.length > 0 ? 'rejected' : existing.status === 'approved' ? 'approved' : 'pending',
        acceptedNodeIds,
        rejectedNodeIds,
        tweaks: nextTweaks,
        derivedPermissions,
        permissionDiff,
        proposalDigest,
        ...(invalidatedPriorApproval
          ? {
              approvalInvalidated: true,
              approvedBy: undefined,
              approvedAt: undefined,
              approvalReceipt: undefined,
            }
          : existing.approvalInvalidated !== undefined
            ? { approvalInvalidated: existing.approvalInvalidated }
            : {}),
        updatedAt: now,
      };

      await store.update(updated);
      return {
        ok: true,
        proposal: updated,
        approvalInvalidated: invalidatedPriorApproval,
      };
    },
  );

  // POST /api/v1/workflows/:id/ai-proposals/:proposalId/approve
  server.post<{ Params: ProposalParams; Body: ApproveProposalBody }>(
    '/api/v1/workflows/:id/ai-proposals/:proposalId/approve',
    {
      schema: {
        tags: ['Workflow AI Proposals'],
        summary: 'Approve a reviewed AI proposal bound to its exact final digest and base document hash',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_WRITE,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const { id: workflowId, proposalId } = request.params;
      if (!isSafeId(workflowId) || !isSafeId(proposalId)) {
        return sendProposalError(reply, 400, 'KB_RUNTIME_WORKFLOW_INPUT_INVALID', 'Invalid workflow ID or proposal ID.');
      }

      const existing = await store.get(proposalId);
      if (!existing || existing.projectId !== resolvedProjectId || existing.workflowKey !== workflowId) {
        return sendProposalError(reply, 404, 'PROPOSAL_NOT_FOUND', `Proposal "${proposalId}" not found.`);
      }

      const body = request.body ?? {};
      const approverId = getApproverIdentity(identity, body.approverId);

      // Governance & human-operator enforcement.
      if (identity.kind === 'identity') {
        const { source, assurance } = identity.auth;
        if (source === 'api-token') {
          return sendProposalError(
            reply,
            403,
            'KB_AUTH_FORBIDDEN',
            'PAT/API tokens cannot approve AI workflow proposals; a human browser-operator session is required.',
          );
        }
        if (isWorkflowSecuredMode()) {
          const isOperator =
            source === 'browser-session' ||
            assurance === 'browser-operator' ||
            assurance === 'owner-reauthenticated';
          if (!isOperator) {
            return sendProposalError(
              reply,
              403,
              'KB_AUTH_FORBIDDEN',
              `Credential source "${source}" cannot approve AI workflow proposals in secured mode.`,
            );
          }
          if (
            approverId === existing.proposedBy ||
            (identity.auth.tokenId !== undefined && identity.auth.tokenId === existing.proposedBy)
          ) {
            return sendProposalError(
              reply,
              403,
              'SELF_APPROVAL_FORBIDDEN',
              'Self-approval of an AI workflow proposal is forbidden in secured mode.',
            );
          }
        }
      }

      // Double-approval guard.
      if (existing.status === 'approved') {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_ALREADY_APPROVED',
          `Proposal "${proposalId}" has already been approved.`,
          existing.approvalReceipt ? { receipt: existing.approvalReceipt } : undefined,
        );
      }

      // Exact final digest verification.
      if (typeof body.expectedDigest !== 'string' || !body.expectedDigest.trim()) {
        return sendProposalError(
          reply,
          400,
          'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          'expectedDigest is required to approve an AI proposal.',
        );
      }
      if (body.expectedDigest.trim() !== existing.proposalDigest) {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_DIGEST_MISMATCH',
          'Proposal digest has changed since review (likely due to a tweak). Re-review before approving.',
          { currentDigest: existing.proposalDigest },
        );
      }

      // Fresh disk CAS check against baseDocumentHash.
      const disk = await readWorkflowDiskSource(workflowsDir, workflowId);
      if (!disk || disk.documentHash !== existing.baseDocumentHash) {
        const staleProposal: AiProposalRecord = {
          ...existing,
          status: 'stale',
          updatedAt: new Date().toISOString(),
        };
        await store.update(staleProposal);
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_STALE',
          'Workflow source on disk changed since this proposal was created.',
          {
            baseDocumentHash: existing.baseDocumentHash,
            currentDocumentHash: disk?.documentHash ?? null,
          },
        );
      }

      // Defense-in-depth dependency closure check.
      const expandedAccepted = new Set<string>(existing.acceptedNodeIds);
      const expandedRejected = new Set<string>(existing.rejectedNodeIds);
      for (const op of existing.ops) {
        if (expandedAccepted.has(op.opId) || expandedAccepted.has(op.targetNodeId)) {
          expandedAccepted.add(op.opId);
          expandedAccepted.add(op.targetNodeId);
        }
        if (expandedRejected.has(op.opId) || expandedRejected.has(op.targetNodeId)) {
          expandedRejected.add(op.opId);
          expandedRejected.add(op.targetNodeId);
        }
      }
      const unresolved = validateDependencyClosure(existing.ops, expandedAccepted, expandedRejected);
      if (unresolved.length > 0) {
        return sendProposalError(
          reply,
          422,
          'UNRESOLVED_PROPOSAL_DEPENDENCY',
          `Cannot approve proposal with unresolved dependency "${unresolved[0]!.missingDependencyId}".`,
          { unresolvedDependencies: unresolved },
        );
      }

      // Write draft patch artifact atomically (never overwrites live workflow YAML).
      const approvedAt = new Date().toISOString();
      const draftFileName = `${workflowId}.${proposalId}.draft.json`;
      const draftAbsolutePath = join(draftsDir, draftFileName);
      const draftPatchPath = `.kb/workflows/.drafts/${draftFileName}`;
      const effectiveOps = existing.ops
        .filter((op) => expandedAccepted.has(op.opId) || expandedAccepted.has(op.targetNodeId))
        .map((op) => mergeOpWithTweak(op, existing.tweaks));

      await mkdir(draftsDir, { recursive: true });
      const tmpPath = join(draftsDir, `.${draftFileName}.${randomUUID()}.tmp`);
      try {
        await writeFile(
          tmpPath,
          JSON.stringify(
            {
              proposalId: existing.proposalId,
              projectId: existing.projectId,
              workflowKey: existing.workflowKey,
              baseDocumentHash: existing.baseDocumentHash,
              proposalDigest: existing.proposalDigest,
              approvedBy: approverId,
              approvedAt,
              derivedPermissions: existing.derivedPermissions,
              permissionDiff: existing.permissionDiff,
              ops: effectiveOps,
            },
            null,
            2,
          ),
          'utf8',
        );
        await rename(tmpPath, draftAbsolutePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }

      const approvalReceipt: AiProposalApprovalReceipt = {
        approvedBy: approverId,
        approvedAt,
        proposalDigest: existing.proposalDigest,
        baseDocumentHash: existing.baseDocumentHash,
        draftPatchPath,
      };

      const approved: AiProposalRecord = {
        ...existing,
        status: 'approved',
        approvalInvalidated: false,
        approvedBy: approverId,
        approvedAt,
        approvalReceipt,
        draftPatchPath,
        updatedAt: approvedAt,
      };
      await store.update(approved);

      return {
        ok: true,
        proposal: approved,
        approvalReceipt,
        draftPatchPath,
      };
    },
  );

  logger.info('[ai-proposals-api] AI co-authoring proposal API endpoints registered');
}
