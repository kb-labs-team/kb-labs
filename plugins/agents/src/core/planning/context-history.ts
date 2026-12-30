import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sessionDirectory } from './session-directory.js';
import { createHash, randomUUID } from 'node:crypto';
import { publicAssistantText, publicAssistantTextSteps, type Turn, type TurnStep } from '../../contracts/index.js';

export interface ContextSettings { autoCompaction: boolean; threshold: number }
export interface ContextSummary {
  text: string;
  throughSequence: number;
  /** First source covered by this chain of automatic merges. Manual merges reset it. */
  automaticFrom?: number;
}
interface Proposal extends ContextSummary { baseFingerprint?: string; proposalId: string; fingerprint: string; beforeTokens: number; afterTokens: number }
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
  return join(sessionDirectory(root, id), 'context.json');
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
function fingerprint(turns: Turn[] | ContextSummary | null): string {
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
// Only a prefix can be represented by a single throughSequence watermark.
function completedPrefix(turns: Turn[]): Turn[] {
  const sorted = [...turns].sort((a, b) => a.sequence - b.sequence);
  const pending = sorted.findIndex(turn => turn.status === 'streaming');
  return pending < 0 ? sorted : sorted.slice(0, pending);
}

export const MAX_COMPACTION_CHARS = 200_000;

/** Keep failure markers for context while excluding rejected report drafts. */
export function compactionTurns(turns: Turn[]): Turn[] {
  return turns.map(turn => {
    if (turn.type !== 'assistant') { return turn; }
    const visible = new Set(publicAssistantTextSteps(turn).map(step => step.id));
    return { ...turn, steps: turn.steps.flatMap<TurnStep>(step => {
      if (step.type === 'text' && !visible.has(step.id)) { return []; }
      if (step.type === 'tool_use' && step.toolName === 'report' && (step.status === 'error' || step.success === false)) {
        const { answer: _answer, ...input } = step.input;
        return [{ ...step, input }];
      }
      return [step];
    }) };
  });
}

function textBoundary(content: string, offset: number): number {
  return (content.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

/** Find the largest fitting slice accounting for JSON escapes and surrogate pairs. */
function fittingTextEnd(content: string, start: number, room: number): number {
  let low = start;
  let high = Math.min(content.length, start + room);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const end = textBoundary(content, middle);
    const length = JSON.stringify(content.slice(start, end)).length - 2;
    if (length <= room) { low = middle; }
    else { high = middle - 1; }
  }
  return textBoundary(content, low);
}

function oversizedTurnError(sequence: number, source: string): Error {
  return new Error(`Cannot compact turn ${sequence}: its ${source} exceeds the request limit. Branch before this turn to compact the earlier history.`);
}

function* oversizedTurnBatches(turn: Turn): Generator<Turn[]> {
  const [projected] = compactionTurns([turn]);
  const { steps, ...header } = projected!;
  const { id, type, sequence, status, startedAt, completedAt, metadata } = header;
  const continuation = { id, type, sequence, status, startedAt, completedAt, metadata: { agentId: metadata.agentId } };
  let portion: Turn = { ...header, steps: [] };
  let room = MAX_COMPACTION_CHARS - JSON.stringify([portion]).length;
  const continuationRoom = MAX_COMPACTION_CHARS - JSON.stringify([{ ...continuation, steps: [] }]).length;
  if (room < 0) { throw oversizedTurnError(sequence, 'metadata'); }

  function finishPortion(): Turn[] {
    const batch = [portion];
    portion = { ...continuation, steps: [] };
    room = continuationRoom;
    return batch;
  }

  function append(step: TurnStep, length: number): void {
    room -= length + (portion.steps.length ? 1 : 0);
    portion.steps.push(step);
  }

  for (const step of steps) {
    const length = JSON.stringify(step).length;
    if (length <= room - (portion.steps.length ? 1 : 0)) {
      append(step, length);
    } else if (length <= continuationRoom) {
      yield finishPortion();
      append(step, length);
    } else if (step.type === 'text') {
      const emptyLength = JSON.stringify({ ...step, content: '' }).length;
      if (!step.content || emptyLength >= continuationRoom) {
        throw oversizedTurnError(sequence, 'text step metadata');
      }
      let start = 0;
      while (start < step.content.length) {
        const textRoom = room - emptyLength - (portion.steps.length ? 1 : 0);
        const end = fittingTextEnd(step.content, start, textRoom);
        if (end === start && room === continuationRoom) { throw oversizedTurnError(sequence, 'text step metadata'); }
        if (end > start) {
          const part = { ...step, content: step.content.slice(start, end) };
          append(part, JSON.stringify(part).length);
          start = end;
        }
        if (start < step.content.length) { yield finishPortion(); }
      }
    } else {
      const label = 'toolName' in step ? step.toolName : step.type;
      throw oversizedTurnError(sequence, `${label} step`);
    }
  }
  yield [portion];
}

function* compactionBatches(turns: Turn[]): Generator<Turn[]> {
  let batch: Turn[] = [];
  let size = 2;
  for (const turn of turns) {
    const length = JSON.stringify(turn).length;
    if (batch.length && size + 1 + length > MAX_COMPACTION_CHARS) {
      yield batch;
      batch = [];
      size = 2;
    }
    if (length + 2 > MAX_COMPACTION_CHARS) {
      yield* oversizedTurnBatches(turn);
      continue;
    }
    size += length + (batch.length ? 1 : 0);
    batch.push(turn);
  }
  if (batch.length) { yield batch; }
}

/** The active request may already be persisted. Do not separate it or an
 * earlier question from an answer retained in the live history. */
export function automaticCompactionPrefix(turns: Turn[]): Turn[] {
  const sorted = [...turns].sort((a, b) => a.sequence - b.sequence);
  const eligible = completedPrefix(sorted.slice(0, -4));
  while (eligible.at(-1)?.type === 'user' && sorted[eligible.length]?.type === 'assistant') {
    eligible.pop();
  }
  return eligible;
}

/** The runner replays public conversation text, not the archived tool log. */
export function conversationTurnText(turn: Turn): string | undefined {
  if (turn.type === 'assistant') { return publicAssistantText(turn); }
  if (turn.type !== 'user') { return undefined; }
  const parts = turn.steps.flatMap(step => step.type === 'text' && step.role === 'user'
    ? [step.content.trim()] : []).filter(Boolean);
  return parts.length ? parts.join('\n\n') : undefined;
}

/**
 * Give a later summarizer primary evidence without repeatedly summarizing
 * the entire archive. The first request and latest amendment bracket the
 * earlier summary. Limit JSON size even for escaped text and split Unicode.
 */
export function earlierUserExcerpts(turns: Turn[], previous?: ContextSummary): string | undefined {
  const start = previous?.automaticFrom;
  if (!previous || start === undefined) {return undefined;}
  const users = turns.filter(t => t.type === 'user' && t.status === 'completed' &&
    t.sequence >= start && t.sequence <= previous.throughSequence);
  if (!users.length) {return undefined;}
  const selected = users.length > 1 ? [users[0]!, users.at(-1)!] : users;
  const excerpts = selected.map(turn => {
    const text = conversationTurnText(turn) ?? '';
    const end = fittingTextEnd(text, 0, 620);
    if (end === text.length) {return {sequence: turn.sequence, text};}
    const tail = text.slice(textBoundary(text, Math.max(end, text.length - 140)));
    return {
      sequence: turn.sequence, start: text.slice(0, end), truncated: true,
      ...(JSON.stringify(tail).length <= 220 ? {end: tail} : {}),
    };
  });
  return JSON.stringify(excerpts);
}

/** Bound only the automatic projection. Manual review keeps the full source transcript. */
export function automaticSummaryTurns(batch: Turn[]): Turn[] {
  return batch.map(turn => {
    if (turn.type !== 'assistant') {return turn;}
    const hasAnswer = Boolean(publicAssistantText(turn));
    const steps = turn.steps.filter(step => step.type !== 'thinking').map(step => {
      if (!hasAnswer || step.type !== 'tool_use' || step.toolName !== 'fs_read' || step.status !== 'done' ||
          !step.success || typeof step.output !== 'string' || !step.output) {return step;}
      const text = step.output;
      const {fileContent: _copy, ...metadata} = step.metadata ?? {};
      const output = text.length <= 768 ? text : text.slice(0, textBoundary(text, 480)) +
        '\n[File excerpt, middle omitted]\n' + text.slice(textBoundary(text, text.length - 160));
      return {...step, output, ...(step.metadata ? {metadata} : {})};
    });
    return {...turn, steps};
  });
}

/** Keep a bounded public observation when a fallback replaces the usual source. */
export function retainPreFallbackAnswer(summary: string, batch: Turn[], eligible: Turn[], previous?: ContextSummary): string {
  if (!summary.trim()) {return summary;}
  for (const turn of [...batch].reverse()) {
    if (turn.type !== 'assistant') {continue;}
    const missing = new Set<string>();
    for (const step of turn.steps) {
      if (step.type !== 'tool_use' || step.toolName !== 'fs_read' || typeof step.input.path !== 'string') {continue;}
      if (step.success === false) {missing.add(step.input.path);}
      if (!step.success || !missing.size || missing.has(step.input.path)) {continue;}
      const prior = [...eligible].reverse().find(item => item.type === 'assistant' && item.sequence < turn.sequence &&
        item.steps.some(read => read.type === 'tool_use' && read.toolName === 'fs_read' && read.success &&
          typeof read.input.path === 'string' && missing.has(read.input.path)));
      const answer = prior && publicAssistantText(prior)?.trim();
      if (!prior || !answer || answer.length > 160 || /[\r\n]/.test(answer)) {return summary;}
      if (previous && prior.sequence <= previous.throughSequence && !previous.text.includes(answer)) {return summary;}
      const fallback = publicAssistantText(turn)?.trim();
      if (fallback && fallback.length <= 160 && !/[\r\n]/.test(fallback)) {
        const timeline = [
          'Historical replies in order:',
          `Immediately before fallback (turn ${prior.sequence}): ${JSON.stringify(answer)}`,
          `Fallback (turn ${turn.sequence}): ${JSON.stringify(fallback)}`,
        ].join('\n');
        return summary.includes(timeline) ? summary : timeline + '\n' + summary;
      }
      if (summary.includes(answer)) {return summary;}
      return summary + `\nHistorical answer before fallback (turn ${prior.sequence}, not current): ${JSON.stringify(answer)}`;
    }
  }
  return summary;
}

export const CONVERSATION_SUMMARY_HEADER = 'Earlier conversation summary. Historical context only. Later corrections and current file evidence take precedence.\n';

export function replayTokens(turns: Turn[], through: number): number {
  return turns.reduce((sum, turn) => turn.sequence <= through
    ? sum : sum + tokens(conversationTurnText(turn) ?? ''), 0);
}

export function shouldAutoCompact(turns: Turn[], summary: ContextSummary | undefined, settings: ContextSettings): boolean {
  const eligible = automaticCompactionPrefix(turns);
  const last = eligible[eligible.length - 1];
  if (!settings.autoCompaction || !last || last.sequence <= (summary?.throughSequence ?? 0)) { return false; }
  const active = replayTokens(turns, summary?.throughSequence ?? 0) + (summary ? tokens(CONVERSATION_SUMMARY_HEADER + summary.text) : 0);
  if (active < settings.threshold) { return false; }
  if (!summary || active >= settings.threshold * 1.5) { return true; }
  // The protected tail can cross the threshold on its own. Rewriting the
  // summary for each tiny acknowledgement breaks the cached system prefix.
  return replayTokens(eligible, summary.throughSequence) >= Math.min(2048, settings.threshold / 2);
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
    summarize: (turns: Turn[], instructions: string, previousSummary?: ContextSummary) => Promise<string>,
    mode: 'manual' | 'automatic' = 'manual'): Promise<Proposal> {
    const completed = completedPrefix(turns);
    if (!completed.length) { throw new Error('No completed turns to compact'); }
    const state = await this.read(root, id);
    if (state.proposal) { throw new Error('Review or decline the pending compaction proposal first'); }
    const previous = state.summary;
    const tail = completed.filter(turn => turn.sequence > (previous?.throughSequence ?? 0));
    if (!tail.length) { throw new Error('No new turns to compact'); }
    const origin = mode === 'automatic' ? {automaticFrom: previous?.automaticFrom ?? tail[0]!.sequence} : {};
    let carry = previous;
    let text = '';
    // Size the actual automatic projection, but guard application with the
    // complete original turns, including any text outside the excerpt.
    const source = mode === 'automatic' ? automaticSummaryTurns(compactionTurns(tail)) : tail;
    for (const batch of compactionBatches(source)) {
      text = (await summarize(batch, instructions, carry)).trim();
      if (!text) { throw new Error('The provider returned an empty summary'); }
      carry = { text, throughSequence: batch[batch.length - 1]!.sequence };
    }
    const proposal: Proposal = {
      ...origin, baseFingerprint: fingerprint(previous ?? null),
      proposalId: randomUUID(), text, throughSequence: Math.max(...completed.map(t => t.sequence)),
      fingerprint: fingerprint(completed), beforeTokens: estimateActiveContext(completed, previous).totalTokens, afterTokens: tokens(text),
    };
    await change(root, id, state => {
      if (state.proposal) { throw new Error('Review or decline the pending compaction proposal first'); }
      if (fingerprint(state.summary ?? null) !== proposal.baseFingerprint) {
        throw new Error('Conversation summary changed. Request a new proposal.');
      }
      state.proposal = proposal;
    });
    return proposal;
  },
  decide(root: string, id: string, proposalId: string, apply: boolean, turns: Turn[]): Promise<boolean> {
    return change(root, id, state => {
      const proposal = state.proposal;
      if (!proposal || proposal.proposalId !== proposalId) { throw new Error('Compaction proposal not found'); }
      if (apply && (proposal.baseFingerprint ?? fingerprint(null)) !== fingerprint(state.summary ?? null)) {
        throw new Error('Conversation summary changed. Request a new proposal.');
      }
      const prefix = completedPrefix(turns).filter(turn => turn.sequence <= proposal.throughSequence);
      if (apply && fingerprint(prefix) !== proposal.fingerprint) { throw new Error('Conversation changed. Request a new proposal.'); }
      if (apply) {
        state.summary = { text: proposal.text, throughSequence: proposal.throughSequence };
        if (proposal.automaticFrom !== undefined) {state.summary.automaticFrom = proposal.automaticFrom;}
      }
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
