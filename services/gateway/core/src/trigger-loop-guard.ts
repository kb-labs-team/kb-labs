/**
 * Durable TriggerLoopGuard backed by `IDocumentDatabase` to prevent direct
 * `A -> A` self-loops, indirect `A -> B -> A` causation-depth loops, and
 * runaway cooldown/window storms (ADR-0069 §3.3; `S-431.7`, `S-434.2`).
 */

import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { PlatformEvent } from '@kb-labs/gateway-contracts';

export const TRIGGER_LOOP_GUARD_COLLECTION = 'trigger_loop_guard_state';
export const DEFAULT_MAX_CAUSATION_DEPTH = 3;
export const DEFAULT_LOOP_WINDOW_MS = 60 * 60 * 1000;

export type TriggerLoopGuardReason =
  | 'self_loop'
  | 'causation_depth_exceeded'
  | 'cooldown_active'
  | 'rate_limit_exceeded';

export type TriggerLoopCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: TriggerLoopGuardReason;
      readonly retryAfterMs?: number;
    };

export interface TriggerLoopGuardOptions {
  readonly docs: IDocumentDatabase;
  readonly now?: () => number;
}

export interface TriggerLoopCheckInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly subscriptionId: string;
  readonly event: PlatformEvent;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly allowSelfLoop?: boolean;
}

interface TriggerLoopGuardDoc extends BaseDocument {
  guardKey: string;
  tenantId: string;
  projectId: string;
  subscriptionId: string;
  lastRunAt?: number;
  runTimestamps: number[];
  recordUpdatedAt: number;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function buildGuardKey(tenantId: string, projectId: string, subscriptionId: string): string {
  return JSON.stringify([tenantId, projectId, subscriptionId]);
}

function isDirectSelfLoop(event: PlatformEvent, subscriptionId: string): boolean {
  if (event.data.__originSubscriptionId === subscriptionId) {
    return true;
  }
  if (event.source === `subscription:${subscriptionId}`) {
    return true;
  }
  if (event.causationId === `sub:${subscriptionId}`) {
    return true;
  }
  return false;
}

export class TriggerLoopGuard {
  private readonly docs: IDocumentDatabase;
  private readonly now: () => number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: TriggerLoopGuardOptions) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
  }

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
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(TRIGGER_LOOP_GUARD_COLLECTION, {
        indexes: [
          { path: 'guardKey', unique: true },
          { path: ['tenantId', 'projectId'] },
        ],
      });
    }
    await this.initialised;
  }

  async checkAndRecord(input: TriggerLoopCheckInput): Promise<TriggerLoopCheckResult> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const subscriptionId = assertNonEmpty(input.subscriptionId, 'subscriptionId');
    const maxCausationDepth = input.maxCausationDepth ?? DEFAULT_MAX_CAUSATION_DEPTH;
    const windowMs = input.windowMs ?? DEFAULT_LOOP_WINDOW_MS;

    if (!input.allowSelfLoop && isDirectSelfLoop(input.event, subscriptionId)) {
      return { allowed: false, reason: 'self_loop' };
    }

    if ((input.event.causationDepth ?? 0) >= maxCausationDepth) {
      return { allowed: false, reason: 'causation_depth_exceeded' };
    }

    const guardKey = buildGuardKey(tenantId, projectId, subscriptionId);

    return this.withLock(async () => {
      const ts = this.now();
      const [existing] = await this.docs.find<TriggerLoopGuardDoc>(
        TRIGGER_LOOP_GUARD_COLLECTION,
        { guardKey: { $eq: guardKey } },
        { limit: 1 },
      );

      if (
        input.cooldownMs !== undefined &&
        input.cooldownMs > 0 &&
        existing?.lastRunAt !== undefined
      ) {
        const elapsed = ts - existing.lastRunAt;
        if (elapsed < input.cooldownMs) {
          return {
            allowed: false,
            reason: 'cooldown_active',
            retryAfterMs: input.cooldownMs - elapsed,
          };
        }
      }

      const recentRuns = (existing?.runTimestamps ?? []).filter((runAt) => ts - runAt < windowMs);
      if (input.maxRunsPerWindow !== undefined && recentRuns.length >= input.maxRunsPerWindow) {
        const oldestInWindow = Math.min(...recentRuns);
        return {
          allowed: false,
          reason: 'rate_limit_exceeded',
          retryAfterMs: Math.max(0, windowMs - (ts - oldestInWindow)),
        };
      }

      const nextTimestamps = [...recentRuns, ts];
      if (existing) {
        await this.docs.updateOne<TriggerLoopGuardDoc>(
          TRIGGER_LOOP_GUARD_COLLECTION,
          { guardKey: { $eq: guardKey } },
          {
            $set: {
              lastRunAt: ts,
              runTimestamps: nextTimestamps,
              recordUpdatedAt: ts,
            },
          },
        );
      } else {
        await this.docs.insertOne<TriggerLoopGuardDoc>(TRIGGER_LOOP_GUARD_COLLECTION, {
          guardKey,
          tenantId,
          projectId,
          subscriptionId,
          lastRunAt: ts,
          runTimestamps: nextTimestamps,
          recordUpdatedAt: ts,
        });
      }

      return { allowed: true };
    });
  }
}
