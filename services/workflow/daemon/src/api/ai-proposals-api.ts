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
  AUTHORING_ROUTES,
  AiGraphPatchOpSchema,
  WorkflowSpecSchema,
  type AiGraphPatchOp,
  type DerivedPermissionsSummary,
  type JobSpec,
  type StepSpec,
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
  readonly revision: number;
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
  revision: number;
  proposalDigest: string;
  status: AiProposalStatus;
  proposal: AiProposalRecord;
}

interface AiProposalStore {
  create(proposal: AiProposalRecord): Promise<void>;
  updateIfMatch(
    expectedRevision: number,
    expectedDigest: string,
    proposal: AiProposalRecord,
  ): Promise<boolean>;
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

function isMissingCollectionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /no such table|collection.*does not exist/i.test(msg);
}

function createProposalStore(documentDatabase?: IDocumentDatabase): AiProposalStore {
  if (documentDatabase) {
    let collectionReady: Promise<void> | undefined;
    const ensureReady = async (): Promise<void> => {
      if (typeof documentDatabase.ensureCollection !== 'function') {
        return;
      }
      if (!collectionReady) {
        collectionReady = documentDatabase
          .ensureCollection(PROPOSALS_COLLECTION, {
            indexes: [{ path: ['proposalId'], unique: true }],
          })
          .catch((error) => {
            collectionReady = undefined;
            throw error;
          });
      }
      await collectionReady;
    };

    return {
      async create(proposal: AiProposalRecord): Promise<void> {
        await ensureReady();
        await documentDatabase.insertOne<AiProposalDocument>(PROPOSALS_COLLECTION, {
          proposalId: proposal.proposalId,
          projectId: proposal.projectId,
          workflowKey: proposal.workflowKey,
          revision: proposal.revision,
          proposalDigest: proposal.proposalDigest,
          status: proposal.status,
          proposal,
        });
      },
      async updateIfMatch(
        expectedRevision: number,
        expectedDigest: string,
        proposal: AiProposalRecord,
      ): Promise<boolean> {
        await ensureReady();
        const updated = await documentDatabase.updateOne<AiProposalDocument>(
          PROPOSALS_COLLECTION,
          {
            proposalId: proposal.proposalId,
            revision: expectedRevision,
            proposalDigest: expectedDigest,
          },
          {
            $set: {
              revision: proposal.revision,
              proposalDigest: proposal.proposalDigest,
              status: proposal.status,
              proposal,
            },
          },
        );
        return updated !== null;
      },
      async get(proposalId: string): Promise<AiProposalRecord | null> {
        await ensureReady();
        try {
          const docs = await documentDatabase.find<AiProposalDocument>(
            PROPOSALS_COLLECTION,
            { proposalId },
            { limit: 1 },
          );
          return docs[0]?.proposal ?? null;
        } catch (error) {
          if (isMissingCollectionError(error)) {
            return null;
          }
          throw error;
        }
      },
      async list(projectId: string, workflowKey: string): Promise<AiProposalRecord[]> {
        await ensureReady();
        try {
          const docs = await documentDatabase.find<AiProposalDocument>(PROPOSALS_COLLECTION, {
            projectId,
            workflowKey,
          });
          return docs.map((doc) => doc.proposal);
        } catch (error) {
          if (isMissingCollectionError(error)) {
            return [];
          }
          throw error;
        }
      },
    };
  }

  const memory = new Map<string, AiProposalRecord>();
  return {
    async create(proposal: AiProposalRecord): Promise<void> {
      memory.set(proposal.proposalId, proposal);
    },
    async updateIfMatch(
      expectedRevision: number,
      expectedDigest: string,
      proposal: AiProposalRecord,
    ): Promise<boolean> {
      const current = memory.get(proposal.proposalId);
      if (
        !current ||
        current.revision !== expectedRevision ||
        current.proposalDigest !== expectedDigest
      ) {
        return false;
      }
      memory.set(proposal.proposalId, proposal);
      return true;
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

function cloneSpecForPatching(baseSpec: WorkflowSpec | null): WorkflowSpec {
  if (baseSpec) {
    return structuredClone(baseSpec);
  }
  return {
    name: 'proposal-draft',
    version: '1.0.0',
    on: { manual: true },
    jobs: {},
  } as WorkflowSpec;
}

function parseJobKeyFromTargetNodeId(targetNodeId: string): string {
  if (targetNodeId.startsWith('job:')) {
    return targetNodeId.slice('job:'.length);
  }
  if (targetNodeId.startsWith('step:')) {
    const rest = targetNodeId.slice('step:'.length);
    const sep = rest.indexOf(':');
    return sep > 0 ? rest.slice(0, sep) : rest;
  }
  return targetNodeId;
}

function parseStepTargetFromNodeId(targetNodeId: string): {
  readonly jobKey: string;
  readonly stepKey: string;
} | null {
  if (!targetNodeId.startsWith('step:')) {
    return null;
  }
  const rest = targetNodeId.slice('step:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) {
    return null;
  }
  return {
    jobKey: rest.slice(0, sep),
    stepKey: rest.slice(sep + 1),
  };
}

function normalizeStepRecord(
  raw: Record<string, unknown>,
  fallbackId?: string,
): StepSpec {
  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : fallbackId;
  const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : id ?? 'step';
  return {
    ...raw,
    ...(id ? { id } : {}),
    name,
  } as StepSpec;
}

function normalizeJobRecord(raw: Record<string, unknown>): JobSpec {
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .filter(isPlainRecord)
        .map((step, idx) => normalizeStepRecord(step, `step_${idx}`))
    : [];
  const runsOn =
    typeof raw.runsOn === 'string' && raw.runsOn.trim().length > 0
      ? raw.runsOn
      : 'sandbox';
  return {
    ...raw,
    runsOn,
    steps,
  } as JobSpec;
}

function collectBaseWorkflowNodeIds(spec: WorkflowSpec | null): Set<string> {
  const ids = new Set<string>();
  if (!spec) {
    return ids;
  }
  for (const [jobKey, job] of Object.entries(spec.jobs)) {
    ids.add(jobKey);
    ids.add(`job:${jobKey}`);
    for (const step of job.steps) {
      if (step.id) {
        ids.add(step.id);
        ids.add(`${jobKey}:${step.id}`);
        ids.add(`step:${jobKey}:${step.id}`);
      }
    }
  }
  return ids;
}

function collectSecretsFromRecord(value: unknown, target: Set<string>): void {
  if (!isPlainRecord(value)) {
    return;
  }
  if (Array.isArray(value.secrets)) {
    for (const entry of value.secrets) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        target.add(entry.trim());
      }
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

/**
 * Apply the accepted AI patch operations (with any operator tweaks merged) onto
 * a cloned effective `WorkflowSpec`, then derive permissions directly via
 * `deriveWorkflowPermissions(effectiveSpec)` so additions (including jobs with
 * `builtin:shell`) and removals accurately add/subtract capabilities.
 */
function applyAcceptedOpsToSpec(
  baseSpec: WorkflowSpec | null,
  ops: readonly AiGraphPatchOp[],
  acceptedIds: ReadonlySet<string>,
  tweaks: Readonly<Record<string, Record<string, unknown>>>,
): WorkflowSpec {
  const spec = cloneSpecForPatching(baseSpec);
  const declaredSecrets = new Set<string>(Array.isArray(spec.secrets) ? spec.secrets : []);
  const mutableJobs: Record<string, JobSpec> = { ...spec.jobs };

  for (const rawOp of ops) {
    const isAccepted =
      acceptedIds.has(rawOp.targetNodeId) || acceptedIds.has(rawOp.opId);
    if (!isAccepted) {
      continue;
    }
    const op = mergeOpWithTweak(rawOp, tweaks);
    const after = isPlainRecord(op.after) ? op.after : undefined;

    switch (op.kind) {
      case 'add_job': {
        const jobKey = parseJobKeyFromTargetNodeId(op.targetNodeId);
        if (after) {
          mutableJobs[jobKey] = normalizeJobRecord(after);
          collectSecretsFromRecord(after, declaredSecrets);
        }
        break;
      }
      case 'update_job': {
        const jobKey = parseJobKeyFromTargetNodeId(op.targetNodeId);
        if (after) {
          const existing = mutableJobs[jobKey];
          const merged = existing
            ? { ...(existing as unknown as Record<string, unknown>), ...after }
            : after;
          mutableJobs[jobKey] = normalizeJobRecord(merged);
          collectSecretsFromRecord(after, declaredSecrets);
        }
        break;
      }
      case 'remove_job': {
        const jobKey = parseJobKeyFromTargetNodeId(op.targetNodeId);
        delete mutableJobs[jobKey];
        break;
      }
      case 'add_step': {
        const target = parseStepTargetFromNodeId(op.targetNodeId);
        if (target && after) {
          const job = mutableJobs[target.jobKey] ?? normalizeJobRecord({ steps: [] });
          const nextStep = normalizeStepRecord(after, target.stepKey);
          const steps = [...job.steps];
          const idx = steps.findIndex((s) => s.id === nextStep.id);
          if (idx >= 0) {
            steps[idx] = nextStep;
          } else {
            steps.push(nextStep);
          }
          mutableJobs[target.jobKey] = { ...job, steps };
          collectSecretsFromRecord(after, declaredSecrets);
        }
        break;
      }
      case 'update_step': {
        const target = parseStepTargetFromNodeId(op.targetNodeId);
        if (target && after) {
          const job = mutableJobs[target.jobKey] ?? normalizeJobRecord({ steps: [] });
          const steps = [...job.steps];
          const idx = steps.findIndex((s) => s.id === target.stepKey);
          if (idx >= 0) {
            const existingStep = steps[idx] as unknown as Record<string, unknown>;
            steps[idx] = normalizeStepRecord({ ...existingStep, ...after }, target.stepKey);
          } else {
            steps.push(normalizeStepRecord(after, target.stepKey));
          }
          mutableJobs[target.jobKey] = { ...job, steps };
          collectSecretsFromRecord(after, declaredSecrets);
        }
        break;
      }
      case 'remove_step': {
        const target = parseStepTargetFromNodeId(op.targetNodeId);
        if (target && mutableJobs[target.jobKey]) {
          const job = mutableJobs[target.jobKey]!;
          mutableJobs[target.jobKey] = {
            ...job,
            steps: job.steps.filter((s) => s.id !== target.stepKey),
          };
        }
        break;
      }
      case 'move_step': {
        const target = parseStepTargetFromNodeId(op.targetNodeId);
        if (target && after) {
          const destJobKey =
            typeof after.jobKey === 'string'
              ? after.jobKey
              : typeof after.toJobKey === 'string'
                ? after.toJobKey
                : target.jobKey;
          const srcJob = mutableJobs[target.jobKey];
          const existingStep = srcJob?.steps.find((s) => s.id === target.stepKey);
          if (srcJob && destJobKey !== target.jobKey) {
            mutableJobs[target.jobKey] = {
              ...srcJob,
              steps: srcJob.steps.filter((s) => s.id !== target.stepKey),
            };
          }
          if (existingStep) {
            const destJob = mutableJobs[destJobKey] ?? normalizeJobRecord({ steps: [] });
            const destSteps = destJob.steps.filter((s) => s.id !== target.stepKey);
            destSteps.push(existingStep);
            mutableJobs[destJobKey] = { ...destJob, steps: destSteps };
          }
        }
        break;
      }
      case 'add_edge':
      case 'remove_edge': {
        if (after && typeof after.from === 'string' && typeof after.to === 'string') {
          const destJob = mutableJobs[after.to];
          if (destJob) {
            const needs = new Set(destJob.needs ?? []);
            if (op.kind === 'add_edge') {
              needs.add(after.from);
            } else {
              needs.delete(after.from);
            }
            mutableJobs[after.to] = { ...destJob, needs: [...needs] };
          }
        }
        break;
      }
      case 'update_trigger': {
        if (after) {
          (spec as { on: Record<string, unknown> }).on = {
            ...(spec.on as unknown as Record<string, unknown>),
            ...after,
          };
        }
        break;
      }
      case 'update_workflow_meta': {
        if (after) {
          collectSecretsFromRecord(after, declaredSecrets);
          if (
            after.isolation === 'strict' ||
            after.isolation === 'balanced' ||
            after.isolation === 'relaxed'
          ) {
            spec.isolation = after.isolation;
          }
          if (isPlainRecord(after.env)) {
            spec.env = { ...(spec.env ?? {}), ...(after.env as Record<string, string>) };
          }
        }
        break;
      }
    }
  }

  spec.jobs = mutableJobs;
  if (declaredSecrets.size > 0) {
    spec.secrets = [...declaredSecrets].sort();
  }
  return spec;
}

function deriveEffectivePermissionsForOps(
  baseSpec: WorkflowSpec | null,
  ops: readonly AiGraphPatchOp[],
  acceptedNodeIds: ReadonlySet<string>,
  tweaks: Readonly<Record<string, Record<string, unknown>>>,
): DerivedPermissionsSummary {
  const effectiveSpec = applyAcceptedOpsToSpec(baseSpec, ops, acceptedNodeIds, tweaks);
  return deriveWorkflowPermissions(effectiveSpec);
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
  baseNodeIds: ReadonlySet<string>,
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
        continue;
      }
      // Not in proposal ops: must exist in the base workflow and NOT be explicitly rejected.
      if (rejectedIds.has(depId) || !baseNodeIds.has(depId)) {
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
  createNew?: boolean;
  ops?: unknown[];
  operations?: unknown[];
  rawYaml?: string;
}

interface ReviewProposalBody {
  acceptNodeIds?: string[];
  rejectNodeIds?: string[];
  tweaks?: Record<string, Record<string, unknown>>;
  expectedRevision?: number;
  expectedDigest?: string;
}

interface ApproveProposalBody {
  expectedDigest?: string;
  expectedRevision?: number;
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
    `/api/v1${AUTHORING_ROUTES.AI_PROPOSALS}`,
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
      const seenOpIds = new Set<string>();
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
        if (seenOpIds.has(parsed.data.opId)) {
          return sendProposalError(
            reply,
            400,
            'DUPLICATE_PROPOSAL_OP_ID',
            `Duplicate operation ID "${parsed.data.opId}" in AI proposal.`,
          );
        }
        seenOpIds.add(parsed.data.opId);
        parsedOps.push(parsed.data);
      }

      const createNew = body.createNew === true;
      const disk = await readWorkflowDiskSource(workflowsDir, workflowId);

      let baseYaml: string;
      let baseDocumentHash: string;

      if (createNew) {
        if (disk) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_CONFLICT',
            `Workflow "${workflowId}" already exists on disk; omit createNew to propose edits against disk source.`,
            { currentDocumentHash: disk.documentHash },
          );
        }
        baseYaml = typeof body.rawYaml === 'string' ? body.rawYaml : '';
        baseDocumentHash = sha256Hex(baseYaml);
      } else {
        if (!disk) {
          return sendProposalError(
            reply,
            404,
            'KB_RUNTIME_WORKFLOW_NOT_FOUND',
            `Workflow "${workflowId}" not found on disk. Pass createNew: true for an initial draft.`,
          );
        }
        if (
          typeof body.baseDocumentHash === 'string' &&
          body.baseDocumentHash.trim().length > 0 &&
          body.baseDocumentHash.trim() !== disk.documentHash
        ) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_STALE',
            'Supplied baseDocumentHash does not match current workflow source on disk.',
            {
              suppliedBaseDocumentHash: body.baseDocumentHash.trim(),
              currentDocumentHash: disk.documentHash,
            },
          );
        }
        if (typeof body.rawYaml === 'string' && sha256Hex(body.rawYaml) !== disk.documentHash) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_STALE',
            'Supplied rawYaml does not match current workflow source on disk.',
            { currentDocumentHash: disk.documentHash },
          );
        }
        baseYaml = disk.rawYaml;
        baseDocumentHash = disk.documentHash;
      }

      const proposedBy =
        identity.kind === 'identity'
          ? identity.auth.source === 'api-token'
            ? identity.auth.tokenId ?? identity.auth.userId
            : identity.auth.userId
          : typeof body.proposedBy === 'string' && body.proposedBy.trim().length > 0
            ? body.proposedBy.trim()
            : 'agent:local';

      const parsedBase = baseYaml ? parseBaseSpec(baseYaml) : { spec: null, permissions: emptyPermissions() };
      const basePermissions = parsedBase.permissions;
      const baseNodeIds = collectBaseWorkflowNodeIds(parsedBase.spec);
      const acceptedNodeIds = [...new Set(parsedOps.map((op) => op.targetNodeId))];
      const rejectedNodeIds: string[] = [];
      const tweaks: Record<string, Record<string, unknown>> = {};
      const expandedAccepted = new Set<string>(acceptedNodeIds);
      for (const op of parsedOps) {
        if (expandedAccepted.has(op.targetNodeId)) {
          expandedAccepted.add(op.opId);
        }
      }

      const unresolvedOnCreate = validateDependencyClosure(
        parsedOps,
        expandedAccepted,
        new Set<string>(),
        baseNodeIds,
      );
      if (unresolvedOnCreate.length > 0) {
        return sendProposalError(
          reply,
          422,
          'UNRESOLVED_PROPOSAL_DEPENDENCY',
          `Operation "${unresolvedOnCreate[0]!.targetNodeId}" depends on missing node/op "${unresolvedOnCreate[0]!.missingDependencyId}".`,
          { unresolvedDependencies: unresolvedOnCreate },
        );
      }

      const derivedPermissions = deriveEffectivePermissionsForOps(
        parsedBase.spec,
        parsedOps,
        expandedAccepted,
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
        revision: 1,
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
    `/api/v1${AUTHORING_ROUTES.AI_PROPOSALS}`,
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
    `/api/v1${AUTHORING_ROUTES.AI_PROPOSAL_REVIEW}`,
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
      if (body.expectedRevision !== undefined && body.expectedRevision !== existing.revision) {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_CONFLICT',
          'Proposal revision has changed concurrently. Reload and retry review.',
          { currentRevision: existing.revision, currentDigest: existing.proposalDigest },
        );
      }
      if (body.expectedDigest !== undefined && body.expectedDigest !== existing.proposalDigest) {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_DIGEST_MISMATCH',
          'Proposal digest has changed concurrently. Reload and retry review.',
          { currentRevision: existing.revision, currentDigest: existing.proposalDigest },
        );
      }

      const diskForReview = await readWorkflowDiskSource(workflowsDir, workflowId);
      const baseSpecForReview = diskForReview ? parseBaseSpec(diskForReview.rawYaml).spec : null;
      const baseNodeIdsForReview = collectBaseWorkflowNodeIds(baseSpecForReview);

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
        baseNodeIdsForReview,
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
        baseSpecForReview,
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
        revision: existing.revision + 1,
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

      const saved = await store.updateIfMatch(
        existing.revision,
        existing.proposalDigest,
        updated,
      );
      if (!saved) {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_CONFLICT',
          'Proposal was modified concurrently while applying review updates. Reload and retry.',
        );
      }
      return {
        ok: true,
        proposal: updated,
        approvalInvalidated: invalidatedPriorApproval,
      };
    },
  );

  // POST /api/v1/workflows/:id/ai-proposals/:proposalId/approve
  server.post<{ Params: ProposalParams; Body: ApproveProposalBody }>(
    `/api/v1${AUTHORING_ROUTES.AI_PROPOSAL_APPROVE}`,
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
      if (body.expectedRevision !== undefined && body.expectedRevision !== existing.revision) {
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_CONFLICT',
          'Proposal revision has changed concurrently. Re-review before approving.',
          { currentRevision: existing.revision, currentDigest: existing.proposalDigest },
        );
      }

      // Fresh disk CAS check against baseDocumentHash.
      const disk = await readWorkflowDiskSource(workflowsDir, workflowId);
      if (!disk || disk.documentHash !== existing.baseDocumentHash) {
        const staleProposal: AiProposalRecord = {
          ...existing,
          revision: existing.revision + 1,
          status: 'stale',
          updatedAt: new Date().toISOString(),
        };
        await store.updateIfMatch(existing.revision, existing.proposalDigest, staleProposal);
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
      const baseSpecForApprove = parseBaseSpec(disk.rawYaml).spec;
      const baseNodeIdsForApprove = collectBaseWorkflowNodeIds(baseSpecForApprove);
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
      const unresolved = validateDependencyClosure(
        existing.ops,
        expandedAccepted,
        expandedRejected,
        baseNodeIdsForApprove,
      );
      if (unresolved.length > 0) {
        return sendProposalError(
          reply,
          422,
          'UNRESOLVED_PROPOSAL_DEPENDENCY',
          `Cannot approve proposal with unresolved dependency "${unresolved[0]!.missingDependencyId}".`,
          { unresolvedDependencies: unresolved },
        );
      }

      // Write draft patch artifact atomically ONLY after conditional CAS wins.
      const approvedAt = new Date().toISOString();
      const draftFileName = `${workflowId}.${proposalId}.draft.json`;
      const draftAbsolutePath = join(draftsDir, draftFileName);
      const draftPatchPath = `.kb/workflows/.drafts/${draftFileName}`;
      const effectiveOps = existing.ops
        .filter((op) => expandedAccepted.has(op.opId) || expandedAccepted.has(op.targetNodeId))
        .map((op) => mergeOpWithTweak(op, existing.tweaks));

      await mkdir(draftsDir, { recursive: true });
      const tmpPath = join(draftsDir, `.${draftFileName}.${randomUUID()}.tmp`);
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

      const approvalReceipt: AiProposalApprovalReceipt = {
        approvedBy: approverId,
        approvedAt,
        proposalDigest: existing.proposalDigest,
        baseDocumentHash: existing.baseDocumentHash,
        draftPatchPath,
      };

      const approved: AiProposalRecord = {
        ...existing,
        revision: existing.revision + 1,
        status: 'approved',
        approvalInvalidated: false,
        approvedBy: approverId,
        approvedAt,
        approvalReceipt,
        draftPatchPath,
        updatedAt: approvedAt,
      };

      const committed = await store.updateIfMatch(
        existing.revision,
        existing.proposalDigest,
        approved,
      );
      if (!committed) {
        await unlink(tmpPath).catch(() => undefined);
        return sendProposalError(
          reply,
          409,
          'PROPOSAL_CONFLICT',
          'Concurrent approval or review modified this proposal. Reload and re-review before approving.',
        );
      }

      try {
        await rename(tmpPath, draftAbsolutePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }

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
