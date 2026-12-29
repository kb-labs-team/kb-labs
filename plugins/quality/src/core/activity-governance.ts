import { randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/sdk';
import {
  QUALITY_ACTIVITY_CHOICES,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_POLICY_PATH,
  encodeStandardRefId,
  matchesStandardRefId,
  type CreateRatchetExceptionRequest,
  type CreateRatchetExceptionResponse,
  type QualityActivityDecisionChoice,
  type QualityExceptionRequestRecord,
  type QualityStandardReferenceResponse,
  type ScopedRatchetRecord,
  type SyncRatchetExceptionsRequest,
  type SyncRatchetExceptionsResponse,
  type SyncedRatchetExceptionOutcome,
} from '../contracts/index.js';
import {
  createInvalidInputError,
  createNotFoundError,
  sortObjectKeysDeep,
} from '../utils/index.js';
import { loadQualityPolicy, writeQualityPolicy, type RawStandardFinding } from './policy-store.js';
import { assembleQualityState } from './quality-assembler.js';
import { getQualityStandards } from './quality-service.js';
import type { QualityExecutionEnv } from './runtime-io.js';

export { encodeStandardRefId, matchesStandardRefId };

export type QualityGovernanceMilestoneType =
  | 'quality.policy.updated'
  | 'quality.ceiling.frozen'
  | 'quality.ceiling.tightened'
  | 'quality.ceiling.locked-strict';

export interface GovernanceMilestoneInput {
  type: QualityGovernanceMilestoneType;
  summary: string;
  standardId?: string;
  referenceLabel?: string;
}

type StoredExceptionDoc = BaseDocument & QualityExceptionRequestRecord;

const ensuredExceptionDatabases = new WeakSet<IDocumentDatabase>();

async function ensureExceptionRequestsCollection(db: IDocumentDatabase): Promise<void> {
  if (ensuredExceptionDatabases.has(db)) {
    return;
  }
  try {
    await db.ensureCollection(QUALITY_EXCEPTION_REQUESTS_COLLECTION, {
      indexes: [
        { path: 'interactionId' },
        { path: 'status' },
        { path: 'standardId' },
      ],
    });
    ensuredExceptionDatabases.add(db);
  } catch {
    // Allow databases without DDL privilege or NoOp stubs to fail open gracefully.
  }
}

function isActivitySessionUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('activityHost') ||
    msg.includes('Activity is unavailable') ||
    msg.includes('Incomplete Activity scope')
  );
}

export function buildStandardActivityReference(standardId: string, label?: string) {
  const refId = encodeStandardRefId(standardId);
  return {
    label: label ?? `Inspect ${standardId} in Quality`,
    entityRef: {
      kind: QUALITY_ACTIVITY_REF_KIND,
      id: refId,
    },
  };
}

/**
 * Fail-open publication of rare, high-signal governance milestones to Activity History.
 * Never called by read-only scans (`overview`, `brief`, `diff`, `debt list`, `standards`, `hotspots`).
 */
export async function publishGovernanceMilestone(
  env: QualityExecutionEnv,
  input: GovernanceMilestoneInput,
): Promise<void> {
  if (!env.activity) {
    return;
  }
  try {
    const references = input.standardId
      ? [buildStandardActivityReference(input.standardId, input.referenceLabel)]
      : undefined;
    await env.activity.publishEvent({
      type: input.type,
      summary: input.summary,
      ...(references ? { references } : {}),
      requestKey: `quality-evt-${randomUUID()}`,
    });
  } catch {
    // Fail open when Activity service is temporarily unreachable or unconfigured.
  }
}

function buildProposedScopedEntries(findings: readonly RawStandardFinding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    counts[finding.scopeKey] = (counts[finding.scopeKey] ?? 0) + 1;
  }
  return sortObjectKeysDeep(counts);
}

/**
 * Escalate a breached standard from a coding agent or non-admin developer (`ratchet-tighten`)
 * into Studio Activity Inbox (`For you`) as an `operatorOnly: true` choice interaction.
 * Leaves `.kb/quality.json` untouched until an authorized operator approves.
 */
