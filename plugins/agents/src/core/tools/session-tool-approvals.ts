import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { PluginError, type BaseDocument, type PluginContextV3 } from '@kb-labs/sdk';
import type { SessionToolApproval, SessionToolApprovalsResponse } from '../../contracts/events.js';
import { isDelegatedPrincipal, resolveCallerUserId } from '../../rest/handlers/operator-gate.js';
import type { ThreadAccessProfileId } from './access-profile.js';
import { isBuildManifestPath, parseSafeDevCommand, parseSafeReadOnlyCommand } from './safe-commands.js';
import type { ToolAuthorityRequest } from './tool-authority.js';

export const SESSION_APPROVALS_COLLECTION = 'agent_session_approvals';
const CACHE_TOUCH_TTL_MS = 24 * 60 * 60 * 1000;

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

function manifestTouchCacheKey(scope: string): string {
  return `agent:manifest-touched:${scope}`;
}

const SKIP_MANIFEST_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.kb',
  '.worktrees',
  'coverage',
  'build',
  '.next',
  '.turbo',
  '.cache',
]);
const MAX_MANIFEST_SCAN_DEPTH = 16;
const MAX_MANIFEST_SCAN_DIRS = 5000;

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic SHA-256 fingerprint of build/test manifests across the bounded
 * workspace tree (plus target `cwd` when non-root, even if inside a skipped
 * directory). Guarantees fail-closed invalidation for nested workspace
 * manifests (e.g. `packages/demo/package.json`) across restarts, separate
 * workers, and total DB/cache outages. Returns `null` if scan bounds are
 * exceeded so callers fail closed instead of matching a truncated snapshot.
 */
