/**
 * Authoritative thread-bound access profiles for `@kb-labs/agents` (`S-413.3`).
 *
 * Security invariants:
 *  - Authoritative grants live outside the repository checkout (platform document DB
 *    collection `agent_thread_profiles`, or platform runtime state outside `<repo>/.kb/`).
 *  - `controls.json` carries a display mirror only; deleting or editing it can never widen
 *    a thread's effective profile.
 *  - `effectiveProfile = strictest(trustedRecord, controlsProfile)`.
 *  - `read-only` blocks mutations, shell writes, MCP mutations, `thread_send`, and
 *    non-read-only MCP tools even in `full` tool-policy mode.
 */

import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/sdk/adapters';

export const THREAD_ACCESS_PROFILE_IDS = ['all', 'dev', 'read-only'] as const;
export type ThreadAccessProfileId = (typeof THREAD_ACCESS_PROFILE_IDS)[number];

export interface ThreadAccessProfileRecord {
  tenantId: string;
  projectId: string;
  sessionId: string;
  profileId: ThreadAccessProfileId;
  profileVersion: 1;
  createdByUserId?: string;
  updatedAt: string;
}

const PROFILE_RANK: Readonly<Record<ThreadAccessProfileId, number>> = {
  'read-only': 0,
  dev: 1,
  all: 2,
};

const COLLECTION = 'agent_thread_profiles';

export function isThreadAccessProfileId(value: unknown): value is ThreadAccessProfileId {
  return typeof value === 'string' && (THREAD_ACCESS_PROFILE_IDS as readonly string[]).includes(value);
}

/** Return the stricter of two thread access profiles (`read-only < dev < all`). */
export function intersectAccessProfiles(
  a: ThreadAccessProfileId,
  b: ThreadAccessProfileId,
): ThreadAccessProfileId {
  return PROFILE_RANK[a] <= PROFILE_RANK[b] ? a : b;
}

/** Returns true if `candidate` widens permissions relative to `current`. */
export function wouldWidenAccessProfile(
  current: ThreadAccessProfileId,
  candidate: ThreadAccessProfileId,
): boolean {
  return PROFILE_RANK[candidate] > PROFILE_RANK[current];
}

/**
 * Resolve effective profile without letting tampered/deleted `controls.json` widen rights.
 * If neither exists, defaults to `'all'` for backwards compatibility with legacy sessions.
 */
export function resolveEffectiveThreadProfile(input: {
  trustedRecord?: ThreadAccessProfileRecord | null;
  controlsProfile?: ThreadAccessProfileId | null;
}): ThreadAccessProfileId {
  if (input.trustedRecord && input.controlsProfile) {
    return intersectAccessProfiles(input.trustedRecord.profileId, input.controlsProfile);
  }
  if (input.trustedRecord) {
    return input.trustedRecord.profileId;
  }
  return input.controlsProfile ?? 'all';
}

export interface ToolProfileCheckInput {
  name: string;
  readOnly: boolean;
  capability?: string;
  isMcp?: boolean;
}

const DEV_DENIED_TOOL_NAMES = new Set(['mcp_add', 'mcp_update', 'mcp_remove']);
const READ_ONLY_ALLOWED_NON_READ_TOOLS = new Set(['report', 'tool_search']);
const READ_ONLY_DENIED_TOOL_NAMES = new Set([
  'fs_write',
  'fs_patch',
  'fs_replace',
  'mass_replace',
  'shell_exec',
  'mcp_add',
  'mcp_update',
  'mcp_remove',
  'thread_send',
  'thread_compact',
  'plan_write',
  'todo_create',
  'todo_update',
  'memory_preference',
  'memory_constraint',
  'memory_correction',
  'memory_finding',
  'memory_blocker',
]);

