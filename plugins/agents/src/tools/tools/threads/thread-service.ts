import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { SessionManager } from '../../../core/planning/session-manager.js';
import { ContextHistory } from '../../../core/planning/context-history.js';
import { readContextReport } from '../../../core/planning/context-snapshot.js';
import { summarizeContext } from '../../../core/planning/context-summary.js';
import { publicAssistantText } from '../../../contracts/turn.js';

export interface ThreadDelivery {
  id: string;
  senderId: string;
  lineage: string[];
  message: string;
}
export interface ThreadDispatchResult { status: 'started' | 'queued'; runId?: string }
export interface ThreadReceipt extends ThreadDispatchResult {
  id: string;
  senderId: string;
  usage: 'may_incur_model_usage';
}
export interface ThreadServiceOptions {
  root: string;
  tenantId?: string;
  currentId: string;
  lineage?: string[];
  runId?: string;
  dispatch?: (target: string, delivery: ThreadDelivery) => Promise<ThreadDispatchResult>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) { throw new Error('Invalid thread ID'); }
  return value;
}
function bounded(value: unknown, fallback: number, max: number): number {
  if (value === undefined) { return fallback; }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error('Limit must be an integer from 1 to ' + max);
  }
  return value;
}
function offset(value: unknown): number {
  if (value === undefined) { return 0; }
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) { throw new Error('Invalid continuation'); }
  return Number(value);
}
function sharedLocks(): Map<string, Promise<void>> {
  const g = globalThis as Record<string, unknown>;
  if (!g.__kb_thread_delivery_locks__) { g.__kb_thread_delivery_locks__ = new Map<string, Promise<void>>(); }
  return g.__kb_thread_delivery_locks__ as Map<string, Promise<void>>;
}
async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const prior = sharedLocks().get(key) ?? Promise.resolve();
  const result = prior.catch(() => undefined).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  sharedLocks().set(key, tail);
  try { return await result; }
  finally { if (sharedLocks().get(key) === tail) { sharedLocks().delete(key); } }
}
interface DeliveryRecord { digest: string; receipt?: ThreadReceipt }
async function readDeliveries(file: string): Promise<Record<string, DeliveryRecord>> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, DeliveryRecord>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return {}; } throw error; }
}
async function saveDeliveries(file: string, records: Record<string, DeliveryRecord>) {
  await fs.mkdir(join(file, '..'), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(records), 'utf8');
  await fs.rename(temp, file);
}

