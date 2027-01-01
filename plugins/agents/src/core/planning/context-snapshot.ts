import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { sessionDirectory } from './session-directory.js';
import { randomUUID } from 'node:crypto';
import type { LLMMessage, LLMTool } from '@kb-labs/sdk';
import { ContextHistory, DEFAULT_CONTEXT_SETTINGS } from './context-history.js';

export type ContextSourceKind = 'system' | 'instructions' | 'skills' | 'tool_definition' | 'base_tool_definition' | 'dynamic_tool_definition' | 'mcp_definition'
  | 'tool_call' | 'tool_result' | 'mcp_result' | 'chat' | 'file' | 'other';
export interface ContextSource { kind: ContextSourceKind; name: string; tokens: number }
export interface PromptSection { kind: 'system' | 'instructions' | 'skills'; name: string; text: string }
export interface RequestContextInput {
  messages: LLMMessage[];
  tools: LLMTool[];
  systemSections?: PromptSection[];
  mcpToolNames?: ReadonlySet<string>;
  dynamicToolNames?: ReadonlySet<string>;
}
export interface ContextEstimate { sources: ContextSource[]; totalTokens: number }
export interface ContextSnapshot extends ContextEstimate {
  id: string;
  runId?: string;
  iteration: number;
  timestamp: string;
  modelWindowTokens: number | null;
  summaryThroughSequence: number;
  cache: { status: 'reported' | 'unknown'; inputTokens?: number; cachedTokens?: number };
}
export interface ContextTimelineEntry extends ContextEstimate {
  runId?: string;
  iteration: number;
  timestamp: string;
  deltaTokens: number | null;
}

// Estimates use a consistent character heuristic, never provider billing totals.
function tokens(text: string): number { return Math.ceil(text.length / 4); }
export function contextDelta(previous: number | undefined, current: number): number | null {
  return previous === undefined ? null : current - previous;
}

export function estimateRequestContext(input: RequestContextInput): ContextEstimate {
  const sources: ContextSource[] = [];
  const add = (kind: ContextSourceKind, name: string, text: string) => {
    if (text) { sources.push({ kind, name, tokens: tokens(text) }); }
  };
  const calls = new Map<string, { name: string; input: unknown }>();
  const sections = input.systemSections;
  const assembled = sections?.map(section => section.text).join('\n\n');
  let attributed = false;
  for (const message of input.messages) {
    if (message.role === 'system') {
      const instructionPath = message.metadata?.projectInstructionPath;
      if (typeof instructionPath === 'string') {
        add('instructions', instructionPath, message.content);
      } else if (!attributed && sections?.length && assembled && (message.content === assembled || message.content.startsWith(assembled + '\n\n'))) {
        attributed = true;
        sections.forEach((section, index) => add(section.kind, section.name,
          section.text + (index < sections.length - 1 ? '\n\n' : '')));
        add('system', 'Runtime guidance', message.content.slice(assembled.length));
      } else { add('system', attributed ? 'Runtime guidance' : 'System prompt', message.content); }
      continue;
    }
    if (message.role === 'tool') {
      const instructionSections = message.metadata?.instructionSections;
      if (Array.isArray(instructionSections) && instructionSections.every(section =>
        section && typeof section.name === 'string' && Number.isSafeInteger(section.characters) && section.characters > 0)) {
        const total = instructionSections.reduce((sum, section) => sum + Number(section.characters), 0);
        if (total === message.content.length) {
          let offset = 0;
          for (const section of instructionSections) {
            add('instructions', section.name, message.content.slice(offset, offset + Number(section.characters)));
            offset += Number(section.characters);
          }
        } else { add('instructions', 'Project instructions', message.content); }
        continue;
      }
      const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
      const name = call?.name ?? 'Unknown tool';
      const filePath = name === 'fs_read' && call && typeof call.input === 'object' && call.input !== null
        && 'path' in call.input && typeof call.input.path === 'string' ? call.input.path : undefined;
      const normalizedPath = filePath?.replace(/\\/g, '/');
      const fileKind = normalizedPath && /(^|\/)AGENTS\.md$/.test(normalizedPath) ? 'instructions'
        : normalizedPath && /(^|\/)\.agents\/skills\/[^/]+\/SKILL\.md$/.test(normalizedPath) ? 'skills' : 'file';
      add(filePath ? fileKind : input.mcpToolNames?.has(name) ? 'mcp_result' : 'tool_result',
        filePath ?? name, message.content);
      continue;
    }
    add('chat', message.role === 'user' ? 'User' : 'Assistant', message.content);
    for (const call of message.toolCalls ?? []) {
      calls.set(call.id, { name: call.name, input: call.input });
      add('tool_call', call.name, JSON.stringify(call));
    }
  }
  for (const tool of input.tools) {
    const kind = input.mcpToolNames?.has(tool.name) ? 'mcp_definition'
      : input.dynamicToolNames ? input.dynamicToolNames.has(tool.name) ? 'dynamic_tool_definition' : 'base_tool_definition'
        : 'tool_definition';
    add(kind, tool.name, JSON.stringify(tool));
  }
  return { sources, totalTokens: sources.reduce((sum, source) => sum + source.tokens, 0) };
}

