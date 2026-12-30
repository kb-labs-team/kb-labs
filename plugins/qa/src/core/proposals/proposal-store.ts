import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  PluginContextV3,
} from '@kb-labs/sdk';
import {
  QA_COLLECTIONS,
  QA_ERROR_CODES,
  type QAApprovalReceipt,
  type QACreateProposalInput,
  type QADecideProposalInput,
  type QADecideProposalResponse,
  type QAProposal,
  type QAProposalOption,
  type QAProposalStatus,
  type QAProposalTrigger,
} from '../../contracts/index.js';
import { sha256Hex } from '../config/resolve-config.js';
import { resolveModuleForPath } from '../modules/module-map.js';

export class QAProductError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly hint: string;
  readonly details?: Record<string, string>;

  constructor(options: {
    code: string;
    statusCode: number;
    message: string;
    hint: string;
    details?: Record<string, string>;
  }) {
    super(options.message);
    this.name = 'QAProductError';
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.hint = options.hint;
    this.details = options.details;
  }
}

interface QAProposalDoc extends BaseDocument {
  tenantId: string;
  projectId: string;
  repositoryId: string;
  targetKey: string;
  caseId?: string;
  stepId?: string;
  surfaceId?: string;
  module: string;
  title: string;
  reason: string;
  trigger: QAProposalTrigger;
  proposedDiff?: string;
  options: QAProposalOption[];
  selectedOption?: string;
  decisionNote?: string;
  baseSha?: string;
  headSha?: string;
  changeDigest: string;
  policyDigest: string;
  authorPrincipalId: string;
  authorPrincipalType: string;
  authorSource?: string;
  authorUserId?: string;
  decidedByPrincipalId?: string;
  decidedByUserId?: string;
  decidedAt?: string;
  activityId?: string;
  interactionId?: string;
  approvalReceipt?: QAApprovalReceipt;
  status: QAProposalStatus;
  revision: number;
}

interface QAApprovalDoc extends BaseDocument, QAApprovalReceipt {}

const ensuredDatabases = new WeakSet<object>();

function requireDocumentDatabase(db: IDocumentDatabase | undefined): IDocumentDatabase {
  if (!db) {
    throw new QAProductError({
      code: 'KB_ADAPTER_NOT_CONFIGURED',
      statusCode: 503,
      message: 'Platform documentDatabase adapter is required for QA proposals and approvals.',
      hint: 'Configure platform.adapters.documentDatabase in kb.config.jsonc.',
    });
  }
  return db;
}

async function getReadyProposalDatabase(db: IDocumentDatabase | undefined): Promise<IDocumentDatabase> {
  const database = requireDocumentDatabase(db);
  if (!ensuredDatabases.has(database)) {
    const maybeEnsure = (database as { ensureCollection?: (name: string) => Promise<void> }).ensureCollection;
    if (typeof maybeEnsure === 'function') {
      await maybeEnsure.call(database, QA_COLLECTIONS.PROPOSALS);
      await maybeEnsure.call(database, QA_COLLECTIONS.APPROVALS);
    }
    ensuredDatabases.add(database);
  }
  return database;
}

