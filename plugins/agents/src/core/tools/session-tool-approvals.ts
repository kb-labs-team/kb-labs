import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { PluginError, type BaseDocument, type PluginContextV3 } from '@kb-labs/sdk';
import type { SessionToolApproval, SessionToolApprovalsResponse } from '../../contracts/events.js';
import { isDelegatedPrincipal, resolveCallerUserId } from '../../rest/handlers/operator-gate.js';
import type { ThreadAccessProfileId } from './access-profile.js';
import { parseSafeDevCommand, parseSafeReadOnlyCommand } from './safe-commands.js';
import type { ToolAuthorityRequest } from './tool-authority.js';

export const SESSION_APPROVALS_COLLECTION = 'agent_session_approvals';

const MAX_PROCESS_TOUCH_ENTRIES = 500;
const processManifestTouchedByScope = new Map<string, number>();

function recordProcessManifestTouched(scope: string, timestampMs: number): number {
  const prev = processManifestTouchedByScope.get(scope) ?? 0;
  const next = Math.max(timestampMs, prev + 1);
  if (processManifestTouchedByScope.size >= MAX_PROCESS_TOUCH_ENTRIES && !processManifestTouchedByScope.has(scope)) {
    const oldestKey = processManifestTouchedByScope.keys().next().value;
    if (oldestKey !== undefined) { processManifestTouchedByScope.delete(oldestKey); }
  }
  processManifestTouchedByScope.set(scope, next);
  return next;
}

type SessionRecordKind = 'command' | 'workspace_edits' | 'dev_commands' | 'manifest_touched';

interface SessionApprovalRecord extends BaseDocument {
  scope: string;
  sessionId: string;
  userId: string;
  kind: SessionRecordKind;
  command?: string;
  cwd?: string;
  tier?: 'read_only' | 'dev_script';
  grantedAt: string;
}

export interface SessionApprovalScope {
  sessionId: string;
  workingDir: string;
  accessProfile: ThreadAccessProfileId;
}

function toPublicApproval(record: SessionApprovalRecord): SessionToolApproval | null {
  if (record.kind === 'manifest_touched') { return null; }
  return {
    id: record.id,
    kind: record.kind,
    ...(record.command ? { command: record.command } : {}),
    ...(record.cwd ? { cwd: record.cwd } : {}),
    ...(record.tier ? { tier: record.tier } : {}),
    grantedAt: record.grantedAt,
  };
}

/**
 * Single governed `documentDatabase` store for session-scoped approvals
 * (`command`, `workspace_edits`, `dev_commands`) and the `manifest_touched`
 * invalidation marker. Never copied on `branch` because `sessionId` is part
 * of `scope`, and never inherited by delegated/automation principals.
 */