export async function requestRatchetException(
  env: QualityExecutionEnv,
  request: CreateRatchetExceptionRequest,
): Promise<CreateRatchetExceptionResponse> {
  const standardId = typeof request?.standardId === 'string' ? request.standardId.trim() : '';
  const reason = typeof request?.reason === 'string' ? request.reason.trim() : '';

  if (!standardId) {
    throw createInvalidInputError(
      'Missing `standardId` for debt-ceiling exception request.',
      'Pass --standard <id> (e.g. budgets:prod-file-error or arch:zone-boundaries).',
    );
  }
  if (reason.length < 3) {
    throw createInvalidInputError(
      'An explicit engineering reason (at least 3 characters) is required to request a debt-ceiling exception.',
      'Pass --reason "<why immediate decomposition is blocked>".',
    );
  }
  if (!env.activity || !env.documentDatabase) {
    throw createInvalidInputError(
      'Platform Activity and DocumentDatabase services are required to open debt-ceiling exception requests.',
      'Run against a live KB Labs host or ask a project administrator to run `kb quality ratchet update --action freeze`.',
    );
  }

  const needsKnip = standardId.startsWith('knip:');
  const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow, {
    runColdKnip: needsKnip,
  });

  const targetStandard = state.standards.find((s) => s.id === standardId);
  if (!targetStandard) {
    throw createInvalidInputError(
      `Unknown standard "${standardId}".`,
      'Inspect active standard IDs via `kb quality debt list --json` or `/p/quality?tab=standards`.',
    );
  }
  if (
    targetStandard.provider === 'diff-guard' ||
    targetStandard.provider === 'external-ratchet' ||
    targetStandard.status === 'unavailable' ||
    targetStandard.status === 'error'
  ) {
    throw createInvalidInputError(
      `Standard "${standardId}" (${targetStandard.status}) does not support .kb/quality.json debt-ceiling exceptions.`,
      'Only active builtin, devkit, or knip standards support scoped debt ceilings.',
    );
  }

  const findings = state.findingsByStandardId.get(standardId) ?? [];
  if (findings.length === 0 || (targetStandard.status !== 'breached' && targetStandard.newBreachCount === 0)) {
    throw createInvalidInputError(
      `Standard "${standardId}" has no active unratcheted breaches to request a ceiling for.`,
      'Only standards with active breaches require a debt-ceiling exception request.',
    );
  }

  const proposedEntries = buildProposedScopedEntries(findings);
  const proposedCeiling = findings.length;
  const standardRefId = encodeStandardRefId(standardId);
  const reference = buildStandardActivityReference(standardId, `Inspect ${targetStandard.title}`);
  const nonce = randomUUID();

  const thresholdSnapshot =
    standardId === 'budgets:prod-file-error'
      ? state.policy.budgets.prodFileLines.error
      : standardId === 'budgets:test-file-error'
        ? state.policy.budgets.testFileLines.error
        : undefined;

  let waitingActivity: { id: string; version: number };
  let interaction: { id: string };
  try {
    const createdActivity = await env.activity.create({
      title: `Debt ceiling request · ${targetStandard.title} (${proposedCeiling})`,
      references: [reference],
      requestKey: `quality-exc-create-${nonce}`,
    });

    waitingActivity = await env.activity.update({
      id: createdActivity.id,
      expectedVersion: createdActivity.version,
      requestKey: `quality-exc-wait-${nonce}`,
      patch: {
        status: 'waiting',
        summary: `${reason} · Proposed shrink-only ceiling: ${proposedCeiling} across ${Object.keys(proposedEntries).length} scope(s)`,
        references: [reference],
      },
    });

    interaction = await env.activity.openInteraction({
      activityId: waitingActivity.id,
      kind: 'choice',
      prompt: `Freeze ${proposedCeiling} violation(s) under a shrink-only debt ceiling for "${targetStandard.title}" (${standardId})? Reason: ${reason}`,
      choices: [...QUALITY_ACTIVITY_CHOICES],
      inputSchema: {
        type: 'string',
        enum: [...QUALITY_ACTIVITY_CHOICES],
      },
      operatorOnly: true,
      requestKey: `quality-exc-open-${nonce}`,
    });
  } catch (err) {
    if (isActivitySessionUnavailableError(err)) {
      throw createInvalidInputError(
        'Studio Activity is unavailable because this repository is not registered as a KB Labs project yet.',
        'Register the repository first via `kb project add .` or open it in Studio.',
      );
    }
    throw err;
  }

  const nowMs = Date.now();
  const record: StoredExceptionDoc = {
    id: interaction.id,
    interactionId: interaction.id,
    activityId: waitingActivity.id,
    activityVersion: waitingActivity.version,
    standardId,
    standardTitle: targetStandard.title,
    standardRefId,
    reason,
    proposedCeiling,
    proposedEntries,
    ...(thresholdSnapshot !== undefined ? { thresholdSnapshot } : {}),
    status: 'pending',
    requestedAt: new Date(nowMs).toISOString(),
    createdAt: nowMs,
    updatedAt: nowMs,
  };

  await ensureExceptionRequestsCollection(env.documentDatabase);
  await env.documentDatabase.updateOne<StoredExceptionDoc>(
    QUALITY_EXCEPTION_REQUESTS_COLLECTION,
    { interactionId: interaction.id },
    { $set: record },
    { upsert: true },
  );

  return {
    ok: true,
    requestId: interaction.id,
    interactionId: interaction.id,
    activityId: waitingActivity.id,
    standardId,
    standardRefId,
    proposedCeiling,
    status: 'pending',
  };
}