/** Deterministic access-profile gate evaluated BEFORE Ask/Auto/Full tool policy. */
export function isToolPermittedByAccessProfile(
  profile: ThreadAccessProfileId,
  tool: ToolProfileCheckInput,
): { allowed: boolean; reason?: string } {
  if (profile === 'all') {
    return { allowed: true };
  }
  if (profile === 'dev') {
    if (DEV_DENIED_TOOL_NAMES.has(tool.name) || tool.capability === 'mcp_settings') {
      return {
        allowed: false,
        reason: `Blocked by thread access profile "dev" (${tool.name} requires "all").`,
      };
    }
    return { allowed: true };
  }
  // read-only: deny unknown/mutating/MCP-exec tools fail-closed.
  if (tool.isMcp && !tool.readOnly) {
    return {
      allowed: false,
      reason: `Blocked by thread access profile "read-only" (MCP tool "${tool.name}" is not read-only).`,
    };
  }
  if (READ_ONLY_DENIED_TOOL_NAMES.has(tool.name)) {
    return {
      allowed: false,
      reason: `Blocked by thread access profile "read-only" (${tool.name} is not permitted).`,
    };
  }
  if (tool.readOnly || READ_ONLY_ALLOWED_NON_READ_TOOLS.has(tool.name)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Blocked by thread access profile "read-only" (${tool.name} is not classified as read-only).`,
  };
}

function runtimeProfilesFilePath(projectRoot: string): string {
  const kbHome = process.env.KB_HOME?.trim() || join(homedir(), '.kb');
  const projectKey = createHash('sha256').update(resolve(projectRoot)).digest('hex').slice(0, 24);
  return join(kbHome, 'state', 'agents-profiles', `${projectKey}.json`);
}

interface FileStoreShape {
  records: Record<string, ThreadAccessProfileRecord>;
}

function recordKey(tenantId: string, projectId: string, sessionId: string): string {
  return JSON.stringify([tenantId, projectId, sessionId]);
}

export interface ThreadAccessProfileStoreOptions {
  docs?: IDocumentDatabase;
  /** Outside-checkout file path override (useful for isolated tests). */
  stateFilePath?: string;
}

interface ThreadAccessProfileDoc extends BaseDocument {
  sessionKey: string;
  tenantId: string;
  projectId: string;
  sessionId: string;
  profileId: ThreadAccessProfileId;
  profileVersion: 1;
  createdByUserId?: string;
  savedAt: string;
}

export class ThreadAccessProfileStore {
  private readonly docs?: IDocumentDatabase;
  private readonly stateFilePath: string;
  private initialised: Promise<void> | null = null;

  constructor(projectRoot: string, options: ThreadAccessProfileStoreOptions = {}) {
    this.docs = options.docs;
    this.stateFilePath = options.stateFilePath ?? runtimeProfilesFilePath(projectRoot);
  }

  private async ensureDb(): Promise<void> {
    if (!this.docs) { return; }
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(COLLECTION, {
        indexes: [{ path: 'sessionKey', unique: true }],
      });
    }
    await this.initialised;
  }

  async get(
    tenantId: string,
    projectId: string,
    sessionId: string,
  ): Promise<ThreadAccessProfileRecord | null> {
    const key = recordKey(tenantId, projectId, sessionId);
    if (this.docs) {
      try {
        await this.ensureDb();
        const [doc] = await this.docs.find<ThreadAccessProfileDoc>(
          COLLECTION,
          { sessionKey: { $eq: key } },
          { limit: 1 },
        );
        if (doc) {
          return {
            tenantId: doc.tenantId,
            projectId: doc.projectId,
            sessionId: doc.sessionId,
            profileId: doc.profileId,
            profileVersion: 1,
            ...(doc.createdByUserId ? { createdByUserId: doc.createdByUserId } : {}),
            updatedAt: doc.savedAt,
          };
        }
        return null;
      } catch {
        // Fall through to outside-checkout platform state file.
      }
    }
    const store = await this.readFile();
    return store.records[key] ?? null;
  }

  async set(record: Omit<ThreadAccessProfileRecord, 'profileVersion' | 'updatedAt'>): Promise<ThreadAccessProfileRecord> {
    const savedAt = new Date().toISOString();
    const saved: ThreadAccessProfileRecord = {
      ...record,
      profileVersion: 1,
      updatedAt: savedAt,
    };
    const key = recordKey(record.tenantId, record.projectId, record.sessionId);
    if (this.docs) {
      try {
        await this.ensureDb();
        const existing = await this.docs.find<ThreadAccessProfileDoc>(
          COLLECTION,
          { sessionKey: { $eq: key } },
          { limit: 1 },
        );
        const docPayload = {
          sessionKey: key,
          tenantId: saved.tenantId,
          projectId: saved.projectId,
          sessionId: saved.sessionId,
          profileId: saved.profileId,
          profileVersion: saved.profileVersion,
          ...(saved.createdByUserId ? { createdByUserId: saved.createdByUserId } : {}),
          savedAt,
        };
        if (existing[0]) {
          await this.docs.updateById<ThreadAccessProfileDoc>(COLLECTION, existing[0].id, {
            $set: docPayload,
          });
        } else {
          await this.docs.insertOne<ThreadAccessProfileDoc>(COLLECTION, docPayload);
        }
        return saved;
      } catch {
        // Fall through to outside-checkout platform state file.
      }
    }
    const store = await this.readFile();
    store.records[key] = saved;
    await this.writeFile(store);
    return saved;
  }

  async delete(tenantId: string, projectId: string, sessionId: string): Promise<void> {
    const key = recordKey(tenantId, projectId, sessionId);
    if (this.docs) {
      await this.ensureDb();
      const existing = await this.docs.find<ThreadAccessProfileDoc>(
        COLLECTION,
        { sessionKey: { $eq: key } },
        { limit: 10 },
      );
      for (const doc of existing) {
        await this.docs.deleteById(COLLECTION, doc.id);
      }
    }
    const store = await this.readFile();
    if (key in store.records) {
      delete store.records[key];
      await this.writeFile(store);
    }
  }

  private async readFile(): Promise<FileStoreShape> {
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<FileStoreShape>;
      return { records: parsed.records ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { records: {} };
      }
      throw error;
    }
  }

  private async writeFile(data: FileStoreShape): Promise<void> {
    await fs.mkdir(dirname(this.stateFilePath), { recursive: true, mode: 0o700 });
    const temp = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, this.stateFilePath);
  }
}
