import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ModelSettings, PendingMessage, QueueMutationResult } from '../contracts/index.js';
import type { ThreadAccessProfileId } from '../core/tools/access-profile.js';
import type { AgentBackendId, VendorSessionBinding } from '../backends/types.js';
import type { AgentSessionOrigin } from '../contracts/index.js';
import { invalidateUnreadCountCache } from './unread-count-cache.js';

interface ControlsState {
  pendingMessages: PendingMessage[];
  queueRevision: number;
  activeRunId?: string;
  dispatchingId?: string;
  name?: string;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  lastRunStatus?: 'completed' | 'failed' | 'stopped';
  modelSettings?: ModelSettings;
  /** Display mirror only. Authoritative grant lives in ThreadAccessProfileStore outside checkout. */
  accessProfileId?: ThreadAccessProfileId;
  backendId?: AgentBackendId;
  backendModel?: string;
  backendEffort?: string;
  vendorSessionBinding?: VendorSessionBinding;
  /** Server-derived ownership & provenance (never client-spoofable). */
  ownerUserId?: string;
  origin?: AgentSessionOrigin;
  parentSessionId?: string;
  childSessionIds?: string[];
  waitingApproval?: boolean;
}

const queueKey = '__kb_agent_controls_writes__';
function writes(): Map<string, Promise<void>> {
  const global = globalThis as Record<string, unknown>;
  if (!global[queueKey]) { global[queueKey] = new Map<string, Promise<void>>(); }
  return global[queueKey] as Map<string, Promise<void>>;
}

function filePath(root: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) { throw new Error('Invalid session ID'); }
  return join(resolve(root), '.kb', 'agents', 'sessions', sessionId, 'controls.json');
}

async function readFile(file: string): Promise<ControlsState> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as ControlsState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { pendingMessages: [], queueRevision: 0 };
    }
    throw error;
  }
}

async function mutate<T>(root: string, sessionId: string, change: (state: ControlsState) => T): Promise<T> {
  const file = filePath(root, sessionId);
  const previous = writes().get(file) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const state = await readFile(file);
    const before = JSON.stringify(state);
    const result = change(state);
    if (JSON.stringify(state) !== before) {
      state.queueRevision++;
      await fs.mkdir(join(file, '..'), { recursive: true });
      const temporary = file + '.tmp';
      await fs.writeFile(temporary, JSON.stringify(state), 'utf8');
      await fs.rename(temporary, file);
      invalidateUnreadCountCache(root);
    }
    return result;
  });
  const tail = operation.then(() => undefined, () => undefined);
  writes().set(file, tail);
  void tail.then(() => { if (writes().get(file) === tail) { writes().delete(file); } });
  return operation;
}

function result(state: ControlsState, outcome: QueueMutationResult['outcome']): QueueMutationResult {
  return { outcome, pendingMessages: [...state.pendingMessages], queueRevision: state.queueRevision + 1 };
}