export function createProjectThreadService(options: ThreadServiceOptions) {
  const root = resolve(options.root);
  const manager = new SessionManager(root, options.tenantId);
  const requireThread = async (value: unknown) => {
    const threadId = id(value === 'current' ? options.currentId : value);
    const session = await manager.getSessionInfo(threadId);
    if (!session) { throw new Error('Thread not found in current project'); }
    return session;
  };
  return {
    canSend: Boolean(options.dispatch),
    async list(input: Record<string, unknown>) {
      const limit = bounded(input.limit, 20, 100);
      const start = offset(input.cursor);
      if (input.name !== undefined && typeof input.name !== 'string') { throw new Error('Invalid name filter'); }
      const filter = typeof input.name === 'string' ? input.name.toLowerCase() : '';
      const { sessions } = await manager.listSessions();
      const matches = sessions.filter(session => (session.name ?? '').toLowerCase().includes(filter));
      const page = matches.slice(start, start + limit).map(s => ({
        id: s.id, name: s.name, lastActivityAt: s.lastActivityAt, status: s.status,
      }));
      return { nextCursor: start + limit < matches.length ? String(start + limit) : null, threads: page };
    },
    async info(input: Record<string, unknown>) {
      const session = await requireThread(input.threadId);
      const report = await readContextReport(root, session.id);
      const limit = bounded(input.limit, 5, 20);
      const start = offset(input.cursor);
      const categories = (sources: typeof report.sources) => {
        const totals = new Map<string, { kind: string; tokens: number; count: number }>();
        for (const source of sources) {
          const entry = totals.get(source.kind) ?? { kind: source.kind, tokens: 0, count: 0 };
          entry.tokens += source.tokens;
          entry.count++;
          totals.set(source.kind, entry);
        }
        return [...totals.values()];
      };
      if (input.detail !== undefined && input.detail !== 'summary' && input.detail !== 'sources') {
        throw new Error('Detail must be summary or sources');
      }
      const safeToolNames = new Set(['fs_read', 'fs_list', 'fs_write', 'fs_patch', 'fs_replace',
        'glob_search', 'grep_search', 'find_definition', 'code_stats', 'shell_exec',
        'thread_list', 'thread_info', 'thread_read', 'thread_send', 'thread_compact', 'tool_search']);
      const sources = report.sources.slice(0, 100).map(source => ({
        kind: source.kind, tokens: source.tokens,
        ...( ['tool_definition', 'base_tool_definition', 'dynamic_tool_definition', 'tool_call', 'tool_result'].includes(source.kind) && safeToolNames.has(source.name)
          ? { name: source.name } : {}),
      }));
      const timeline = [...report.timeline].reverse();
      const page = timeline.slice(start, start + limit).map((item, index) => {
        const previous = timeline[start + index + 1];
        const currentCategories = categories(item.sources);
        const previousCategories = previous ? categories(previous.sources) : [];
        const kinds = new Set([...currentCategories.map(c => c.kind), ...previousCategories.map(c => c.kind)]);
        const categoryDeltas = previous ? [...kinds].map(kind => ({
          kind, deltaTokens: (currentCategories.find(c => c.kind === kind)?.tokens ?? 0)
            - (previousCategories.find(c => c.kind === kind)?.tokens ?? 0),
        })) : null;
        return { timestamp: item.timestamp, totalTokens: item.totalTokens, deltaTokens: item.deltaTokens,
          categories: currentCategories.map(({ kind, tokens }) => ({ kind, tokens })), categoryDeltas };
      });
      return {
        id: session.id, name: session.name, status: session.status,
        context: { totalTokens: report.totalTokens, modelWindowTokens: report.modelWindowTokens,
          capturedAt: report.capturedAt, snapshotStale: report.snapshotStale,
          compactionThreshold: report.contextSettings.threshold, cache: report.cache,
          categories: categories(report.sources),
          ...(input.detail === 'sources' ? { sources, sourcesTruncated: report.sources.length > sources.length } : {}),
          nextCursor: start + limit < timeline.length ? String(start + limit) : null,
          timeline: page,
        },
      };
    },
    async read(input: Record<string, unknown>) {
      const session = await requireThread(input.threadId);
      const limit = bounded(input.limit, 5, 20);
      const start = offset(input.cursor);
      const turns = (await manager.getTurns(session.id)).sort((a, b) => a.sequence - b.sequence);
      const page = turns.slice(start, start + limit).map(turn => {
        const text = turn.type === 'assistant' ? publicAssistantText(turn) ?? '' :
          turn.steps.filter(step => step.type === 'text').map(step => step.content).join('\n');
        return { id: turn.id, sequence: turn.sequence, role: turn.type, text: text.slice(0, 16000),
          truncated: text.length > 16000 };
      });
      return { threadId: session.id, nextCursor: start + limit < turns.length ? String(start + limit) : null, turns: page };
    },
    async send(input: Record<string, unknown>) {
      if (input.threadId === 'current') { throw new Error('Send requires an explicit thread ID'); }
      const target = await requireThread(input.threadId);
      const lineage = [...(options.lineage ?? []), options.currentId];
      if (lineage.includes(target.id) || lineage.length > 10) { throw new Error('Self-send or cyclic handoff blocked'); }
      if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 100000) { throw new Error('A non-empty message is required'); }
      if (typeof input.idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(input.idempotencyKey)) { throw new Error('Invalid idempotency key'); }
      if (!options.dispatch) { throw new Error('Thread delivery is unavailable in this runtime'); }
      const message = input.message;
      const key = createHash('sha256').update(JSON.stringify([options.currentId, input.idempotencyKey])).digest('hex');
      const digest = createHash('sha256').update(JSON.stringify([target.id, message])).digest('hex');
      const file = join(root, '.kb', 'agents', 'thread-deliveries.json');
      return serialized(file, async () => {
        const records = await readDeliveries(file);
        const prior = records[key];
        if (prior) {
          if (prior.digest !== digest) { throw new Error('Idempotency key conflicts with an earlier message'); }
          if (!prior.receipt) { throw new Error('Delivery outcome is unknown; inspect the target before retrying'); }
          return prior.receipt;
        }
        const delivery = { id: randomUUID(), senderId: options.currentId, lineage, message };
        records[key] = { digest };
        await saveDeliveries(file, records);
        const outcome = await options.dispatch!(target.id, delivery);
        const receipt: ThreadReceipt = { ...outcome, id: delivery.id, senderId: options.currentId, usage: 'may_incur_model_usage' };
        records[key] = { digest, receipt };
        await saveDeliveries(file, records);
        return receipt;
      });
    },
    async compact(input: Record<string, unknown>) {
      const session = await requireThread(input.threadId);
      if (input.instructions !== undefined && (typeof input.instructions !== 'string' || input.instructions.length > 4000)) {
        throw new Error('Invalid compaction instructions');
      }
      const turns = await manager.getTurns(session.id);
      const proposal = await ContextHistory.propose(root, session.id, turns, typeof input.instructions === 'string' ? input.instructions : '',
        (items, prompt, previous) => summarizeContext(root, session.id, items, prompt, options.runId, previous?.text));
      return { threadId: session.id, proposalId: proposal.proposalId, beforeTokens: proposal.beforeTokens, afterTokens: proposal.afterTokens };
    },
  };
}

export type ProjectThreadService = ReturnType<typeof createProjectThreadService>;