function snapshotPath(root: string, sessionId: string): string {
  return join(sessionDirectory(root, sessionId), 'context-snapshots.json');
}
function locks(): Map<string, Promise<void>> {
  const global = globalThis as Record<string, unknown>;
  if (!global.__kb_context_snapshot_locks__) { global.__kb_context_snapshot_locks__ = new Map<string, Promise<void>>(); }
  return global.__kb_context_snapshot_locks__ as Map<string, Promise<void>>;
}
async function readSnapshots(path: string): Promise<ContextSnapshot[]> {
  try { return JSON.parse(await fs.readFile(path, 'utf8')) as ContextSnapshot[]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; } throw error; }
}
export async function saveContextSnapshot(root: string, sessionId: string, snapshot: ContextSnapshot): Promise<void> {
  const path = snapshotPath(root, sessionId);
  const previous = locks().get(path) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const snapshots = await readSnapshots(path);
    snapshots.push(snapshot);
    await fs.mkdir(dirname(path), { recursive: true });
    const temp = path + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temp, JSON.stringify(snapshots.slice(-100)), 'utf8');
    await fs.rename(temp, path);
  });
  const tail = operation.then(() => undefined, () => undefined);
  locks().set(path, tail);
  try { await operation; }
  finally { if (locks().get(path) === tail) { locks().delete(path); } }
}

export async function readContextReport(root: string, sessionId: string) {
  const path = snapshotPath(root, sessionId);
  await locks().get(path);
  const [snapshots, state] = await Promise.all([readSnapshots(path), ContextHistory.read(root, sessionId)]);
  const latest = snapshots.at(-1);
  // Older snapshots stored calls under other with a descriptive name.
  const normalizeSources = (sources: ContextSource[]): ContextSource[] => sources.map(source =>
    source.kind === 'other' && source.name.startsWith('Tool call: ')
      ? { ...source, kind: 'tool_call', name: source.name.slice('Tool call: '.length) } : source);
  const categorySources = (sources: ContextSource[]): ContextSource[] => {
    const totals = new Map<ContextSourceKind, number>();
    for (const source of normalizeSources(sources)) { totals.set(source.kind, (totals.get(source.kind) ?? 0) + source.tokens); }
    return [...totals].map(([kind, tokens]) => ({ kind, name: kind, tokens }));
  };
  const timeline: ContextTimelineEntry[] = snapshots.map((snapshot, index) => ({
    runId: snapshot.runId, iteration: snapshot.iteration, timestamp: snapshot.timestamp,
    totalTokens: snapshot.totalTokens, sources: categorySources(snapshot.sources),
    deltaTokens: contextDelta(snapshots[index - 1]?.totalTokens, snapshot.totalTokens),
  }));
  return {
    sources: normalizeSources(latest?.sources ?? []), totalTokens: latest?.totalTokens ?? null,
    modelWindowTokens: latest?.modelWindowTokens ?? null,
    cache: latest?.cache ?? { status: 'unknown' as const },
    capturedAt: latest?.timestamp ?? null,
    snapshotStale: !!latest && (state.summary?.throughSequence ?? 0) !== latest.summaryThroughSequence,
    timeline,
    contextSettings: state.settings ?? DEFAULT_CONTEXT_SETTINGS,
    proposal: state.proposal ? {
      proposalId: state.proposal.proposalId, summary: state.proposal.text,
      beforeTokens: state.proposal.beforeTokens, afterTokens: state.proposal.afterTokens,
    } : undefined,
  };
}
