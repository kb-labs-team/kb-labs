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

function namespacedName(value: string): [string, string, string] | null {
  const sep = value.indexOf('__');
  if (sep <= 0) {
    return null;
  }
  const left = value.slice(0, sep);
  const right = value.slice(sep + 2);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(left) || !/^[a-zA-Z0-9_-]+$/.test(right)) {
    return null;
  }
  return [value, left, right];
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


const SKIP_FIELD_KEYS = new Set([
  'ok', 'schema', 'kind', 'inputSchema', 'baseDocumentHash', 'finalDigest', 'approvedDigest',
  'secret', 'token', 'password', 'apiKey', 'authorization', 'metadata', 'data', 'items',
  'results', 'tools', 'runs', 'workflows', 'matches', 'content', 'steps',
]);

function formatFieldLabel(key: string): string {
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/^./, (ch) => ch.toUpperCase());
}

function formatFieldValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) { return undefined; }
    return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) { return undefined; }
    if (value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      const joined = value.slice(0, 5).join(', ');
      return value.length > 5 ? `${joined} (+${value.length - 5})` : joined;
    }
    return `${value.length} items`;
  }
  const obj = record(value);
  if (obj) {
    const entries = Object.entries(obj).filter(([, v]) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean');
    if (entries.length > 0 && entries.length <= 4) {
      return entries.map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
    }
  }
  return undefined;
}

function unwrapPayload(output: unknown): RecordValue | undefined {
  const root = record(output);
  if (!root) { return undefined; }
  const data = record(root.data) ?? root;
  for (const wrapper of ['workflowDraft', 'workflowRun', 'logSummary', 'adapterSetup']) {
    const inner = record(data[wrapper]);
    if (inner) { return inner; }
  }
  return data;
}

function extractStructuredFields(output: unknown): Array<{ label: string; value: string }> {
  const payload = unwrapPayload(output);
  if (!payload) { return []; }
  const fields: Array<{ label: string; value: string }> = [];
  for (const [key, val] of Object.entries(payload)) {
    if (fields.length >= 6) { break; }
    if (SKIP_FIELD_KEYS.has(key)) { continue; }
    if (/secret|token|password|apikey|auth/i.test(key)) { continue; }
    const formatted = formatFieldValue(val);
    if (!formatted) { continue; }
    fields.push({ label: formatFieldLabel(key), value: formatted });
  }
  return fields;
}

/**
 * Concise single-line subject shown on collapsed MCP tool rows so users
 * can scan what each call actually touched without clicking into it.
 */
export function mcpInlineSummary(step: ToolUseStep, presentation: McpPresentation): string | undefined {
  const output = decode(step.output);
  if (presentation.kind === 'search' || presentation.kind === 'discovery') {
    if (presentation.query) { return presentation.query; }
    const items = resultItems(output);
    return items ? `${items.length}` : undefined;
  }

  const root = record(output);
  const data = (root ? record(root.data) : undefined) ?? root;
  if (data) {
    const draft = record(data.workflowDraft) ?? (Array.isArray(data.steps) && typeof data.finalDigest === 'string' ? data : undefined);
    if (draft) {
      const title = [draft.title, draft.name].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (title) { return title.trim(); }
    }
    const run = record(data.workflowRun) ?? (typeof data.runId === 'string' && typeof data.workflowName === 'string' ? data : undefined);
    if (run) {
      const label = [run.workflowName, run.runId, run.id].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      const status = typeof run.status === 'string' ? run.status : undefined;
      return [label, status].filter(Boolean).join(' · ') || undefined;
    }
    const logs = record(data.logSummary) ?? (record(data.counts) ? data : undefined);
    if (logs) {
      if (logs.denied === true) { return 'Access denied'; }
      const counts = record(logs.counts);
      if (counts) {
        const parts: string[] = [];
        if (typeof counts.fatal === 'number' && counts.fatal > 0) { parts.push(`${counts.fatal} fatal`); }
        if (typeof counts.error === 'number' && counts.error > 0) { parts.push(`${counts.error} error`); }
        if (typeof counts.warn === 'number' && counts.warn > 0) { parts.push(`${counts.warn} warn`); }
        if (parts.length > 0) { return parts.join(' · '); }
        if (typeof counts.error === 'number') { return '0 errors'; }
      }
    }
    const adapter = record(data.adapterSetup) ?? (typeof data.adapterName === 'string' ? data : undefined);
    if (adapter && typeof adapter.adapterName === 'string') {
      const stage = typeof adapter.stage === 'string' ? adapter.stage : undefined;
      return [adapter.adapterName, stage].filter(Boolean).join(' · ');
    }
    const items = resultItems(output);
    if (items && items.length > 0) {
      const first = itemInfo(items[0]);
      if (items.length === 1 && first?.name) {
        return first.status ? `${first.name} · ${first.status}` : first.name;
      }
      if (first?.name) {
        return items.length > 1 ? `${first.name} +${items.length - 1}` : first.name;
      }
    }
    const fallback = [data.title, data.name, data.label, data.summary, data.id].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    if (fallback) {
      return fallback.trim().slice(0, 80);
    }
  }

  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (trimmed && trimmed !== '[]' && trimmed !== '{}' && trimmed.length <= 80 && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return trimmed;
    }
  }
  return undefined;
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
  const fields = rows.length === 0 ? extractStructuredFields(output) : [];
  const text = items?.length === 0 ? (presentation.kind === 'call' ? 'No results' : 'No matching tools')
    : typeof output === 'string' ? output.slice(0, 300) : undefined;
  return { rows, fields, text, failure, more: Math.max(0, (items?.length ?? 0) - 5),
    details: { server: step.metadata?.mcpServerId, tool: step.toolName, target: presentation.target,
      query: presentation.kind !== 'call' ? step.input?.query : undefined, output } };
}
