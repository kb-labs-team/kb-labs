import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Turn } from '../../contracts/index.js';

export interface ContextSettings { autoCompaction: boolean; threshold: number }
export interface ContextSummary { text: string; throughSequence: number }
interface Proposal extends ContextSummary { proposalId: string; fingerprint: string; beforeTokens: number; afterTokens: number }
export interface UsageRecord {
  category: 'main' | 'child' | 'safety' | 'compaction';
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  costUsd: number | null;
  runId?: string;
}
interface HistoryState { summary?: ContextSummary; proposal?: Proposal; settings?: ContextSettings; usage?: UsageRecord[] }
export const DEFAULT_CONTEXT_SETTINGS: ContextSettings = { autoCompaction: false, threshold: 32000 };

function file(root: string, id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) { throw new Error('Invalid session ID'); }
  return join(resolve(root), '.kb', 'agents', 'sessions', id, 'context.json');
}
function locks(): Map<string, Promise<void>> {
  const g = globalThis as Record<string, unknown>;
  if (!g.__kb_context_history_locks__) { g.__kb_context_history_locks__ = new Map<string, Promise<void>>(); }
  return g.__kb_context_history_locks__ as Map<string, Promise<void>>;
}
async function readFile(path: string): Promise<HistoryState> {
  try { return JSON.parse(await fs.readFile(path, 'utf8')) as HistoryState; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return {}; } throw error; }
}
async function change<T>(root: string, id: string, fn: (state: HistoryState) => T): Promise<T> {
  const path = file(root, id);
  const previous = locks().get(path) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const state = await readFile(path);
    const result = fn(state);
    await fs.mkdir(join(path, '..'), { recursive: true });
    const temp = path + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temp, JSON.stringify(state), 'utf8');
    await fs.rename(temp, path);
    return result;
  });
  const tail = operation.then(() => undefined, () => undefined);
  locks().set(path, tail);
  try { return await operation; }
  finally { if (locks().get(path) === tail) { locks().delete(path); } }
}
function fingerprint(turns: Turn[]): string {
  return createHash('sha256').update(JSON.stringify(turns)).digest('hex');
}
function tokens(value: string): number { return Math.ceil(value.length / 4); }
export function estimateContext(turns: Turn[]) {
  const sources: Array<{ kind: 'file' | 'tool' | 'history' | 'system'; name: string; tokens: number }> = [];
  let history = 0;
  for (const turn of turns) {
    for (const step of turn.steps) {
      if (step.type === 'text' || step.type === 'thinking') { history += tokens(step.content); }
      if (step.type === 'tool_use') {
        if (step.metadata?.filePath && step.metadata.fileContent) {
          sources.push({ kind: 'file', name: step.metadata.filePath, tokens: tokens(step.metadata.fileContent) });
        } else {
          sources.push({ kind: 'tool', name: step.toolName, tokens: tokens(JSON.stringify([step.input, step.output ?? null])) });
        }
      }
    }
  }
  if (history) { sources.push({ kind: 'history', name: 'Conversation', tokens: history }); }
  return { sources, totalTokens: sources.reduce((sum, item) => sum + item.tokens, 0) };
}
export function estimateActiveContext(turns: Turn[], summary?: ContextSummary) {
  const estimate = estimateContext(turns.filter(turn => turn.sequence > (summary?.throughSequence ?? 0)));
  if (summary) {
    const count = tokens(summary.text);
    estimate.sources.push({ kind: 'history', name: 'Conversation summary', tokens: count });
    estimate.totalTokens += count;
  }
  return estimate;
}
export function shouldAutoCompact(turns: Turn[], summary: ContextSummary | undefined, settings: ContextSettings): boolean {
  const eligible = [...turns].sort((a, b) => a.sequence - b.sequence).slice(0, -4);
  const last = eligible[eligible.length - 1];
  return settings.autoCompaction && !!last && last.sequence > (summary?.throughSequence ?? 0) &&
    estimateActiveContext(turns, summary).totalTokens >= settings.threshold;
}
export const ContextHistory = {
  async read(root: string, id: string): Promise<HistoryState> {
    const path = file(root, id);
    await locks().get(path);
    return readFile(path);
  },
  settings(root: string, id: string, settings: ContextSettings): Promise<void> {
    return change(root, id, state => { state.settings = settings; });
  },
  async propose(root: string, id: string, turns: Turn[], instructions: string,
    summarize: (turns: Turn[], instructions: string, previousSummary?: ContextSummary) => Promise<string>): Promise<Proposal> {
    const completed = turns.filter(turn => turn.status !== 'streaming');
    if (!completed.length) { throw new Error('No completed turns to compact'); }
    const state = await this.read(root, id);
    if (state.proposal) { throw new Error('Review or decline the pending compaction proposal first'); }
    const previous = state.summary;
    const tail = completed.filter(turn => turn.sequence > (previous?.throughSequence ?? 0));
    if (!tail.length) { throw new Error('No new turns to compact'); }
    const text = (await summarize(tail, instructions, previous)).trim();
    if (!text) { throw new Error('The provider returned an empty summary'); }
    const proposal: Proposal = {
      proposalId: randomUUID(), text, throughSequence: Math.max(...completed.map(t => t.sequence)),
      fingerprint: fingerprint(completed), beforeTokens: estimateActiveContext(completed, previous).totalTokens, afterTokens: tokens(text),
    };
    await change(root, id, state => {
      if (state.proposal) { throw new Error('Review or decline the pending compaction proposal first'); }
      state.proposal = proposal;
    });
    return proposal;
  },
  decide(root: string, id: string, proposalId: string, apply: boolean, turns: Turn[]): Promise<boolean> {
    return change(root, id, state => {
      const proposal = state.proposal;
      if (!proposal || proposal.proposalId !== proposalId) { throw new Error('Compaction proposal not found'); }
      const prefix = turns.filter(turn => turn.status !== 'streaming' && turn.sequence <= proposal.throughSequence);
      if (apply && fingerprint(prefix) !== proposal.fingerprint) { throw new Error('Conversation changed. Request a new proposal.'); }
      if (apply) { state.summary = { text: proposal.text, throughSequence: proposal.throughSequence }; }
      delete state.proposal;
      return apply;
    });
  },
  copySummary(root: string, id: string, summary: ContextSummary): Promise<void> {
    return change(root, id, state => { state.summary = summary; });
  },
  recordUsage(root: string, id: string, usage: UsageRecord): Promise<void> {
    return change(root, id, state => { (state.usage ??= []).push(usage); });
  },
};