export const SessionControls = {
  async read(root: string, sessionId: string): Promise<ControlsState> {
    const file = filePath(root, sessionId);
    await writes().get(file);
    return readFile(file);
  },
  enqueue(root: string, sessionId: string, message: PendingMessage, expectedRunId?: string): Promise<QueueMutationResult> {
    return mutate(root, sessionId, state => {
      if (expectedRunId && state.activeRunId !== expectedRunId) {
        return { ...result(state, 'unavailable'), queueRevision: state.queueRevision };
      }
      if (state.pendingMessages.some(item => item.id === message.id)) {
        return { ...result(state, 'queued'), queueRevision: state.queueRevision };
      }
      state.pendingMessages.push(message);
      return result(state, 'queued');
    });
  },
  edit(root: string, sessionId: string, id: string, text: string): Promise<QueueMutationResult> {
    return mutate(root, sessionId, state => {
      if (state.dispatchingId === id) { return { ...result(state, 'dispatching'), queueRevision: state.queueRevision }; }
      const message = state.pendingMessages.find(item => item.id === id);
      if (!message) { return { ...result(state, 'not_found'), queueRevision: state.queueRevision }; }
      if (message.text === text) { return { ...result(state, 'updated'), queueRevision: state.queueRevision }; }
      message.text = text;
      return result(state, 'updated');
    });
  },
  remove(root: string, sessionId: string, id: string): Promise<QueueMutationResult> {
    return mutate(root, sessionId, state => {
      if (state.dispatchingId === id) { return { ...result(state, 'dispatching'), queueRevision: state.queueRevision }; }
      const index = state.pendingMessages.findIndex(item => item.id === id);
      if (index < 0) { return { ...result(state, 'not_found'), queueRevision: state.queueRevision }; }
      state.pendingMessages.splice(index, 1);
      return result(state, 'deleted');
    });
  },
  startRun(root: string, sessionId: string, runId: string): Promise<void> {
    return mutate(root, sessionId, state => { state.activeRunId = runId; });
  },
  finishRun(root: string, sessionId: string, runId: string, status: 'completed' | 'failed' | 'stopped' = 'completed'): Promise<void> {
    return mutate(root, sessionId, state => {
      if (state.activeRunId === runId) { delete state.activeRunId; state.unread = true; state.lastRunStatus = status; }
    });
  },
  organize(root: string, sessionId: string, patch: { name?: string; pinned?: boolean; archived?: boolean; unread?: boolean }): Promise<void> {
    return mutate(root, sessionId, state => {
      if (patch.name !== undefined) { state.name = patch.name; }
      if (patch.pinned !== undefined) { state.pinned = patch.pinned; }
      if (patch.archived !== undefined) { state.archived = patch.archived; }
      if (patch.unread !== undefined) { state.unread = patch.unread; }
    });
  },
  saveModelSettings(root: string, sessionId: string, settings: ModelSettings): Promise<void> {
    return mutate(root, sessionId, state => { state.modelSettings = settings; });
  },
  saveAccessProfileDisplay(root: string, sessionId: string, profileId: ThreadAccessProfileId): Promise<void> {
    return mutate(root, sessionId, state => { state.accessProfileId = profileId; });
  },
  saveBackendId(root: string, sessionId: string, backendId: AgentBackendId): Promise<void> {
    return mutate(root, sessionId, state => { state.backendId = backendId; });
  },
  saveBackendSettings(
    root: string,
    sessionId: string,
    patch: { backendId?: AgentBackendId; model?: string; effort?: string },
  ): Promise<void> {
    return mutate(root, sessionId, state => {
      if (patch.backendId !== undefined) { state.backendId = patch.backendId; }
      if (patch.model !== undefined) { state.backendModel = patch.model; }
      if (patch.effort !== undefined) { state.backendEffort = patch.effort; }
    });
  },
  saveVendorSessionBinding(root: string, sessionId: string, binding: VendorSessionBinding | undefined): Promise<void> {
    return mutate(root, sessionId, state => {
      if (binding) { state.vendorSessionBinding = binding; }
      else { delete state.vendorSessionBinding; }
    });
  },
  saveProvenance(
    root: string,
    sessionId: string,
    patch: { ownerUserId?: string; origin?: AgentSessionOrigin; parentSessionId?: string; waitingApproval?: boolean },
  ): Promise<void> {
    return mutate(root, sessionId, state => {
      if (patch.ownerUserId !== undefined && !state.ownerUserId) { state.ownerUserId = patch.ownerUserId; }
      if (patch.origin !== undefined && !state.origin) { state.origin = patch.origin; }
      if (patch.parentSessionId !== undefined && !state.parentSessionId) { state.parentSessionId = patch.parentSessionId; }
      if (patch.waitingApproval !== undefined) { state.waitingApproval = patch.waitingApproval; }
    });
  },
  linkChildSession(root: string, parentSessionId: string, childSessionId: string): Promise<void> {
    return mutate(root, parentSessionId, state => {
      const list = state.childSessionIds ?? [];
      if (!list.includes(childSessionId)) {
        state.childSessionIds = [...list, childSessionId];
      }
    });
  },
  claim(root: string, sessionId: string): Promise<PendingMessage | undefined> {
    return mutate(root, sessionId, state => {
      if (state.activeRunId || state.dispatchingId || !state.pendingMessages.length) { return undefined; }
      const message = state.pendingMessages[0];
      if (!message) { return undefined; }
      state.dispatchingId = message.id;
      return { ...message };
    });
  },
  finishClaim(root: string, sessionId: string, id: string): Promise<void> {
    return mutate(root, sessionId, state => {
      if (state.dispatchingId !== id) { return; }
      state.pendingMessages = state.pendingMessages.filter(item => item.id !== id);
      delete state.dispatchingId;
    });
  },
};
