import type { ToolUseStep } from '../contracts/index.js';

type McpPresentation = {
  server: string;
  action: string;
  query?: string;
  target?: string;
  kind: 'search' | 'call' | 'discovery';
};

const verbs = new Set(['list', 'get', 'show', 'read', 'create', 'update', 'delete', 'remove',
  'run', 'start', 'stop', 'search', 'find', 'inspect', 'approve', 'cancel', 'restart', 'retry']);

function serverLabel(value: string): string {
  const words = value.split(/[_-]+/).filter(Boolean);
  return words.map(word => word.toLowerCase() === 'kb' ? 'KB' : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}

function namespacedName(value: string): RegExpMatchArray | null {
  return value.match(/^([a-zA-Z0-9][a-zA-Z0-9_-]*?)__([a-zA-Z0-9_]+)$/);
}

/** Turn a remote tool identifier into a short action while preserving its raw ID separately. */
export function readableMcpAction(name: string): string {
  const match = namespacedName(name);
  const words = (match?.[2] ?? name).replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[_\s-]+/).filter(Boolean).map(word => word.toLowerCase());
  if (!words.length) { return 'Call tool'; }
  const last = words[words.length - 1]!;
  const ordered = words.length > 1 && verbs.has(last) ? [last, ...words.slice(0, -1)] : words;
  const text = ordered.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Label a tool-search result using its recorded MCP identity when available. */
export function readableSearchResult(name: string, metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object') { return name; }
  const info = metadata as { mcpServerId?: unknown; mcpOperation?: unknown };
  if (typeof info.mcpServerId !== 'string' || !info.mcpServerId) { return name; }
  const action = info.mcpOperation === 'search' ? 'Search tools'
    : info.mcpOperation === 'call' ? 'Call tool'
      : info.mcpOperation === 'direct' ? readableMcpAction(name) : undefined;
  return action ? serverLabel(info.mcpServerId) + ' · ' + action : name;
}

function queryText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) { return undefined; }
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160);
  return namespacedName(text) ? readableMcpAction(text) : text;
}

export function mcpPresentation(step: ToolUseStep): McpPresentation | undefined {
  const name = step.toolName;
  const input = step.input && typeof step.input === 'object' ? step.input : {};
  const serverId = step.metadata?.mcpServerId;
  const operation = step.metadata?.mcpOperation;
  if (name === 'tool_search' && !operation) {
    const query = queryText(input.query);
    return { server: '', action: 'Tool Search', ...(query ? { query } : {}), kind: 'discovery' };
  }
  if (!serverId || !operation) { return undefined; }
  const server = serverLabel(serverId);
  if (operation === 'search') {
    const query = queryText(input.query);
    return { server, action: 'Search tools', ...(query ? { query } : {}), kind: 'search' };
  }
  if (operation === 'call') {
    const target = typeof input.name === 'string' && input.name ? input.name : undefined;
    return { server, action: target ? readableMcpAction(target) : 'Call tool', ...(target ? { target } : {}), kind: 'call' };
  }
  if (operation === 'direct') {
    const prefix = 'mcp.' + serverId + '.';
    return { server, action: readableMcpAction(name.startsWith(prefix) ? name.slice(prefix.length) : name), kind: 'call' };
  }
  return undefined;
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;

function decode(value: unknown): unknown {
  if (typeof value !== 'string') { return value; }
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

/** Read common result envelopes without exposing schemas or argument values in the preview. */
function resultItems(value: unknown, depth = 0): unknown[] | undefined {
  if (depth > 5) { return undefined; }
  const parsed = depth ? decode(value) : value;
  if (Array.isArray(parsed)) {
    const first = record(parsed[0]);
    if (parsed.length === 1 && first?.type === 'text' && typeof first.text === 'string') {
      return resultItems(first.text, depth + 1);
    }
    return parsed;
  }
  const object = record(parsed);
  if (!object) { return undefined; }
  for (const key of ['tools', 'results', 'items', 'runs', 'workflows', 'matches', 'data', 'content']) {
    if (key in object) {
      const items = resultItems(object[key], depth + 1);
      if (items) { return items; }
    }
  }
  if (typeof object.text === 'string') { return resultItems(object.text, depth + 1); }
  if (typeof object.name === 'string' || typeof object.title === 'string') { return [object]; }
  return undefined;
}

function itemInfo(value: unknown) {
  const item = record(value);
  if (!item) { return typeof value === 'string' ? { name: value } : undefined; }
  const name = [item.name, item.title, item.label, item.id].find(v => typeof v === 'string' && v.length > 0);
  const status = typeof item.status === 'string' ? item.status : undefined;
  const description = typeof item.description === 'string' ? item.description : undefined;
  return typeof name === 'string' ? { name, status, description } : undefined;
}


export function mcpPreview(step: ToolUseStep, presentation: McpPresentation) {
  const output = decode(step.output);
  const items = resultItems(output);
  const error = record(output)?.error;
  const message = record(error)?.message;
  const failure = typeof error === 'string' ? error : typeof message === 'string' ? message :
    typeof output === 'string' ? output : 'Operation failed';
  const rows = (items ?? []).slice(0, 5).flatMap(item => {
    const info = itemInfo(item);
    if (!info) { return []; }
    const name = presentation.kind === 'discovery' ? readableSearchResult(info.name, record(item)?.metadata)
      : presentation.kind === 'search' ? readableMcpAction(info.name) : info.name;
    const description = info.description?.trim();
    return [{ name, status: info.status, description: description?.toLowerCase() === name.toLowerCase()
      ? undefined : description?.slice(0, 240) }];
  });
  const text = items?.length === 0 ? (presentation.kind === 'call' ? 'No results' : 'No matching tools')
    : typeof output === 'string' ? output.slice(0, 300) : undefined;
  return { rows, text, failure, more: Math.max(0, (items?.length ?? 0) - 5),
    details: { server: step.metadata?.mcpServerId, tool: step.toolName, target: presentation.target,
      query: presentation.kind !== 'call' ? step.input?.query : undefined, output } };
}