function computeBuildManifestFingerprint(rootDir: string, cwd?: string): string | null {
  const hash = createHash('sha256');
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rootDir);
  } catch {
    canonicalRoot = resolve(rootDir);
  }

  const visitedDirs = new Set<string>();
  const scannedFiles = new Set<string>();
  const queue: Array<{ dir: string; depth: number; recurse: boolean }> = [
    { dir: canonicalRoot, depth: 0, recurse: true },
  ];

  if (cwd && cwd !== '.') {
    let canonicalCwd: string;
    try {
      canonicalCwd = realpathSync(resolve(rootDir, cwd));
    } catch {
      canonicalCwd = resolve(rootDir, cwd);
    }
    if (canonicalCwd !== canonicalRoot) {
      queue.push({ dir: canonicalCwd, depth: 0, recurse: true });
    }
  }

  const manifestEntries: Array<{ key: string; fullPath: string }> = [];
  const unreadableDirs: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visitedDirs.has(current.dir)) { continue; }
    if (visitedDirs.size >= MAX_MANIFEST_SCAN_DIRS || current.depth > MAX_MANIFEST_SCAN_DEPTH) {
      return null;
    }
    visitedDirs.add(current.dir);

    let entries: Dirent[];
    try {
      entries = readdirSync(current.dir, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name));
    } catch {
      unreadableDirs.push(relative(canonicalRoot, current.dir) || '.');
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (!isBuildManifestPath(entry.name)) { continue; }
        try {
          if (!statSync(fullPath).isFile()) { return null; }
        } catch {
          return null;
        }
        if (!scannedFiles.has(fullPath)) {
          scannedFiles.add(fullPath);
          const rel = relative(canonicalRoot, fullPath).replace(/\\/g, '/');
          manifestEntries.push({ key: rel || entry.name, fullPath });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (current.recurse && !SKIP_MANIFEST_DIRS.has(entry.name)) {
          queue.push({ dir: fullPath, depth: current.depth + 1, recurse: true });
        }
        continue;
      }
      if (!entry.isFile() || !isBuildManifestPath(entry.name)) { continue; }
      if (scannedFiles.has(fullPath)) { continue; }
      scannedFiles.add(fullPath);
      const rel = relative(canonicalRoot, fullPath).replace(/\\/g, '/');
      manifestEntries.push({ key: rel || entry.name, fullPath });
    }
  }

  for (const dirKey of unreadableDirs.sort(compareCodePoints)) {
    hash.update(`unreadable:${dirKey}\0`);
  }
  for (const item of manifestEntries.sort((a, b) => compareCodePoints(a.key, b.key))) {
    hash.update(`file:${item.key}\0`);
    try {
      hash.update(readFileSync(item.fullPath));
    } catch {
      return null;
    }
    hash.update('\0');
  }
  return hash.digest('hex');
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
  manifestFingerprint?: string;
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

  async function effectiveManifestTouchedMs(activeScope: string, records: SessionApprovalRecord[]): Promise<number> {
    let cachedMs = 0;
    if (ctx.platform.cache) {
      try {
        const value = await ctx.platform.cache.get<number>(manifestTouchCacheKey(activeScope));
        if (typeof value === 'number' && Number.isFinite(value)) { cachedMs = value; }
      } catch { /* Fall back to DB + in-memory + disk fingerprint. */ }
    }
    return Math.max(
      latestTimestamp(records, 'manifest_touched'),
      processManifestTouchedByScope.get(activeScope) ?? 0,
      cachedMs,
    );
  }

  return {
    async list(): Promise<SessionToolApprovalsResponse> {
      const activeScope = resolveScope();
      if (!activeScope || !ctx.platform.documentDatabase) {
        return { acceptEdits: false, allowDevCommands: false, commands: [] };
      }
      const docs = await database();
      const records = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const manifestTouchedMs = await effectiveManifestTouchedMs(activeScope, records);
      const rootFingerprint = computeBuildManifestFingerprint(sessionScope.workingDir);
      const acceptEdits = records.some(r => r.kind === 'workspace_edits');
      const allowDevCommands = Boolean(rootFingerprint) && records.some(r =>
        r.kind === 'dev_commands'
        && Date.parse(r.grantedAt) > manifestTouchedMs
        && Boolean(r.manifestFingerprint)
        && r.manifestFingerprint === rootFingerprint,
      );
      const commands = records
        .filter(r => {
          if (r.kind !== 'command') { return false; }
          if (r.tier !== 'dev_script') { return true; }
          if (Date.parse(r.grantedAt) <= manifestTouchedMs) { return false; }
          const currentFp = r.cwd && r.cwd !== '.'
            ? computeBuildManifestFingerprint(sessionScope.workingDir, r.cwd)
            : rootFingerprint;
          return Boolean(currentFp) && Boolean(r.manifestFingerprint) && r.manifestFingerprint === currentFp;
        })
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
      const manifestTouchedMs = await effectiveManifestTouchedMs(activeScope, records);
      const currentFp = parsed.tier === 'dev_script'
        ? computeBuildManifestFingerprint(workingDir, parsed.canonicalCwd)
        : undefined;
      return records.some(r =>
        r.kind === 'command'
        && r.command === parsed.normalizedCommand
        && r.cwd === parsed.canonicalCwd
        && (parsed.tier !== 'dev_script'
          || (Boolean(currentFp) && Date.parse(r.grantedAt) > manifestTouchedMs && Boolean(r.manifestFingerprint) && r.manifestFingerprint === currentFp)),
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
      const manifestTouchedMs = await effectiveManifestTouchedMs(activeScope, records);
      const currentFp = computeBuildManifestFingerprint(workingDir, parsed.canonicalCwd);
      if (!currentFp) { return false; }
      return records.some(r => {
        if (Date.parse(r.grantedAt) <= manifestTouchedMs) { return false; }
        if (r.kind === 'dev_commands') {
          return Boolean(r.manifestFingerprint) && r.manifestFingerprint === currentFp;
        }
        if (r.kind === 'command' && r.command === parsed.normalizedCommand && r.cwd === parsed.canonicalCwd) {
          return Boolean(r.manifestFingerprint) && r.manifestFingerprint === currentFp;
        }
        return false;
      });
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
      const existing = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const touchedMs = await effectiveManifestTouchedMs(activeScope, existing);
      const grantedMs = Math.max(Date.now(), touchedMs + 1);
      const now = new Date(grantedMs).toISOString();
      const manifestFingerprint = operation.tier === 'dev_script'
        ? computeBuildManifestFingerprint(sessionScope.workingDir, operation.cwd)
        : undefined;
      if (operation.tier === 'dev_script' && !manifestFingerprint) {
        throw new Error('Could not compute a complete build manifest fingerprint for this workspace.');
      }
      const filter = { scope: activeScope, kind: 'command' as const, command: operation.command, cwd: operation.cwd };
      const saved = await docs.updateOne<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        filter,
        {
          $set: {
            ...filter,
            sessionId: sessionScope.sessionId,
            userId,
            tier: operation.tier,
            ...(manifestFingerprint ? { manifestFingerprint } : {}),
            grantedAt: now,
          },
        },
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
      const existing = await docs.find<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope });
      const touchedMs = await effectiveManifestTouchedMs(activeScope, existing);
      const grantedMs = Math.max(Date.now(), touchedMs + 1);
      const manifestFingerprint = computeBuildManifestFingerprint(sessionScope.workingDir);
      if (!manifestFingerprint) {
        throw new Error('Could not compute a complete build manifest fingerprint for this workspace.');
      }
      const filter = { scope: activeScope, kind: 'dev_commands' as const };
      await docs.updateOne<SessionApprovalRecord>(
        SESSION_APPROVALS_COLLECTION,
        filter,
        {
          $set: {
            ...filter,
            sessionId: sessionScope.sessionId,
            userId,
            manifestFingerprint,
            grantedAt: new Date(grantedMs).toISOString(),
          },
        },
        { upsert: true },
      );
    },

    async markManifestTouched(at = new Date()): Promise<void> {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) { return; }
      // Synchronously invalidate in memory BEFORE any await so a persistence
      // failure can never allow stale dev/test command trust to survive.
      const memTouched = recordProcessManifestTouched(activeScope, at.getTime());
      if (ctx.platform.cache) {
        try {
          await ctx.platform.cache.set(manifestTouchCacheKey(activeScope), memTouched, CACHE_TOUCH_TTL_MS);
        } catch { /* Disk fingerprint + DB marker + in-memory latch still protect. */ }
      }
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
        if (ctx.platform.cache) {
          try {
            await ctx.platform.cache.set(manifestTouchCacheKey(activeScope), touchedMs, CACHE_TOUCH_TTL_MS);
          } catch { /* Best-effort cross-worker latch. */ }
        }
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
          } catch { /* In-memory/cache latch + disk fingerprint still block reuse. */ }
          try {
            await docs.deleteMany<SessionApprovalRecord>(SESSION_APPROVALS_COLLECTION, { scope: activeScope, kind: 'command', tier: 'dev_script' });
          } catch { /* In-memory/cache latch + disk fingerprint still block reuse. */ }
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