function parseDecisionChoice(answer: unknown): QualityActivityDecisionChoice | null {
  if (answer === 'approve-freeze' || answer === 'reject-decompose') {
    return answer;
  }
  return null;
}

/**
 * Reconcile answered operator decisions from Studio Activity Inbox (`pullAnswers`)
 * into `.kb/quality.json` (on `approve-freeze`) or close rejected requests cleanly
 * with zero policy mutation (on `reject-decompose`).
 */
export async function syncRatchetExceptionDecisions(
  env: QualityExecutionEnv,
  request?: SyncRatchetExceptionsRequest,
): Promise<SyncRatchetExceptionsResponse> {
  if (!env.activity || !env.documentDatabase) {
    return {
      ok: true,
      processedCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
      pendingCount: 0,
      outcomes: [],
    };
  }

  const filterId = request?.interactionId?.trim() || undefined;
  await ensureExceptionRequestsCollection(env.documentDatabase);

  const targetPending = await env.documentDatabase.find<StoredExceptionDoc>(
    QUALITY_EXCEPTION_REQUESTS_COLLECTION,
    filterId ? { status: 'pending', interactionId: filterId } : { status: 'pending' },
    { limit: 500 },
  );
  const totalPendingBefore = await env.documentDatabase.count<StoredExceptionDoc>(
    QUALITY_EXCEPTION_REQUESTS_COLLECTION,
    { status: 'pending' },
  );

  if (targetPending.length === 0) {
    return {
      ok: true,
      processedCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
      pendingCount: totalPendingBefore,
      outcomes: [],
    };
  }

  const answersByInteraction = new Map<string, { answer: unknown; actorId?: string }>();
  try {
    if (filterId) {
      const pulled = await env.activity.pullAnswers({ id: filterId });
      for (const item of pulled.records) {
        if (item.interactionId) {
          answersByInteraction.set(item.interactionId, {
            answer: item.answer,
            actorId: item.actorId,
          });
        }
      }
    } else {
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const pulled = await env.activity.pullAnswers({
          pageSize: 100,
          ...(pageToken ? { pageToken } : {}),
        });
        for (const item of pulled.records) {
          if (item.interactionId) {
            answersByInteraction.set(item.interactionId, {
              answer: item.answer,
              actorId: item.actorId,
            });
          }
        }
        if (!pulled.nextPageToken) {
          break;
        }
        pageToken = pulled.nextPageToken;
      }
    }
  } catch (err) {
    if (isActivitySessionUnavailableError(err)) {
      return {
        ok: true,
        processedCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        pendingCount: totalPendingBefore,
        outcomes: [],
      };
    }
    throw err;
  }

  const hasApprovedCandidate = targetPending.some(
    (p) => parseDecisionChoice(answersByInteraction.get(p.interactionId)?.answer) === 'approve-freeze',
  );
  const needsColdKnip =
    hasApprovedCandidate &&
    targetPending.some(
      (p) =>
        p.standardId.startsWith('knip:') &&
        parseDecisionChoice(answersByInteraction.get(p.interactionId)?.answer) === 'approve-freeze',
    );
  const liveState = hasApprovedCandidate
    ? await assembleQualityState(env, env.runtimeSettings.defaultWindow, {
        runColdKnip: needsColdKnip,
      })
    : undefined;

  let approvedCount = 0;
  let rejectedCount = 0;
  let resolvedPendingDelta = 0;
  const outcomes: SyncedRatchetExceptionOutcome[] = [];

  for (const pending of targetPending) {
    const answerEntry = answersByInteraction.get(pending.interactionId);
    if (!answerEntry) {
      continue;
    }

    const decision = parseDecisionChoice(answerEntry.answer);
    const ackNonce = randomUUID();
    if (!decision) {
      await env.activity
        .acknowledgeInteraction(pending.interactionId, 'rejected', `quality-exc-ack-${ackNonce}`)
        .catch(() => undefined);
      continue;
    }

    const resolvedAt = new Date().toISOString();
    const reference = buildStandardActivityReference(
      pending.standardId,
      `Inspect ${pending.standardTitle}`,
    );

    if (decision === 'approve-freeze') {
      const { policy } = await loadQualityPolicy(env);
      const existing = policy.ratchets[pending.standardId];

      const currentThreshold =
        pending.standardId === 'budgets:prod-file-error'
          ? policy.budgets.prodFileLines.error
          : pending.standardId === 'budgets:test-file-error'
            ? policy.budgets.testFileLines.error
            : undefined;
      const thresholdDrifted =
        pending.thresholdSnapshot !== undefined &&
        currentThreshold !== undefined &&
        pending.thresholdSnapshot !== currentThreshold;

      const liveFindings = liveState?.findingsByStandardId.get(pending.standardId) ?? [];
      const liveEntries = buildProposedScopedEntries(liveFindings);
      const clampedEntries: Record<string, number> = {};
      let effectiveCeiling = 0;
      if (!thresholdDrifted) {
        for (const [scopeKey, proposedCount] of Object.entries(pending.proposedEntries)) {
          const liveCount = liveEntries[scopeKey] ?? 0;
          const clamped = Math.min(proposedCount, liveCount);
          if (clamped > 0) {
            clampedEntries[scopeKey] = clamped;
            effectiveCeiling += clamped;
          }
        }
      }

      const supersededByTighterRatchet =
        existing !== undefined &&
        typeof existing.lockedAt === 'string' &&
        existing.lockedAt > pending.requestedAt &&
        existing.ceilingTotal <= effectiveCeiling;

      if (thresholdDrifted || supersededByTighterRatchet || effectiveCeiling === 0) {
        const appliedCeiling = supersededByTighterRatchet ? existing.ceilingTotal : 0;
        const mootSummary = thresholdDrifted
          ? `Skipped stale ceiling approval for "${pending.standardTitle}" — modularity threshold changed (${pending.thresholdSnapshot} -> ${currentThreshold})`
          : supersededByTighterRatchet
            ? `Kept tighter intervening ceiling (${existing.ceilingTotal}) for "${pending.standardTitle}"`
            : `Proposed violations for "${pending.standardTitle}" were already resolved (0 remaining in approved scopes)`;

        await env.documentDatabase.updateOne<StoredExceptionDoc>(
          QUALITY_EXCEPTION_REQUESTS_COLLECTION,
          { interactionId: pending.interactionId },
          {
            $set: {
              status: 'approved',
              resolvedAt,
              ...(answerEntry.actorId ? { resolvedBy: answerEntry.actorId } : {}),
              updatedAt: Date.now(),
            },
          },
        );

        await env.activity
          .acknowledgeInteraction(pending.interactionId, 'delivered', `quality-exc-ack-${ackNonce}`)
          .catch(() => undefined);

        await env.activity
          .update({
            id: pending.activityId,
            expectedVersion: pending.activityVersion,
            requestKey: `quality-exc-done-${ackNonce}`,
            patch: {
              status: 'completed',
              outcome: 'approved',
              summary: mootSummary,
              references: [reference],
            },
          })
          .catch(() => undefined);

        approvedCount += 1;
        resolvedPendingDelta += 1;
        outcomes.push({
          interactionId: pending.interactionId,
          activityId: pending.activityId,
          standardId: pending.standardId,
          decision: 'approve-freeze',
          appliedCeiling,
          isWorkspaceWritable: true,
        });
        continue;
      }

      const nextRatchet: ScopedRatchetRecord = {
        granularity: 'scoped',
        initialTotal: Math.max(existing?.initialTotal ?? 0, effectiveCeiling),
        ceilingTotal: effectiveCeiling,
        lockedAt: resolvedAt,
        reason: pending.reason,
        ...(currentThreshold !== undefined
          ? { thresholdSnapshot: currentThreshold }
          : pending.thresholdSnapshot !== undefined
            ? { thresholdSnapshot: pending.thresholdSnapshot }
            : existing?.thresholdSnapshot !== undefined
              ? { thresholdSnapshot: existing.thresholdSnapshot }
              : {}),
        entries: sortObjectKeysDeep(clampedEntries),
      };

      const nextPolicy = {
        ...policy,
        ratchets: sortObjectKeysDeep({
          ...policy.ratchets,
          [pending.standardId]: nextRatchet,
        }),
      };

      const writeRes = await writeQualityPolicy(env, nextPolicy);

      if (!writeRes.isWorkspaceWritable) {
        // Workspace is read-only: return patchJson for manual commit without acknowledging
        // delivery or emitting a misleading frozen History milestone, so a later writable sync still succeeds.
        approvedCount += 1;
        outcomes.push({
          interactionId: pending.interactionId,
          activityId: pending.activityId,
          standardId: pending.standardId,
          decision: 'approve-freeze',
          appliedCeiling: effectiveCeiling,
          isWorkspaceWritable: false,
          ...(writeRes.patchJson ? { patchJson: writeRes.patchJson } : {}),
        });
        continue;
      }

      await env.documentDatabase.updateOne<StoredExceptionDoc>(
        QUALITY_EXCEPTION_REQUESTS_COLLECTION,
        { interactionId: pending.interactionId },
        {
          $set: {
            status: 'approved',
            resolvedAt,
            ...(answerEntry.actorId ? { resolvedBy: answerEntry.actorId } : {}),
            updatedAt: Date.now(),
          },
        },
      );

      await env.activity
        .acknowledgeInteraction(pending.interactionId, 'delivered', `quality-exc-ack-${ackNonce}`)
        .catch(() => undefined);

      await env.activity
        .update({
          id: pending.activityId,
          expectedVersion: pending.activityVersion,
          requestKey: `quality-exc-done-${ackNonce}`,
          patch: {
            status: 'completed',
            outcome: 'approved',
            summary: `Approved shrink-only debt ceiling (${effectiveCeiling}) in ${QUALITY_POLICY_PATH}`,
            references: [reference],
          },
        })
        .catch(() => undefined);

      await publishGovernanceMilestone(env, {
        type: 'quality.ceiling.frozen',
        standardId: pending.standardId,
        referenceLabel: `Inspect ${pending.standardTitle}`,
        summary: `Approved debt ceiling (${effectiveCeiling}) for "${pending.standardTitle}" (${pending.standardId}) — ${pending.reason}`,
      });

      approvedCount += 1;
      resolvedPendingDelta += 1;
      outcomes.push({
        interactionId: pending.interactionId,
        activityId: pending.activityId,
        standardId: pending.standardId,
        decision: 'approve-freeze',
        appliedCeiling: effectiveCeiling,
        isWorkspaceWritable: true,
      });
    } else {
      await env.documentDatabase.updateOne<StoredExceptionDoc>(
        QUALITY_EXCEPTION_REQUESTS_COLLECTION,
        { interactionId: pending.interactionId },
        {
          $set: {
            status: 'rejected',
            resolvedAt,
            ...(answerEntry.actorId ? { resolvedBy: answerEntry.actorId } : {}),
            updatedAt: Date.now(),
          },
        },
      );

      await env.activity
        .acknowledgeInteraction(pending.interactionId, 'delivered', `quality-exc-ack-${ackNonce}`)
        .catch(() => undefined);

      await env.activity
        .update({
          id: pending.activityId,
          expectedVersion: pending.activityVersion,
          requestKey: `quality-exc-cancel-${ackNonce}`,
          patch: {
            status: 'cancelled',
            outcome: 'rejected',
            summary: `Rejected debt-ceiling request for "${pending.standardTitle}" — decomposition required`,
            references: [reference],
          },
        })
        .catch(() => undefined);

      rejectedCount += 1;
      resolvedPendingDelta += 1;
      outcomes.push({
        interactionId: pending.interactionId,
        activityId: pending.activityId,
        standardId: pending.standardId,
        decision: 'reject-decompose',
        appliedCeiling: null,
      });
    }
  }

  const remainingPending = Math.max(0, totalPendingBefore - resolvedPendingDelta);

  return {
    ok: true,
    processedCount: outcomes.length,
    approvedCount,
    rejectedCount,
    pendingCount: remainingPending,
    outcomes,
  };
}

/**
 * Resolve a `quality-standard` Activity reference slug (`GET /references/standards/:id`)
 * against the project's active standards catalog.
 */
export async function resolveQualityStandardReference(
  env: QualityExecutionEnv,
  refId: string,
): Promise<QualityStandardReferenceResponse> {
  const trimmed = typeof refId === 'string' ? refId.trim() : '';
  if (!trimmed || !/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw createInvalidInputError(
      `Invalid standard reference slug "${trimmed}".`,
      'Expected an alphanumeric Activity reference slug matching /^[a-zA-Z0-9_-]+$/.',
    );
  }

  const standardsRes = await getQualityStandards(env);
  const matched = standardsRes.standards.find((s) => matchesStandardRefId(s.id, trimmed));
  if (!matched) {
    throw createNotFoundError(
      `Standard reference "${trimmed}" does not match any active standard in this project.`,
      'Open /p/quality?tab=standards to inspect active engineering standards.',
    );
  }

  return {
    id: encodeStandardRefId(matched.id),
    standardId: matched.id,
    title: matched.title,
    domain: matched.domain,
    status: matched.status,
    currentCount: matched.currentCount,
    ceilingCount: matched.ceilingCount,
  };
}