function toProposalDto(doc: QAProposalDoc): QAProposal {
  return {
    id: doc.id,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    repositoryId: doc.repositoryId,
    ...(doc.caseId ? { caseId: doc.caseId } : {}),
    ...(doc.stepId ? { stepId: doc.stepId } : {}),
    ...(doc.surfaceId ? { surfaceId: doc.surfaceId } : {}),
    module: doc.module,
    title: doc.title,
    reason: doc.reason,
    trigger: doc.trigger,
    ...(doc.proposedDiff ? { proposedDiff: doc.proposedDiff } : {}),
    options: doc.options,
    ...(doc.selectedOption ? { selectedOption: doc.selectedOption } : {}),
    ...(doc.decisionNote ? { decisionNote: doc.decisionNote } : {}),
    ...(doc.baseSha ? { baseSha: doc.baseSha } : {}),
    ...(doc.headSha ? { headSha: doc.headSha } : {}),
    changeDigest: doc.changeDigest,
    policyDigest: doc.policyDigest,
    authorPrincipalId: doc.authorPrincipalId,
    authorPrincipalType: doc.authorPrincipalType,
    ...(doc.authorSource ? { authorSource: doc.authorSource } : {}),
    ...(doc.authorUserId ? { authorUserId: doc.authorUserId } : {}),
    ...(doc.decidedByPrincipalId ? { decidedByPrincipalId: doc.decidedByPrincipalId } : {}),
    ...(doc.decidedByUserId ? { decidedByUserId: doc.decidedByUserId } : {}),
    ...(doc.decidedAt ? { decidedAt: doc.decidedAt } : {}),
    ...(doc.activityId ? { activityId: doc.activityId } : {}),
    ...(doc.interactionId ? { interactionId: doc.interactionId } : {}),
    ...(doc.approvalReceipt ? { approvalReceipt: doc.approvalReceipt } : {}),
    status: doc.status,
    revision: doc.revision,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

function defaultProposalOptions(trigger: QAProposalTrigger): QAProposalOption[] {
  switch (trigger) {
    case 'scope_relaxation':
      return [
        {
          value: 'move_outside_release',
          label: 'Move case outside current release',
          description: 'Exclude this case from the active Release 1 verdict and track it as post-release backlog.',
          recommended: true,
        },
        {
          value: 'keep_in_release',
          label: 'Keep in release and fix implementation',
          description: 'Retain full Release 1 gating and require passing E2E/Journey evidence.',
        },
      ];
    case 'unmapped_surface':
      return [
        {
          value: 'author_case',
          label: 'Create product case for surface',
          description: 'Accept the proposed scenario contract and require protective test coverage.',
          recommended: true,
        },
        {
          value: 'mark_internal',
          label: 'Classify surface as internal',
          description: 'Keep outside public release obligations with scope: internal.',
        },
      ];
    case 'new_case':
      return [
        {
          value: 'accept_new_case',
          label: 'Accept new product case',
          description: 'Add the scenario to the product catalog under the declared release scope.',
          recommended: true,
        },
      ];
    case 'expectation_change':
    default:
      return [
        {
          value: 'update_expectation',
          label: 'Accept updated case expectation',
          description: 'Authorize the new user-visible outcome for this exact change digest.',
          recommended: true,
        },
        {
          value: 'keep_current_contract',
          label: 'Keep existing case expectation',
          description: 'Reject weakening the product contract and fix the implementation instead.',
        },
      ];
  }
}

export function resolveScopeContext(ctx: Pick<PluginContextV3, 'projectId' | 'tenantId' | 'cwd' | 'caller'>): {
  tenantId: string;
  projectId: string;
  repositoryId: string;
} {
  const tenantId = ctx.tenantId ?? ctx.caller?.tenantId ?? 'local';
  const projectId = ctx.projectId ?? ctx.caller?.projectId ?? `prj_${sha256Hex(ctx.cwd).slice(0, 12)}`;
  const repositoryId = sha256Hex(ctx.cwd).slice(0, 16);
  return { tenantId, projectId, repositoryId };
}

/**
 * Enforce Tier-2 `plugin:@kb-labs/qa:decide` AND verified human Studio `browser-session`
 * operator assurance (`ADR-0061` / `ADR-0063`). Rejects CLI/MCP, `api-token` PATs (even with `*`),
 * CLI JWTs, automation principals, and human self-approval in `secured` mode.
 */
export function assertBrowserDecisionOperator(
  ctx: PluginContextV3,
  proposal: QAProposalDoc,
): void {
  ctx.caller.requirePermission('decide');

  if (ctx.hostContext.host !== 'rest') {
    throw new QAProductError({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
      message: 'Proposal decisions can only be submitted from the Studio web interface.',
      hint: 'Open Studio /p/qa?tab=review in an authenticated browser session to accept or defer this proposal.',
    });
  }

  const headers = Object.fromEntries(
    Object.entries(ctx.hostContext.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const authHeader = headers.authorization ?? '';
  const isSecured =
    ctx.runtimeMode === 'secured' ||
    ctx.hostContext.securedMode === true ||
    ctx.caller.principalType !== 'local';

  // Reject API tokens (including kbl_pat_* with wildcard `*`) and agent headers unconditionally
  if (
    ctx.caller.source === 'api-token' ||
    ctx.caller.source === 'cli-jwt' ||
    ctx.caller.source === 'automation' ||
    /^bearer\s+kbl_pat_/i.test(authHeader) ||
    Boolean(headers['x-kb-agent-client'])
  ) {
    throw new QAProductError({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
      message: 'API tokens and CLI/agent credentials cannot approve QA case proposals.',
      hint: 'Sign in to Studio in your browser as a project administrator to review case changes.',
    });
  }

  if (isSecured) {
    if (
      !ctx.caller.authenticated ||
      ctx.caller.principalType !== 'user' ||
      ctx.caller.source !== 'browser-session'
    ) {
      throw new QAProductError({
        code: 'KB_AUTH_FORBIDDEN',
        statusCode: 403,
        message: 'Proposal decisions in secured mode require an authenticated human browser session.',
        hint: 'Sign in to Studio via browser session with a project administrator account.',
      });
    }

    // Prevent human self-approval in secured mode, while allowing an owner's browser session
    // to approve an agent/API-token proposal created on their behalf.
    if (
      proposal.authorPrincipalType === 'user' &&
      proposal.authorSource === 'browser-session' &&
      proposal.authorUserId &&
      ctx.caller.userId &&
      proposal.authorUserId === ctx.caller.userId
    ) {
      throw new QAProductError({
        code: 'KB_AUTH_FORBIDDEN',
        statusCode: 403,
        message: 'Self-approval of human-authored proposals is disabled in secured team mode.',
        hint: 'Ask another project administrator to review and accept this case proposal.',
      });
    }
    return;
  }

  // Local mode: verify browser origin / fetch metadata or host approval gate, rejecting raw headless scripts
  const hasBrowserSignal = Boolean(
    headers.origin ||
      headers['sec-fetch-mode'] ||
      headers['sec-fetch-site'] ||
      headers['x-kb-studio-browser'] ||
      ctx.hostContext.canApprove === true,
  );
  if (!hasBrowserSignal || /^bearer\s+/i.test(authHeader)) {
    throw new QAProductError({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
      message: 'Local proposal decisions require an active Studio browser session.',
      hint: 'Open Studio /p/qa?tab=review in your browser to accept or defer this proposal.',
    });
  }
}

type ProposalScopeContext = Pick<
  PluginContextV3,
  'projectId' | 'tenantId' | 'cwd' | 'caller' | 'platform'
> &
  Partial<Pick<PluginContextV3, 'runtimeMode' | 'hostContext'>>;

type PluginActivityApi = NonNullable<PluginContextV3['platform']['activity']>;

const ACTIVITY_PROPOSAL_CHOICES = ['Accept', 'Defer'] as const;

const proposalTargetLocks = new Map<string, Promise<void>>();

async function withProposalTargetLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = proposalTargetLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const chained = previous.then(() => current, () => current);
  proposalTargetLocks.set(lockKey, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (proposalTargetLocks.get(lockKey) === chained) {
      proposalTargetLocks.delete(lockKey);
    }
  }
}

function isSecuredProposalContext(ctx: ProposalScopeContext): boolean {
  return (
    ctx.runtimeMode === 'secured' ||
    Boolean(ctx.hostContext && 'securedMode' in ctx.hostContext && ctx.hostContext.securedMode === true) ||
    ctx.caller.principalType !== 'local'
  );
}

function callerHasDecidePermission(ctx: ProposalScopeContext): boolean {
  if (typeof ctx.caller?.hasPermission === 'function') {
    return ctx.caller.hasPermission('decide');
  }
  return false;
}

function isSameCallerActor(
  actorId: string | undefined,
  caller: ProposalScopeContext['caller'],
): boolean {
  if (!actorId || !caller) {
    return false;
  }
  if (actorId === caller.principalId) {
    return true;
  }
  if (caller.userId) {
    return actorId === caller.userId || actorId === `user:${caller.userId}`;
  }
  return false;
}

function isMachineActorId(actorId: string | undefined): boolean {
  if (!actorId) {
    return false;
  }
  return (
    actorId.startsWith('token:') ||
    actorId.startsWith('agent:') ||
    actorId.startsWith('service:') ||
    actorId.startsWith('pat:')
  );
}

function truncateAtWordBoundary(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  const slice = collapsed.slice(0, maxLength);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLength * 0.55) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[.,;:—–-]+$/, '').trim()}…`;
}

function summarizeProposalHeadline(reason: string, maxLength = 140): string {
  const firstLine = reason.split(/\r?\n/).find((line) => line.trim().length > 0) ?? reason;
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  const sentenceBreak = collapsed.search(/[.!?]\s+/);
  const lead =
    sentenceBreak > 16 ? collapsed.slice(0, sentenceBreak).trim() : collapsed.replace(/\.$/, '');
  return truncateAtWordBoundary(lead, maxLength);
}

function cleanSurfaceLabel(surfaceId: string): string {
  return surfaceId
    .trim()
    .replace(/^(?:cli|rest|http|plugin|adapter|kb-create|e2e):/i, '')
    .trim();
}

function buildProposalActivityPrompt(options: {
  targetLabel: string;
  reason: string;
  proposedDiff?: string;
}): string {
  const diffLines = options.proposedDiff
    ? options.proposedDiff
        .split(/\r?\n/)
        .slice(0, 8)
        .join('\n')
    : '';
  const parts = [`${options.targetLabel} — ${truncateAtWordBoundary(options.reason, 280)}`];
  if (diffLines) {
    parts.push(diffLines.slice(0, 360));
  }
  return parts.join('\n\n');
}

function isSameHumanAuthor(actorId: string | undefined, proposal: QAProposalDoc): boolean {
  if (!actorId) {
    return false;
  }
  if (actorId === proposal.authorPrincipalId) {
    return true;
  }
  if (proposal.authorUserId) {
    return actorId === proposal.authorUserId || actorId === `user:${proposal.authorUserId}`;
  }
  return false;
}

async function openLinkedProposalActivity(options: {
  activity: PluginActivityApi | undefined;
  proposal: QAProposalDoc;
}): Promise<{ activityId: string; interactionId: string } | null> {
  const { activity, proposal } = options;
  if (!activity || typeof activity.create !== 'function') {
    return null;
  }
  try {
    const targetLabel = proposal.stepId ?? proposal.caseId ?? proposal.surfaceId ?? proposal.targetKey;
    const references = [
      {
        label: 'Open in QA Review',
        entityRef: { kind: 'qa-proposal', id: proposal.id },
      },
      ...(proposal.caseId
        ? [{ label: proposal.caseId, entityRef: { kind: 'qa-case', id: proposal.caseId } }]
        : []),
    ];
    const created = await activity.create({
      title: `QA case review · ${targetLabel}`,
      requestKey: `qa-proposal:${proposal.id}:create`,
      references,
    });
    await activity.update({
      id: created.id,
      expectedVersion: created.version,
      requestKey: `qa-proposal:${proposal.id}:waiting`,
      patch: {
        status: 'waiting',
        summary: proposal.reason.slice(0, 240),
      },
    });
    const interaction = await activity.openInteraction({
      activityId: created.id,
      kind: 'choice',
      operatorOnly: true,
      choices: [...ACTIVITY_PROPOSAL_CHOICES],
      inputSchema: { type: 'string', enum: [...ACTIVITY_PROPOSAL_CHOICES] },
      prompt: buildProposalActivityPrompt({
        targetLabel,
        reason: proposal.reason,
        proposedDiff: proposal.proposedDiff,
      }),
      requestKey: `qa-proposal:${proposal.id}:interaction`,
    });
    if ((interaction as { operatorOnly?: boolean }).operatorOnly === false) {
      return null;
    }
    return { activityId: created.id, interactionId: interaction.id };
  } catch {
    return null;
  }
}

async function rejectAndReopenProposalInteraction(options: {
  activity: PluginActivityApi;
  database: IDocumentDatabase;
  projectId: string;
  proposal: QAProposalDoc;
  interactionId: string;
  receiptId: string;
  reasonTag: string;
}): Promise<void> {
  const { activity, database, projectId, proposal, interactionId, receiptId, reasonTag } = options;
  await activity
    .acknowledgeInteraction(
      interactionId,
      'rejected',
      `qa-proposal:${proposal.id}:${reasonTag}:${receiptId}`,
    )
    .catch(() => undefined);
  if (!proposal.activityId) {
    return;
  }
  try {
    const targetLabel =
      proposal.stepId ?? proposal.caseId ?? proposal.surfaceId ?? proposal.targetKey;
    const reopened = await activity.openInteraction({
      activityId: proposal.activityId,
      kind: 'choice',
      operatorOnly: true,
      choices: [...ACTIVITY_PROPOSAL_CHOICES],
      inputSchema: { type: 'string', enum: [...ACTIVITY_PROPOSAL_CHOICES] },
      prompt: buildProposalActivityPrompt({
        targetLabel,
        reason: proposal.reason,
        proposedDiff: proposal.proposedDiff,
      }),
      requestKey: `qa-proposal:${proposal.id}:reopen:${randomUUID()}`,
    });
    if ((reopened as { operatorOnly?: boolean }).operatorOnly === false) {
      return;
    }
    await database.updateOne<QAProposalDoc>(
      QA_COLLECTIONS.PROPOSALS,
      {
        id: proposal.id,
        projectId,
        status: 'pending',
        interactionId,
        revision: proposal.revision,
      },
      { $set: { interactionId: reopened.id, revision: proposal.revision + 1 } },
    );
  } catch {
    // Keep proposal pending for QA Review decision.
  }
}

async function ensureApprovalReceiptPersisted(
  database: IDocumentDatabase,
  receipt: QAApprovalReceipt,
): Promise<void> {
  const existing = await database.find<QAApprovalDoc>(
    QA_COLLECTIONS.APPROVALS,
    { projectId: receipt.projectId, proposalId: receipt.proposalId },
    { limit: 1 },
  );
  if (existing.length === 0) {
    await database.insertOne<QAApprovalDoc>(QA_COLLECTIONS.APPROVALS, receipt);
  }
}

async function closeLinkedProposalActivity(options: {
  activity: PluginActivityApi | undefined;
  activityId?: string;
  interactionId?: string;
  terminalStatus: 'completed' | 'cancelled';
  outcome: string;
  summary: string;
}): Promise<void> {
  const { activity, activityId, interactionId, terminalStatus, outcome, summary } = options;
  if (!activity || !activityId || typeof activity.read !== 'function') {
    return;
  }
  try {
    if (interactionId && typeof activity.pullAnswers === 'function') {
      const pulled = await activity.pullAnswers({ id: interactionId, pageSize: 10 }).catch(() => ({ records: [] }));
      for (const rec of pulled.records) {
        await activity
          .acknowledgeInteraction(
            interactionId,
            'acknowledged',
            `qa-proposal:${activityId}:close-ack:${rec.id}`,
          )
          .catch(() => undefined);
      }
    }
    const current = await activity.read(activityId);
    if (
      current.record.recordType === 'activity' &&
      !['completed', 'failed', 'cancelled'].includes(current.record.status)
    ) {
      await activity.update({
        id: activityId,
        expectedVersion: current.record.version,
        requestKey: `qa-proposal:${activityId}:close:${terminalStatus}:${current.record.version}`,
        patch: {
          status: terminalStatus,
          outcome,
          summary: summary.slice(0, 240),
        },
      });
    }
  } catch {
    // Non-fatal: proposal decision in documentDatabase remains authoritative.
  }
}

async function reconcileProposalActivityAnswers(ctx: ProposalScopeContext): Promise<void> {
  const activity = ctx.platform?.activity;
  if (!activity || typeof activity.pullAnswers !== 'function') {
    return;
  }
  const { tenantId, projectId } = resolveScopeContext(ctx);
  const database = await getReadyProposalDatabase(ctx.platform?.documentDatabase);
  const pendingDocs = await database.find<QAProposalDoc>(
    QA_COLLECTIONS.PROPOSALS,
    { tenantId, projectId, status: 'pending' },
    { sort: { createdAt: -1 }, limit: 200 },
  );
  const byInteractionId = new Map<string, QAProposalDoc>();
  for (const doc of pendingDocs) {
    if (doc.interactionId) {
      byInteractionId.set(doc.interactionId, doc);
    }
  }
  if (byInteractionId.size === 0) {
    return;
  }

  let pulledRecords: Array<{
    id: string;
    activityId: string;
    interactionId?: string;
    answer: unknown;
    actorId?: string;
  }> = [];
  try {
    const pulled = await activity.pullAnswers({ pageSize: 100 });
    pulledRecords = pulled.records;
  } catch {
    return;
  }

  const isSecured = isSecuredProposalContext(ctx);
  const canCallerDecideInSecured =
    callerHasDecidePermission(ctx) &&
    ctx.caller.authenticated === true &&
    ctx.caller.principalType === 'user' &&
    ctx.caller.source === 'browser-session';

  for (const record of pulledRecords) {
    if (!record.interactionId) {
      continue;
    }
    const proposal = byInteractionId.get(record.interactionId);
    if (!proposal) {
      continue;
    }
    const rawAnswer = typeof record.answer === 'string' ? record.answer.trim().toLowerCase() : '';
    if (rawAnswer !== 'accept' && rawAnswer !== 'defer') {
      await activity
        .acknowledgeInteraction(
          record.interactionId,
          'rejected',
          `qa-proposal:${proposal.id}:invalid:${record.id}`,
        )
        .catch(() => undefined);
      continue;
    }

    if (isMachineActorId(record.actorId)) {
      await rejectAndReopenProposalInteraction({
        activity,
        database,
        projectId,
        proposal,
        interactionId: record.interactionId,
        receiptId: record.id,
        reasonTag: 'machine-reject',
      });
      continue;
    }

    if (isSecured) {
      // Reject missing actor identity immediately
      if (!record.actorId) {
        await rejectAndReopenProposalInteraction({
          activity,
          database,
          projectId,
          proposal,
          interactionId: record.interactionId,
          receiptId: record.id,
          reasonTag: 'missing-actor-reject',
        });
        continue;
      }

      // Reject self-approval of human-authored proposals in secured mode immediately (even when polled by another admin)
      if (
        proposal.authorPrincipalType === 'user' &&
        proposal.authorSource === 'browser-session' &&
        isSameHumanAuthor(record.actorId, proposal)
      ) {
        await rejectAndReopenProposalInteraction({
          activity,
          database,
          projectId,
          proposal,
          interactionId: record.interactionId,
          receiptId: record.id,
          reasonTag: 'self-reject',
        });
        continue;
      }

      // Activity receipts do not carry Tier-2 RBAC grants: only finalize or RBAC-reject when the
      // answering actor's own verified CallerContext is present (never vouch for another actor's role).
      if (!isSameCallerActor(record.actorId, ctx.caller)) {
        continue;
      }

      if (!canCallerDecideInSecured) {
        await rejectAndReopenProposalInteraction({
          activity,
          database,
          projectId,
          proposal,
          interactionId: record.interactionId,
          receiptId: record.id,
          reasonTag: 'rbac-reject',
        });
        continue;
      }
    }

    const nextStatus: QAProposalStatus = rawAnswer === 'accept' ? 'accepted' : 'deferred';
    const selectedOption =
      proposal.options.find((o) => o.recommended)?.value ?? proposal.options[0]?.value ?? 'default';
    const decidedAt = new Date().toISOString();
    const decidedByPrincipalId = record.actorId ?? 'studio:operator';
    const decidedByUserId = record.actorId?.startsWith('user:')
      ? record.actorId.slice('user:'.length)
      : undefined;

    let approvalReceipt: QAApprovalReceipt | undefined;
    if (nextStatus === 'accepted') {
      const receiptCore = {
        schema: 'kb.qa-approval/v1' as const,
        proposalId: proposal.id,
        repositoryId: proposal.repositoryId,
        projectId: proposal.projectId,
        ...(proposal.caseId ? { caseId: proposal.caseId } : {}),
        ...(proposal.surfaceId ? { surfaceId: proposal.surfaceId } : {}),
        changeDigest: proposal.changeDigest,
        policyDigest: proposal.policyDigest,
        selectedOption,
        decidedByPrincipalId,
        ...(decidedByUserId ? { decidedByUserId } : {}),
        decidedAt,
      };
      approvalReceipt = {
        ...receiptCore,
        receiptDigest: sha256Hex(JSON.stringify(receiptCore)),
      };
    }

    const updated = await database.updateOne<QAProposalDoc>(
      QA_COLLECTIONS.PROPOSALS,
      {
        id: proposal.id,
        projectId,
        status: 'pending',
        revision: proposal.revision,
        changeDigest: proposal.changeDigest,
      },
      {
        $set: {
          status: nextStatus,
          selectedOption,
          decidedByPrincipalId,
          ...(decidedByUserId ? { decidedByUserId } : {}),
          decidedAt,
          ...(approvalReceipt ? { approvalReceipt } : {}),
          revision: proposal.revision + 1,
        },
      },
    );

    if (updated && approvalReceipt) {
      await ensureApprovalReceiptPersisted(database, approvalReceipt);
    }

    await activity
      .acknowledgeInteraction(
        record.interactionId,
        'acknowledged',
        `qa-proposal:${proposal.id}:ack:${record.id}`,
      )
      .catch(() => undefined);

    await closeLinkedProposalActivity({
      activity,
      activityId: proposal.activityId,
      terminalStatus: nextStatus === 'accepted' ? 'completed' : 'cancelled',
      outcome: nextStatus,
      summary:
        nextStatus === 'accepted'
          ? 'Proposal accepted in Activity Center and approval receipt issued.'
          : 'Proposal deferred in Activity Center.',
    });
  }
}

export async function listQAProposals(options: {
  ctx: ProposalScopeContext;
  status?: QAProposalStatus;
  caseId?: string;
  limit?: number;
}): Promise<{ pendingCount: number; decidedCount: number; items: QAProposal[] }> {
  await reconcileProposalActivityAnswers(options.ctx);
  const { tenantId, projectId } = resolveScopeContext(options.ctx);
  const database = await getReadyProposalDatabase(options.ctx.platform?.documentDatabase);
  const allDocs = await database.find<QAProposalDoc>(
    QA_COLLECTIONS.PROPOSALS,
    { tenantId, projectId },
    { sort: { createdAt: -1 }, limit: 500 },
  );

  const pendingCount = allDocs.filter((d) => d.status === 'pending').length;
  const decidedCount = allDocs.filter((d) => d.status === 'accepted' || d.status === 'deferred').length;

  const filtered = allDocs.filter((doc) => {
    if (options.status && doc.status !== options.status) {
      return false;
    }
    if (options.caseId && doc.caseId !== options.caseId) {
      return false;
    }
    return true;
  });

  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  return {
    pendingCount,
    decidedCount,
    items: filtered.slice(0, limit).map(toProposalDto),
  };
}

export async function getQAProposalById(options: {
  ctx: ProposalScopeContext;
  proposalId: string;
}): Promise<QAProposal> {
  await reconcileProposalActivityAnswers(options.ctx);
  const { tenantId, projectId } = resolveScopeContext(options.ctx);
  const database = await getReadyProposalDatabase(options.ctx.platform?.documentDatabase);
  const doc = await database.findById<QAProposalDoc>(QA_COLLECTIONS.PROPOSALS, options.proposalId);
  if (!doc || doc.projectId !== projectId || doc.tenantId !== tenantId) {
    throw new QAProductError({
      code: QA_ERROR_CODES.PROPOSAL_NOT_FOUND,
      statusCode: 404,
      message: `Proposal "${options.proposalId}" was not found in this project.`,
      hint: 'Refresh the Review queue and select an active proposal.',
    });
  }
  return toProposalDto(doc);
}

export async function listAcceptedApprovalReceipts(options: {
  ctx: ProposalScopeContext;
}): Promise<QAApprovalReceipt[]> {
  if (!options.ctx.platform?.documentDatabase) {
    return [];
  }
  let docs: QAApprovalDoc[];
  let acceptedProposals: QAProposalDoc[] = [];
  let database: IDocumentDatabase;
  try {
    await reconcileProposalActivityAnswers(options.ctx);
    const { projectId } = resolveScopeContext(options.ctx);
    database = await getReadyProposalDatabase(options.ctx.platform.documentDatabase);
    docs = await database.find<QAApprovalDoc>(
      QA_COLLECTIONS.APPROVALS,
      { projectId },
      { sort: { createdAt: -1 }, limit: 500 },
    );
    acceptedProposals = await database.find<QAProposalDoc>(
      QA_COLLECTIONS.PROPOSALS,
      { projectId, status: 'accepted' },
      { sort: { createdAt: -1 }, limit: 500 },
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('Document database is not configured')) {
      return [];
    }
    throw error;
  }

  const byProposalId = new Map<string, QAApprovalReceipt>();
  for (const doc of docs) {
    byProposalId.set(doc.proposalId, {
      schema: 'kb.qa-approval/v1',
      proposalId: doc.proposalId,
      repositoryId: doc.repositoryId,
      projectId: doc.projectId,
      ...(doc.caseId ? { caseId: doc.caseId } : {}),
      ...(doc.surfaceId ? { surfaceId: doc.surfaceId } : {}),
      changeDigest: doc.changeDigest,
      policyDigest: doc.policyDigest,
      selectedOption: doc.selectedOption,
      decidedByPrincipalId: doc.decidedByPrincipalId,
      ...(doc.decidedByUserId ? { decidedByUserId: doc.decidedByUserId } : {}),
      decidedAt: doc.decidedAt,
      receiptDigest: doc.receiptDigest,
    });
  }

  // Heal any partial failure where the proposal CAS succeeded before QA_COLLECTIONS.APPROVALS insert
  for (const proposal of acceptedProposals) {
    if (proposal.approvalReceipt && !byProposalId.has(proposal.id)) {
      byProposalId.set(proposal.id, proposal.approvalReceipt);
      await ensureApprovalReceiptPersisted(database, proposal.approvalReceipt).catch(() => undefined);
    }
  }

  return [...byProposalId.values()];
}

export async function createQAProposal(options: {
  ctx: ProposalScopeContext;
  input: QACreateProposalInput;
  policyDigest: string;
  changeDigest?: string;
  moduleLabel?: string;
  dryRun?: boolean;
}): Promise<QAProposal> {
  options.ctx.caller.requirePermission('propose');

  const { input, policyDigest } = options;
  const reason = input.reason?.trim();
  const targetKey = input.caseId?.trim() || input.surfaceId?.trim();
  if (!targetKey || !reason) {
    throw new QAProductError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      statusCode: 400,
      message: 'Proposal requires a target `caseId` (or `surfaceId`) and a non-empty `reason`.',
      hint: 'Pass `--case S-187 --reason "..."` when creating a QA proposal.',
    });
  }

  const { tenantId, projectId, repositoryId } = resolveScopeContext(options.ctx);
  return withProposalTargetLock(`${tenantId}:${projectId}:${targetKey}`, async () => {
    await reconcileProposalActivityAnswers(options.ctx);

    const trigger: QAProposalTrigger =
      input.trigger ??
      (input.surfaceId && !input.caseId ? 'unmapped_surface' : 'expectation_change');
    const computedChangeDigest =
      options.changeDigest ??
      sha256Hex(
        JSON.stringify({
          targetKey,
          stepId: input.stepId ?? null,
          trigger,
          proposedDiff: input.proposedDiff ?? null,
          reason,
        }),
      ).slice(0, 20);

    const database = await getReadyProposalDatabase(options.ctx.platform?.documentDatabase);

    // Idempotent lookup: return existing pending card if `(tenantId, projectId, targetKey, changeDigest)` matches
    const existing = await database.find<QAProposalDoc>(QA_COLLECTIONS.PROPOSALS, {
      tenantId,
      projectId,
      targetKey,
      changeDigest: computedChangeDigest,
      status: 'pending',
    });

    if (existing.length > 0) {
      let currentDoc = existing[0]!;
      // Recover Activity linkage lazily if ActivityService became available after initial creation
      if (!currentDoc.activityId && options.ctx.platform?.activity) {
        const recovered = await openLinkedProposalActivity({
          activity: options.ctx.platform.activity,
          proposal: currentDoc,
        });
        if (recovered) {
          const patched = await database.updateOne<QAProposalDoc>(
            QA_COLLECTIONS.PROPOSALS,
            { id: currentDoc.id, projectId, status: 'pending' },
            {
              $set: {
                activityId: recovered.activityId,
                interactionId: recovered.interactionId,
              },
            },
          );
          if (patched) {
            currentDoc = patched;
          }
        }
      }
      return toProposalDto(currentDoc);
    }

    const proposalOptions =
      input.options && input.options.length > 0 ? input.options : defaultProposalOptions(trigger);
    const title =
      input.title?.trim() ||
      (input.caseId
        ? summarizeProposalHeadline(reason, 140)
        : cleanSurfaceLabel(input.surfaceId ?? targetKey));
    const moduleLabel =
      options.moduleLabel ??
      (input.surfaceId ? resolveModuleForPath(input.surfaceId).label : 'QA & Verification');

    const draftDoc: Omit<QAProposalDoc, 'id' | 'createdAt' | 'updatedAt'> = {
      tenantId,
      projectId,
      repositoryId,
      targetKey,
      ...(input.caseId ? { caseId: input.caseId.trim() } : {}),
      ...(input.stepId ? { stepId: input.stepId.trim() } : {}),
      ...(input.surfaceId ? { surfaceId: input.surfaceId.trim() } : {}),
      module: moduleLabel,
      title,
      reason,
      trigger,
      ...(input.proposedDiff ? { proposedDiff: input.proposedDiff } : {}),
      options: proposalOptions,
      ...(input.baseSha ? { baseSha: input.baseSha } : {}),
      ...(input.headSha ? { headSha: input.headSha } : {}),
      changeDigest: computedChangeDigest,
      policyDigest,
      authorPrincipalId: options.ctx.caller.principalId,
      authorPrincipalType: options.ctx.caller.principalType,
      ...(options.ctx.caller.source ? { authorSource: options.ctx.caller.source } : {}),
      ...(options.ctx.caller.userId ? { authorUserId: options.ctx.caller.userId } : {}),
      status: 'pending',
      revision: 1,
    };

    if (options.dryRun) {
      const now = new Date().toISOString();
      return {
        ...draftDoc,
        id: 'prop_dry_run',
        createdAt: now,
        updatedAt: now,
      };
    }

    // Supersede older pending proposals on the same targetKey with a different changeDigest
    const stalePending = await database.find<QAProposalDoc>(QA_COLLECTIONS.PROPOSALS, {
      tenantId,
      projectId,
      targetKey,
      status: 'pending',
    });
    for (const old of stalePending) {
      await database.updateOne<QAProposalDoc>(
        QA_COLLECTIONS.PROPOSALS,
        { id: old.id, projectId, status: 'pending', revision: old.revision },
        { $set: { status: 'superseded', revision: old.revision + 1 } },
      );
      await closeLinkedProposalActivity({
        activity: options.ctx.platform?.activity,
        activityId: old.activityId,
        interactionId: old.interactionId,
        terminalStatus: 'cancelled',
        outcome: 'superseded',
        summary: 'Superseded by an updated proposal digest.',
      });
    }

    let inserted = await database.insertOne<QAProposalDoc>(QA_COLLECTIONS.PROPOSALS, draftDoc);
    const linked = await openLinkedProposalActivity({
      activity: options.ctx.platform?.activity,
      proposal: inserted,
    });
    if (linked) {
      const withActivity = await database.updateOne<QAProposalDoc>(
        QA_COLLECTIONS.PROPOSALS,
        { id: inserted.id, projectId },
        {
          $set: {
            activityId: linked.activityId,
            interactionId: linked.interactionId,
          },
        },
      );
      if (withActivity) {
        inserted = withActivity;
      }
    }

    return toProposalDto(inserted);
  });
}

export async function decideQAProposal(options: {
  ctx: PluginContextV3;
  proposalId: string;
  input: QADecideProposalInput;
}): Promise<QADecideProposalResponse> {
  const { ctx, proposalId, input } = options;
  if (input.action !== 'accept' && input.action !== 'defer') {
    throw new QAProductError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      statusCode: 400,
      message: 'Decision action must be "accept" or "defer".',
      hint: 'Submit `{ action: "accept" | "defer" }` from Studio Review.',
    });
  }

  const { tenantId, projectId } = resolveScopeContext(ctx);
  ctx.caller.requirePermission('decide');
  await reconcileProposalActivityAnswers(ctx);

  const database = await getReadyProposalDatabase(ctx.platform?.documentDatabase);
  const current = await database.findById<QAProposalDoc>(QA_COLLECTIONS.PROPOSALS, proposalId);

  if (!current || current.projectId !== projectId || current.tenantId !== tenantId) {
    throw new QAProductError({
      code: QA_ERROR_CODES.PROPOSAL_NOT_FOUND,
      statusCode: 404,
      message: `Proposal "${proposalId}" was not found in this project.`,
      hint: 'Refresh the Review queue and select an active proposal.',
    });
  }

  assertBrowserDecisionOperator(ctx, current);

  const nextStatus: QAProposalStatus = input.action === 'accept' ? 'accepted' : 'deferred';
  const recommendedOption =
    current.options.find((o) => o.recommended)?.value ?? current.options[0]?.value ?? 'default';
  const selectedOption = input.selectedOption ?? recommendedOption;

  // Idempotent replay check
  if (current.status !== 'pending') {
    if (
      current.status === nextStatus &&
      current.selectedOption === selectedOption &&
      (input.expectedRevision === undefined || input.expectedRevision === current.revision)
    ) {
      const counts = await listQAProposals({ ctx, limit: 1 });
      return {
        proposal: toProposalDto(current),
        ...(current.approvalReceipt ? { approvalReceipt: current.approvalReceipt } : {}),
        pendingCount: counts.pendingCount,
      };
    }
    throw new QAProductError({
      code: QA_ERROR_CODES.PROPOSAL_CONFLICT,
      statusCode: 409,
      message: `Proposal "${proposalId}" was already marked ${current.status}.`,
      hint: 'Reload the Review queue to view the latest decision.',
    });
  }

  if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
    throw new QAProductError({
      code: QA_ERROR_CODES.PROPOSAL_CONFLICT,
      statusCode: 409,
      message: `Proposal "${proposalId}" revision changed (expected ${input.expectedRevision}, actual ${current.revision}).`,
      hint: 'Reload the proposal card and submit your decision again.',
    });
  }

  const decidedAt = new Date().toISOString();
  let approvalReceipt: QAApprovalReceipt | undefined;
  if (nextStatus === 'accepted') {
    const receiptCore = {
      schema: 'kb.qa-approval/v1' as const,
      proposalId: current.id,
      repositoryId: current.repositoryId,
      projectId: current.projectId,
      ...(current.caseId ? { caseId: current.caseId } : {}),
      ...(current.surfaceId ? { surfaceId: current.surfaceId } : {}),
      changeDigest: current.changeDigest,
      policyDigest: current.policyDigest,
      selectedOption,
      decidedByPrincipalId: ctx.caller.principalId,
      ...(ctx.caller.userId ? { decidedByUserId: ctx.caller.userId } : {}),
      decidedAt,
    };
    approvalReceipt = {
      ...receiptCore,
      receiptDigest: sha256Hex(JSON.stringify(receiptCore)),
    };
  }

  // Atomic single-document compare-and-swap (zero IPC transaction() required)
  const updated = await database.updateOne<QAProposalDoc>(
    QA_COLLECTIONS.PROPOSALS,
    {
      id: current.id,
      projectId,
      status: 'pending',
      revision: current.revision,
      changeDigest: current.changeDigest,
    },
    {
      $set: {
        status: nextStatus,
        selectedOption,
        ...(input.note?.trim() ? { decisionNote: input.note.trim() } : {}),
        decidedByPrincipalId: ctx.caller.principalId,
        ...(ctx.caller.userId ? { decidedByUserId: ctx.caller.userId } : {}),
        decidedAt,
        ...(approvalReceipt ? { approvalReceipt } : {}),
        revision: current.revision + 1,
      },
    },
  );

  if (!updated) {
    throw new QAProductError({
      code: QA_ERROR_CODES.PROPOSAL_CONFLICT,
      statusCode: 409,
      message: `Concurrent decision conflict on proposal "${proposalId}".`,
      hint: 'Reload the Review queue and retry if needed.',
    });
  }

  if (approvalReceipt) {
    await ensureApprovalReceiptPersisted(database, approvalReceipt);
  }

  await closeLinkedProposalActivity({
    activity: ctx.platform?.activity,
    activityId: current.activityId,
    interactionId: current.interactionId,
    terminalStatus: nextStatus === 'accepted' ? 'completed' : 'cancelled',
    outcome: nextStatus,
    summary:
      nextStatus === 'accepted'
        ? 'Proposal accepted in Studio QA Review.'
        : 'Proposal deferred in Studio QA Review.',
  });

  const counts = await listQAProposals({ ctx, limit: 1 });
  return {
    proposal: toProposalDto(updated),
    ...(approvalReceipt ? { approvalReceipt } : {}),
    pendingCount: counts.pendingCount,
  };
}