export function sessionToolApprovals(
  ctx: Pick<PluginContextV3, 'tenantId' | 'projectId' | 'hostContext' | 'cwd' | 'platform' | 'caller'>,
  sessionScope: SessionApprovalScope,
) {
  function resolveScope(): string | null {
    if (isDelegatedPrincipal(ctx)) { return null; }
    const userId = resolveCallerUserId(ctx);
    if (!userId || !sessionScope.sessionId) { return null; }
    const tenant = ctx.tenantId ?? (ctx.hostContext?.host === 'rest' ? ctx.hostContext.tenantId : undefined);
    let canonicalDir: string;
    try {
      canonicalDir = realpathSync(sessionScope.workingDir);
    } catch {
      return null;
    }
    return createHash('sha256').update(JSON.stringify([
      'v1',
      tenant ?? null,
      ctx.projectId ?? null,
      userId,
      sessionScope.sessionId,
      canonicalDir,
      sessionScope.accessProfile,
    ])).digest('hex');
  }

  async function database() {
    const docs = ctx.platform.documentDatabase;
    if (!docs) { throw new Error('Session permissions are unavailable. Configure a document database.'); }
    await docs.ensureCollection(SESSION_APPROVALS_COLLECTION, { indexes: [{ path: 'scope' }] });
    return docs;
  }

  function latestTimestamp(records: SessionApprovalRecord[], kind: SessionRecordKind): number {
    let latest = 0;
    for (const r of records) {
      if (r.kind !== kind) { continue; }
      const ms = Date.parse(r.grantedAt);
      if (Number.isFinite(ms) && ms > latest) { latest = ms; }
    }
    return latest;
  }

  return {
    async list(): Promise<SessionToolApprovalsResponse> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) {
        return { acceptEdits: false, allowDevCommands: false, commands: [] };
      }
      const docs = await database();
      const records = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const manifestTouchedMs = Math.max(latestTimestamp(records, 'manifest_touched'), processManifestTouchedByScope.get(activeScope) ?? 0);
      const acceptEdits = records.some(r => r.kind === 'workspace_edits');
      const allowDevCommands = records.some(r => r.kind === 'dev_commands' && Date.parse(r.grantedAt) > manifestTouchedMs);
      const commands = records
        .filter(r => r.kind === 'command' && (r.tier !== 'dev_script' || Date.parse(r.grantedAt) > manifestTouchedMs))
        .map(toPublicApproval)
        .filter((item): item is SessionToolApproval => item !== null);
      return { acceptEdits, allowDevCommands, commands };
    },

    async allowsCommand(request: ToolAuthorityRequest): Promise<boolean> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) { return false; }
      const workingDir = request.workingDir ?? sessionScope.workingDir;
      const readOnly = parseSafeReadOnlyCommand({ command: request.input.command, cwd: request.input.cwd, workingDir }, { allowEcho: false });
      const devScript = readOnly ? null : parseSafeDevCommand({ command: request.input.command, cwd: request.input.cwd, workingDir });
      const parsed = readOnly ?? devScript;
      if (!parsed) { return false; }

      const docs = await database();
      const records = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const manifestTouchedMs = Math.max(latestTimestamp(records, 'manifest_touched'), processManifestTouchedByScope.get(activeScope) ?? 0);
      return records.some(r =>
        r.kind === 'command'
        && r.command === parsed.normalizedCommand
        && r.cwd === parsed.canonicalCwd
        && (parsed.tier !== 'dev_script' || Date.parse(r.grantedAt) > manifestTouchedMs),
      );
    },

    async allowsDevCommands(request: ToolAuthorityRequest): Promise<boolean> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) { return false; }
      const workingDir = request.workingDir ?? sessionScope.workingDir;
      const parsed = parseSafeDevCommand({ command: request.input.command, cwd: request.input.cwd, workingDir });
      if (!parsed) { return false; }

      const docs = await database();
      const records = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const manifestTouchedMs = Math.max(latestTimestamp(records, 'manifest_touched'), processManifestTouchedByScope.get(activeScope) ?? 0);
      return records.some(r =>
        (r.kind === 'dev_commands' || (r.kind === 'command' && r.command === parsed.normalizedCommand && r.cwd === parsed.canonicalCwd))
        && Date.parse(r.grantedAt) > manifestTouchedMs,
      );
    },

    async allowsWorkspaceEdits(): Promise<boolean> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) { return false; }
      const docs = await database();
      const [record] = await docs.find<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        { scope: activeScope, kind: 'workspace_edits' },
        { limit: 1 },
      );
      return Boolean(record && record.scope === activeScope);
    },

    async grantCommand(operation: { command: string; cwd: string; tier: 'read_only' | 'dev_script' }): Promise<SessionToolApproval> {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) {
        throw new PluginError('Human operator authentication is required to save session permissions.', 'KB_AUTH_FORBIDDEN', { permission: 'human user session' });
      }
      const docs = await database();
      const grantedMs = Math.max(Date.now(), (processManifestTouchedByScope.get(activeScope) ?? 0) + 1);
      const now = new Date(grantedMs).toISOString();
      const filter = { scope: activeScope, kind: 'command' as const, command: operation.command, cwd: operation.cwd };
      const saved = await docs.updateOne<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        filter,
        { $set: { ...filter, sessionId: sessionScope.sessionId, userId, tier: operation.tier, grantedAt: now } },
        { upsert: true },
      );
      if (!saved) { throw new Error('Could not save session command permission.'); }
      return toPublicApproval(saved)!;
    },

    async grantWorkspaceEdits(): Promise<void> {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) {
        throw new PluginError('Human operator authentication is required to save session edit acceptance.', 'KB_AUTH_FORBIDDEN', { permission: 'human user session' });
      }
      const docs = await database();
      const filter = { scope: activeScope, kind: 'workspace_edits' as const };
      await docs.updateOne<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        filter,
        { $set: { ...filter, sessionId: sessionScope.sessionId, userId, grantedAt: new Date().toISOString() } },
        { upsert: true },
      );
    },

    async grantDevCommands(): Promise<void> {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) {
        throw new PluginError('Human operator authentication is required to trust session test/build commands.', 'KB_AUTH_FORBIDDEN', { permission: 'human user session' });
      }
      const docs = await database();
      const grantedMs = Math.max(Date.now(), (processManifestTouchedByScope.get(activeScope) ?? 0) + 1);
      const filter = { scope: activeScope, kind: 'dev_commands' as const };
      await docs.updateOne<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        filter,
        { $set: { ...filter, sessionId: sessionScope.sessionId, userId, grantedAt: new Date(grantedMs).toISOString() } },
        { upsert: true },
      );
    },

    async markManifestTouched(at = new Date()): Promise<void> {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) { return; }
      // Synchronously invalidate in memory BEFORE any DB await so a persistence
      // failure can never allow stale dev/test command trust to survive.
      const memTouched = recordProcessManifestTouched(activeScope, at.getTime());
      if (!ctx.platform.documentDatabase) { return; }
      let docs;
      try {
        docs = await database();
        // Bump timestamp strictly forward even if two ops happen in the same millisecond
        const existing = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
        const prevMax = Math.max(
          latestTimestamp(existing, 'manifest_touched'),
          latestTimestamp(existing, 'dev_commands'),
          latestTimestamp(existing, 'command'),
        );
        const touchedMs = Math.max(memTouched, prevMax + 1);
        recordProcessManifestTouched(activeScope, touchedMs);
        const filter = { scope: activeScope, kind: 'manifest_touched' as const };
        await docs.updateOne<SessionApprovalRecord>(
          SESSION_APPROVALS_COLLECTION,
          filter,
          { $set: { ...filter, sessionId: sessionScope.sessionId, userId, grantedAt: new Date(touchedMs).toISOString() } },
          { upsert: true },
        );
      } catch (err) {
        if (docs) {
          try {
            await docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope, kind: 'dev_commands' });
          } catch { /* In-memory invalidation already blocks reuse in this process. */ }
        }
        throw err;
      }
    },

    async revoke(options?: { id?: string; kind?: 'edits' | 'dev_commands' }): Promise<number> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) { return 0; }
      const docs = await database();
      if (options?.id) {
        return docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope, id: options.id });
      }
      if (options?.kind === 'edits') {
        return docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope, kind: 'workspace_edits' });
      }
      if (options?.kind === 'dev_commands') {
        return docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope, kind: 'dev_commands' });
      }
      return docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
    },
  };
}
