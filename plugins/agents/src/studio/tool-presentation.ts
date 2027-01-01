import { cleanShellText } from '../contracts/shell-diagnostics.js';
import type { ToolUseStep, TurnStep } from '../contracts/index.js';

export type TranslateFn = (
  key: string,
  values?: Record<string, string | number>,
  fallback?: string,
) => string;

export type ToolVisibility = 'primary' | 'internal';

export interface ToolMeta {
  summary?: string;
  filePath?: string;
  badge?: string;
}

export interface RunPlanStep {
  label: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TruncatedOutput {
  text: string;
  truncated: boolean;
  totalChars: number;
}

export interface TaskLifecycleItem {
  kind: 'task_lifecycle';
  id: string;
  taskId: string;
  command: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
  durationMs: number;
  steps: ToolUseStep[];
  finalStep: ToolUseStep;
}

export interface ExplorationClusterItem {
  kind: 'exploration_cluster';
  id: string;
  steps: ToolUseStep[];
  searchCount: number;
  fileCount: number;
  skillCount: number;
  durationMs: number;
}

export interface InternalGroupItem {
  kind: 'internal_group';
  id: string;
  steps: ToolUseStep[];
  failedCount: number;
  durationMs: number;
}

export interface AskUserItem {
  kind: 'ask_user';
  id: string;
  step: ToolUseStep;
  question: string;
  answer?: string;
}

export interface SingleStepItem {
  kind: 'step';
  id: string;
  step: TurnStep;
}

export type DisplayStepItem =
  | TaskLifecycleItem
  | ExplorationClusterItem
  | InternalGroupItem
  | AskUserItem
  | SingleStepItem;

export type OutcomeCardDescriptor =
  | {
    kind: 'workflow_draft';
    id: string;
    title: string;
    destination?: string;
    baseDocumentHash: string;
    finalDigest: string;
    approvedDigest?: string;
    steps: ReadonlyArray<{ id: string; label: string; needs?: readonly string[] }>;
    validationErrors?: readonly string[];
    addedPermissions?: readonly string[];
  }
  | {
    kind: 'workflow_run';
    id: string;
    runId: string;
    workflowName: string;
    status: string;
    destination?: string;
    durationMs?: number;
    failedStep?: string;
  }
  | {
    kind: 'log_summary';
    id: string;
    denied?: boolean;
    windowStartUtc?: string;
    windowEndUtc?: string;
    counts?: { warn: number; error: number; fatal: number };
    topSources?: readonly string[];
    truncated?: boolean;
    logsHref?: string;
  }
  | {
    kind: 'adapter_setup';
    id: string;
    adapterName: string;
    stage: 'staged' | 'active';
    consumerVerified?: boolean;
  };

const INTERNAL_TOOL_NAMES = new Set([
  'memory get',
  'memory finding',
  'memory preference',
  'memory constraint',
  'memory correction',
  'memory blocker',
  'session save',
  'archive recall',
  'context retrieve',
  'reflect on progress',
  'assess tool risk',
  'tool search',
  'ask parent',
  'extract facts',
  'plan research',
  'plan generate',
  'plan generate refactor',
  'plan update',
]);

const EXPLORATION_SEARCH_TOOLS = new Set([
  'glob search',
  'glob',
  'find by name',
  'grep search',
  'grep',
  'search content',
  'find definition',
  'project structure',
  'code stats',
  'fs list',
  'list files',
  'list dir',
  'ls',
  'web search',
  'search web',
  'web fetch',
  'read url content',
]);

const EXPLORATION_FILE_TOOLS = new Set([
  'fs read',
  'read file',
  'read',
]);

const EXPLORATION_SKILL_TOOLS = new Set([
  'skill read',
]);

export function normalizeToolName(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[:_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function firstString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function safeJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function trimMiddleText(value: string, maxLen = 100): string {
  return value.length <= maxLen ? value : `${value.slice(0, maxLen - 1)}…`;
}

/**
 * Classifies whether a tool belongs to the user-facing primary stream
 * or to internal agent bookkeeping folded behind "Internal steps".
 */
export function getToolVisibility(toolName: string): ToolVisibility {
  return INTERNAL_TOOL_NAMES.has(normalizeToolName(toolName)) ? 'internal' : 'primary';
}

/**
 * Returns true for read-only codebase exploration tools eligible for semantic clustering.
 */
export function isReadExplorationTool(toolName: string): boolean {
  const n = normalizeToolName(toolName);
  return EXPLORATION_SEARCH_TOOLS.has(n)
    || EXPLORATION_FILE_TOOLS.has(n)
    || EXPLORATION_SKILL_TOOLS.has(n);
}

/**
 * Returns true when a tool modifies or creates source files.
 */
export function isWriteLikeTool(toolName: string): boolean {
  return /write|patch|edit|replace|batch|file[_ ]change|sed[_ ]file|multi[_ ]replace/i.test(toolName);
}

/**
 * Returns true for independent verification tools whose green accent represents a real check pass.
 */
export function isVerificationTool(toolName: string): boolean {
  const n = normalizeToolName(toolName);
  return n === 'verify go' || n === 'verify node' || n === 'plan validate';
}

/**
 * Returns true when a tool failure was caused by a confirmation/access policy denial rather than a crash.
 */
export function isPolicyDenial(step: ToolUseStep): boolean {
  if (step.status !== 'done' || step.success !== false) {
    return false;
  }
  const text = typeof step.output === 'string' ? step.output : '';
  return /^tool policy:/i.test(text.trim()) || /confirmation declined/i.test(text);
}

/**
 * Localizes standard tool policy denial strings while preserving exact EN fallback for S-364.31.
 */
export function formatPolicyDenialMessage(output: unknown, t: TranslateFn): string {
  const raw = typeof output === 'string' ? output.trim() : '';
  if (/confirmation declined/i.test(raw)) {
    return t('conversation.policyDeniedMessage', undefined, 'Tool policy: Confirmation declined');
  }
  return raw || t('conversation.policyDenied', undefined, 'Blocked by policy');
}

/**
 * Semantic icon mapping covering all KB Labs agent tool families.
 * Every returned name exists in studio/app/src/components/ui/icons.tsx AVAILABLE_ICONS.
 */
export function toolIconName(toolName: string): string {
  const n = normalizeToolName(toolName);
  if (n.startsWith('agent desk')) {
    return 'monitor';
  }
  if (n === 'fs read' || n === 'read file' || n === 'read') {
    return 'file-text';
  }
  if (n === 'fs write' || n === 'write file' || n === 'write' || n === 'plugin source batch') {
    return 'file-code';
  }
  if (
    n === 'fs patch'
    || n === 'patch file'
    || n === 'fs edit'
    || n === 'edit file'
    || n === 'edit'
    || n === 'multi edit'
    || n === 'multi replace file content'
    || n === 'sed file'
    || n === 'notebook edit'
    || n === 'file change'
    || n === 'fs replace'
    || n === 'mass replace'
  ) {
    return 'edit-3';
  }
  if (n === 'fs delete' || n === 'delete file' || n === 'remove file') {
    return 'trash';
  }
  if (n === 'fs list' || n === 'list files' || n === 'list dir' || n === 'ls') {
    return 'folder-open';
  }
  if (n === 'glob search' || n === 'glob' || n === 'find by name' || n === 'grep search' || n === 'grep' || n === 'search content' || n === 'find definition') {
    return 'search';
  }
  if (n === 'web search' || n === 'search web' || n === 'web fetch' || n === 'read url content') {
    return 'globe';
  }
  if (n.startsWith('browser ') || n === 'open browser url' || n === 'read browser page' || n === 'capture browser screenshot' || n === 'click browser pixel' || n === 'execute browser javascript' || n === 'list browser pages') {
    return 'monitor';
  }
  if (n === 'project structure') {
    return 'list-tree';
  }
  if (n === 'code stats') {
    return 'bar-chart';
  }
  if (n === 'skill read') {
    return 'book';
  }
  if (n === 'verify go' || n === 'verify node' || n === 'plan validate') {
    return 'shield-check';
  }
  if (n === 'shell exec' || n === 'bash' || n === 'exec command' || n === 'run command' || n === 'command status' || n === 'send command input') {
    return 'terminal';
  }
  if (n === 'task submit' || n === 'task status' || n === 'task collect' || n === 'run workflow' || n === 'manage task' || n === 'schedule') {
    return 'timer';
  }
  if (n.includes('todo')) {
    return 'clipboard-list';
  }
  if (n === 'plan write' || n === 'update plan') {
    return 'list';
  }
  if (n.startsWith('memory ') || n === 'session save' || n === 'archive recall' || n === 'context retrieve') {
    return 'database';
  }
  if (n === 'ask user' || n === 'ask parent' || n.startsWith('thread ') || n === 'send message') {
    return 'message';
  }
  if (n === 'reflect on progress') {
    return 'eye';
  }
  if (n === 'assess tool risk') {
    return 'shield-alert';
  }
  if (n.includes('rag') || n.includes('mind')) {
    return 'lightbulb';
  }
  if (n.includes('agent') || n.includes('subagent')) {
    return 'bot';
  }
  return 'plug';
}

/**
 * Maps raw tool IDs to human-readable labels via i18n.
 * Preserves English fallbacks for core tools to honor existing S-364.* contracts.
 */
export function formatToolName(name: string, t: TranslateFn): string {
  const n = normalizeToolName(name);
  if (n === 'fs read' || n === 'read file' || n === 'read') {
    return t('conversation.tool.read', undefined, 'Read');
  }
  if (n === 'fs write' || n === 'write file' || n === 'write') {
    return t('conversation.tool.write', undefined, 'Write');
  }
  if (
    n === 'fs patch'
    || n === 'patch file'
    || n === 'fs edit'
    || n === 'edit file'
    || n === 'edit'
    || n === 'multi edit'
    || n === 'multi replace file content'
    || n === 'sed file'
    || n === 'notebook edit'
    || n === 'file change'
  ) {
    return t('conversation.tool.edit', undefined, 'Edit');
  }
  if (n === 'fs replace') {
    return t('conversation.tool.replace', undefined, 'Replace');
  }
  if (n === 'mass replace') {
    return t('conversation.tool.massReplace', undefined, 'Mass replace');
  }
  if (n === 'plugin source batch') {
    return t('conversation.tool.batchWrite', undefined, 'Batch write');
  }
  if (n === 'fs delete' || n === 'delete file' || n === 'remove file') {
    return t('conversation.tool.delete', undefined, 'Delete');
  }
  if (n === 'fs list' || n === 'list files' || n === 'list dir' || n === 'ls') {
    return t('conversation.tool.list', undefined, 'List files');
  }
  if (n === 'glob search' || n === 'glob' || n === 'find by name') {
    return t('conversation.tool.glob', undefined, 'Glob');
  }
  if (n === 'grep search' || n === 'grep' || n === 'search content') {
    return t('conversation.tool.grep', undefined, 'Grep');
  }
  if (n === 'web search' || n === 'search web') {
    return t('conversation.tool.webSearch', undefined, 'Web search');
  }
  if (n === 'web fetch' || n === 'read url content') {
    return t('conversation.tool.webFetch', undefined, 'Web fetch');
  }
  if (n.startsWith('browser ') || n === 'open browser url' || n === 'read browser page' || n === 'capture browser screenshot' || n === 'click browser pixel' || n === 'execute browser javascript' || n === 'list browser pages') {
    return t('conversation.tool.browser', undefined, 'Browser');
  }
  if (n === 'find definition') {
    return t('conversation.tool.findDefinition', undefined, 'Find definition');
  }
  if (n === 'project structure') {
    return t('conversation.tool.projectStructure', undefined, 'Project structure');
  }
  if (n === 'code stats') {
    return t('conversation.tool.codeStats', undefined, 'Code stats');
  }
  if (n === 'skill read') {
    return t('conversation.tool.skillRead', undefined, 'Skill');
  }
  if (n === 'bash' || n === 'exec' || n === 'shell' || n === 'shell exec' || n === 'exec command' || n === 'run command' || n === 'command status' || n === 'send command input') {
    return t('conversation.tool.bash', undefined, 'Bash');
  }
  if (n === 'run workflow') {
    return t('conversation.tool.workflow', undefined, 'Workflow');
  }
  if (n === 'invoke subagent' || n === 'define subagent' || n === 'manage subagents') {
    return t('conversation.tool.subagent', undefined, 'Subagent');
  }
  if (n === 'verify go') {
    return t('conversation.tool.verifyGo', undefined, 'Go check');
  }
  if (n === 'verify node') {
    return t('conversation.tool.verifyNode', undefined, 'Node check');
  }
  if (n === 'task submit') {
    return t('conversation.tool.taskSubmit', undefined, 'Background task');
  }
  if (n === 'task status') {
    return t('conversation.tool.taskStatus', undefined, 'Task status');
  }
  if (n === 'task collect') {
    return t('conversation.tool.taskCollect', undefined, 'Task result');
  }
  if (n === 'plan write') {
    return t('conversation.tool.planWrite', undefined, 'Plan');
  }
  if (n === 'plan validate') {
    return t('conversation.tool.planValidate', undefined, 'Validate plan');
  }
  if (n === 'update plan') {
    return t('conversation.tool.updatePlan', undefined, 'Update plan');
  }
  if (n.includes('todo')) {
    return t('conversation.tool.todo', undefined, 'TodoWrite');
  }
  if (n === 'memory get') {
    return t('conversation.tool.memoryGet', undefined, 'Read memory');
  }
  if (n === 'memory finding') {
    return t('conversation.tool.memoryFinding', undefined, 'Save finding');
  }
  if (n === 'memory preference') {
    return t('conversation.tool.memoryPreference', undefined, 'Save preference');
  }
  if (n === 'memory constraint') {
    return t('conversation.tool.memoryConstraint', undefined, 'Save constraint');
  }
  if (n === 'memory correction') {
    return t('conversation.tool.memoryCorrection', undefined, 'Save correction');
  }
  if (n === 'memory blocker') {
    return t('conversation.tool.memoryBlocker', undefined, 'Save blocker');
  }
  if (n === 'session save') {
    return t('conversation.tool.sessionSave', undefined, 'Save session');
  }
  if (n === 'archive recall') {
    return t('conversation.tool.archiveRecall', undefined, 'Recall archive');
  }
  if (n === 'context retrieve') {
    return t('conversation.tool.contextRetrieve', undefined, 'Retrieve context');
  }
  if (n === 'ask user') {
    return t('conversation.tool.askUser', undefined, 'Ask user');
  }
  if (n === 'ask parent') {
    return t('conversation.tool.askParent', undefined, 'Escalate to coordinator');
  }
  if (n === 'reflect on progress') {
    return t('conversation.tool.reflect', undefined, 'Progress check');
  }
  if (n === 'assess tool risk') {
    return t('conversation.tool.assessRisk', undefined, 'Risk check');
  }
  if (n === 'thread send' || n === 'send message') {
    return t('conversation.tool.threadSend', undefined, 'Message agent');
  }
  if (n === 'thread read') {
    return t('conversation.tool.threadRead', undefined, 'Read thread');
  }
  if (n === 'thread info') {
    return t('conversation.tool.threadInfo', undefined, 'Thread info');
  }
  if (n === 'thread list') {
    return t('conversation.tool.threadList', undefined, 'List threads');
  }
  if (n === 'thread compact') {
    return t('conversation.tool.threadCompact', undefined, 'Compact thread');
  }
  if (n.startsWith('thread ')) {
    return t('conversation.tool.thread', undefined, 'Agent thread');
  }
  if (n === 'tool search') {
    return t('conversation.mcpSearchTools', undefined, 'Search tools');
  }
  if (n === 'agent desk open') {
    return t('conversation.tool.agentDeskOpen', undefined, 'Open preview');
  }
  if (n.includes('rag') || n.includes('mind')) {
    return t('conversation.tool.mind', undefined, 'Mind');
  }

  const colonIdx = name.indexOf(':');
  const base = colonIdx >= 0 ? name.slice(colonIdx + 1) : name;
  return base
    .replace(/[_-]/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Extracts concise, human-meaningful summary metadata for every tool family.
 */
export function getToolMeta(step: ToolUseStep, t: TranslateFn): ToolMeta {
  const input = step.input as Record<string, unknown> | null | undefined;
  if (!input) {
    return {};
  }

  const n = normalizeToolName(step.toolName);
  const isRead = n === 'fs read' || n === 'read file' || n === 'read';

  const filePath = firstString(input, ['path', 'Path', 'filePath', 'file_path', 'file', 'TargetFile', 'DirectoryPath', 'SearchDirectory']);
  if (filePath) {
    const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
    let badge: string | undefined;
    if (isRead) {
      const rawOffset = input.offset ?? input.startLine ?? input.start_line ?? input.StartLine;
      const rawLimit = input.limit ?? input.endLine ?? input.end_line ?? input.EndLine;
      if (rawOffset !== undefined && rawLimit !== undefined) {
        const start = Number(rawOffset);
        const end = input.endLine !== undefined || input.end_line !== undefined || input.EndLine !== undefined
          ? Number(rawLimit)
          : start + Math.max(0, Number(rawLimit) - 1);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          badge = `L${start}–${end}`;
        }
      } else if (rawLimit !== undefined && Number.isFinite(Number(rawLimit))) {
        badge = t(
          'conversation.linesBadge',
          { count: Number(rawLimit) },
          '{count, plural, one {# line} other {# lines}}',
        );
      }
    } else if (n === 'file change' && Array.isArray(input.files) && input.files.length > 1) {
      badge = t('conversation.filesCount', { count: input.files.length }, `${input.files.length} files`);
    }
    return { summary: fileName, filePath, badge };
  }

  if (n === 'skill read') {
    const name = firstString(input, ['name', 'skill', 'id']);
    return name ? { summary: name } : {};
  }

  if (n === 'find definition') {
    const symbol = firstString(input, ['symbol', 'name', 'query']);
    return symbol ? { summary: symbol } : {};
  }

  if (n === 'verify go' || n === 'verify node') {
    const selection = firstString(input, ['selection', 'target', 'path']);
    return selection ? { summary: trimMiddleText(selection, 80) } : {};
  }

  if (n === 'mass replace') {
    const pattern = firstString(input, ['pattern', 'query', 'search']);
    const files = Array.isArray(input.files) ? input.files.length : undefined;
    return {
      ...(pattern ? { summary: trimMiddleText(pattern, 80) } : {}),
      ...(files ? { badge: t('conversation.filesCount', { count: files }, `${files} files`) } : {}),
    };
  }

  if (n === 'plugin source batch') {
    const files = Array.isArray(input.files) ? input.files.length : undefined;
    return files
      ? { badge: t('conversation.filesCount', { count: files }, `${files} files`) }
      : {};
  }

  if (n === 'plan write' || n === 'plan validate') {
    const label = firstString(input, ['title', 'planId', 'id']);
    return label ? { summary: trimMiddleText(label, 80) } : {};
  }

  if (n === 'update plan') {
    const explanation = firstString(input, ['explanation', 'title']);
    const steps = extractRunPlanSteps(step);
    return {
      ...(explanation ? { summary: trimMiddleText(explanation, 80) } : {}),
      ...(steps.length > 0 ? { badge: t('conversation.stepsCount', { count: steps.length }, `${steps.length} steps`) } : {}),
    };
  }

  if (n.startsWith('memory ')) {
    const key = firstString(input, ['key', 'topic', 'name']);
    const summary = firstString(input, ['summary', 'value']);
    const parts = [key, summary].filter(Boolean);
    return parts.length ? { summary: trimMiddleText(parts.join(' — '), 90) } : {};
  }

  if (n === 'session save') {
    const note = firstString(input, ['note', 'summary', 'label']);
    return note ? { summary: trimMiddleText(note, 80) } : {};
  }

  if (n === 'task submit') {
    const cmd = firstString(input, ['command', 'cmd']);
    return cmd ? { summary: trimMiddleText(cleanShellText(cmd), 80) } : {};
  }

  if (n === 'task status' || n === 'task collect') {
    const out = safeJsonRecord(step.output);
    const taskId = firstString(input, ['taskId', 'id']);
    const rawStatus = out && typeof out.status === 'string' ? out.status.toLowerCase() : undefined;
    const statusBadge = rawStatus === 'queued'
      ? t('conversation.taskStatus.queued', undefined, 'queued')
      : rawStatus === 'running'
        ? t('conversation.taskStatus.running', undefined, 'running')
        : rawStatus === 'completed' || rawStatus === 'done'
          ? t('conversation.taskStatus.completed', undefined, 'completed')
          : rawStatus === 'failed'
            ? t('conversation.taskStatus.failed', undefined, 'failed')
            : rawStatus;
    return {
      ...(taskId ? { summary: taskId } : {}),
      ...(statusBadge ? { badge: statusBadge } : {}),
    };
  }

  if (n === 'ask user' || n === 'ask parent') {
    const question = firstString(input, ['question', 'prompt', 'message']);
    return question ? { summary: trimMiddleText(question, 96) } : {};
  }

  if (n === 'reflect on progress') {
    const summary = firstString(input, ['summary', 'note', 'status']);
    return summary ? { summary: trimMiddleText(summary, 96) } : {};
  }

  if (n === 'assess tool risk') {
    const tool = firstString(input, ['tool', 'toolName', 'name']);
    const scope = firstString(input, ['scope']);
    const text = [tool, scope].filter(Boolean).join(' · ');
    return text ? { summary: trimMiddleText(text, 80) } : {};
  }

  if (n.startsWith('thread ')) {
    const recipient = firstString(input, ['recipient', 'to', 'threadId']);
    const message = firstString(input, ['message', 'text']);
    const text = [recipient, message].filter(Boolean).join(' — ');
    return text ? { summary: trimMiddleText(text, 90) } : {};
  }

  if (n === 'agent desk open') {
    const url = firstString(input, ['url']);
    return url ? { summary: trimMiddleText(url, 80) } : {};
  }

  const query = firstString(input, ['query', 'Query', 'text', 'pattern', 'Pattern', 'search', 'url', 'Url', 'url_to_fetch']);
  if (query) {
    return { summary: trimMiddleText(query, 100) };
  }

  const command = firstString(input, ['command', 'CommandLine', 'cmd']);
  if (command) {
    return { summary: trimMiddleText(cleanShellText(command), 100) };
  }

  if (isWriteLikeTool(step.toolName)) {
    return {};
  }

  const content = firstString(input, ['content', 'message']);
  if (content) {
    return { summary: trimMiddleText(content, 100) };
  }

  return {};
}

/**
 * Extracts structured steps from an `update_plan` tool call for compact checklist rendering.
 */
export function extractRunPlanSteps(step: ToolUseStep): RunPlanStep[] {
  if (normalizeToolName(step.toolName) !== 'update plan') {
    return [];
  }
  const input = step.input as Record<string, unknown> | null | undefined;
  const rawSteps = Array.isArray(input?.steps)
    ? input.steps
    : Array.isArray(input?.plan)
      ? input.plan
      : [];

  return rawSteps.flatMap((item): RunPlanStep[] => {
    if (!item || typeof item !== 'object') {
      return [];
    }
    const rec = item as Record<string, unknown>;
    const label = firstString(rec, ['step', 'label', 'title', 'description']);
    if (!label) {
      return [];
    }
    const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : 'pending';
    const status: RunPlanStep['status'] = rawStatus === 'completed' || rawStatus === 'done'
      ? 'completed'
      : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running'
        ? 'in_progress'
        : 'pending';
    return [{ label, status }];
  });
}

function extractTaskId(step: ToolUseStep): string | undefined {
  const n = normalizeToolName(step.toolName);
  if (n !== 'task submit' && n !== 'task status' && n !== 'task collect') {
    return undefined;
  }
  const input = step.input as Record<string, unknown> | null | undefined;
  const fromInput = input ? firstString(input, ['taskId', 'id']) : undefined;
  if (fromInput) {
    return fromInput;
  }
  const out = safeJsonRecord(step.output);
  return out ? firstString(out, ['taskId', 'id']) : undefined;
}

function taskStatusFromStep(step: ToolUseStep, isStreaming: boolean): TaskLifecycleItem['status'] {
  if (step.status === 'pending') {
    return isStreaming ? 'running' : 'interrupted';
  }
  if (step.status === 'error' || step.success === false) {
    return 'failed';
  }
  const out = safeJsonRecord(step.output);
  const raw = out && typeof out.status === 'string' ? out.status.toLowerCase() : undefined;
  if (raw === 'queued') { return 'queued'; }
  if (raw === 'running') { return isStreaming ? 'running' : 'interrupted'; }
  if (raw === 'failed' || raw === 'error') { return 'failed'; }
  if (raw === 'completed' || raw === 'done') { return 'completed'; }
  return normalizeToolName(step.toolName) === 'task collect' ? 'completed' : 'running';
}

function isStepCleanCompleted(step: ToolUseStep): boolean {
  return step.status === 'done' && step.success !== false && !step.metadata?.diff;
}

/**
 * Transforms a flat step list into higher-signal semantic display items:
 * 1. Merges task_submit / task_status / task_collect sharing a taskId into one lifecycle row.
 * 2. Renders ask_user calls as calm inline Q&A cards.
 * 3. Clusters 3+ consecutive completed read-only exploration steps.
 * 4. Folds 2+ consecutive internal bookkeeping steps behind a quiet toggle.
 */
export function groupDisplaySteps(steps: TurnStep[], isStreaming: boolean): DisplayStepItem[] {
  // First pass: merge task lifecycle calls sharing the same taskId while preserving first-seen position.
  const taskIndices = new Map<string, number>();
  const intermediate: Array<TurnStep | TaskLifecycleItem> = [];

  for (const step of steps) {
    if (step.type === 'tool_use') {
      const taskId = extractTaskId(step);
      if (taskId) {
        const existingIdx = taskIndices.get(taskId);
        if (existingIdx !== undefined) {
          const item = intermediate[existingIdx] as TaskLifecycleItem;
          const n = normalizeToolName(step.toolName);
          const input = step.input as Record<string, unknown> | null | undefined;
          const nextCommand = n === 'task submit' && input
            ? firstString(input, ['command', 'cmd']) ?? item.command
            : item.command;
          item.steps.push(step);
          item.command = cleanShellText(nextCommand);
          item.durationMs += step.durationMs ?? 0;
          item.finalStep = step;
          item.status = taskStatusFromStep(step, isStreaming);
          continue;
        }
        const input = step.input as Record<string, unknown> | null | undefined;
        const cmd = input ? firstString(input, ['command', 'cmd']) : undefined;
        const lifecycle: TaskLifecycleItem = {
          kind: 'task_lifecycle',
          id: `task-${taskId}-${step.id}`,
          taskId,
          command: cmd ? cleanShellText(cmd) : taskId,
          status: taskStatusFromStep(step, isStreaming),
          durationMs: step.durationMs ?? 0,
          steps: [step],
          finalStep: step,
        };
        taskIndices.set(taskId, intermediate.length);
        intermediate.push(lifecycle);
        continue;
      }
    }
    intermediate.push(step);
  }

  // Second pass: group exploration runs (3+) and internal bookkeeping runs (2+).
  const isTaskLifecycle = (item: TurnStep | TaskLifecycleItem): item is TaskLifecycleItem =>
    'kind' in item && item.kind === 'task_lifecycle';
  const result: DisplayStepItem[] = [];
  let i = 0;

  while (i < intermediate.length) {
    const entry = intermediate[i]!;
    if (isTaskLifecycle(entry)) {
      result.push(entry);
      i++;
      continue;
    }

    if (entry.type === 'tool_use' && normalizeToolName(entry.toolName) === 'ask user') {
      const input = entry.input as Record<string, unknown> | null | undefined;
      const question = (input ? firstString(input, ['question', 'prompt', 'message']) : undefined) ?? '';
      const answer = entry.status === 'done' && typeof entry.output === 'string' && entry.output.trim()
        ? entry.output.trim()
        : undefined;
      if (question) {
        result.push({ kind: 'ask_user', id: entry.id, step: entry, question, answer });
        i++;
        continue;
      }
    }

    if (entry.type === 'tool_use' && isReadExplorationTool(entry.toolName) && isStepCleanCompleted(entry)) {
      const cluster: ToolUseStep[] = [];
      let j = i;
      while (j < intermediate.length) {
        const candidate = intermediate[j]!;
        if (isTaskLifecycle(candidate) || candidate.type !== 'tool_use') { break; }
        if (!isReadExplorationTool(candidate.toolName) || !isStepCleanCompleted(candidate)) { break; }
        cluster.push(candidate);
        j++;
      }
      if (cluster.length >= 3) {
        let searchCount = 0;
        let fileCount = 0;
        let skillCount = 0;
        let durationMs = 0;
        for (const s of cluster) {
          const n = normalizeToolName(s.toolName);
          if (EXPLORATION_SKILL_TOOLS.has(n)) { skillCount++; }
          else if (EXPLORATION_FILE_TOOLS.has(n)) { fileCount++; }
          else { searchCount++; }
          durationMs += s.durationMs ?? 0;
        }
        result.push({
          kind: 'exploration_cluster',
          id: `explore-${cluster[0]!.id}`,
          steps: cluster,
          searchCount,
          fileCount,
          skillCount,
          durationMs,
        });
        i = j;
        continue;
      }
    }

    if (entry.type === 'tool_use' && getToolVisibility(entry.toolName) === 'internal' && !entry.metadata?.uiHint) {
      const internalRun: ToolUseStep[] = [];
      let j = i;
      while (j < intermediate.length) {
        const candidate = intermediate[j]!;
        if (isTaskLifecycle(candidate) || candidate.type !== 'tool_use') { break; }
        if (getToolVisibility(candidate.toolName) !== 'internal' || candidate.metadata?.uiHint) { break; }
        internalRun.push(candidate);
        j++;
      }
      if (internalRun.length >= 2) {
        const failedCount = internalRun.filter((s) => s.status === 'error' || s.success === false).length;
        const durationMs = internalRun.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);
        result.push({
          kind: 'internal_group',
          id: `internal-${internalRun[0]!.id}`,
          steps: internalRun,
          failedCount,
          durationMs,
        });
        i = j;
        continue;
      }
    }

    result.push({ kind: 'step', id: entry.id, step: entry });
    i++;
  }

  return result;
}

/**
 * Extracts rich KB Labs OutcomeCard descriptors from structured tool/MCP outputs.
 */
export function extractOutcomeCard(step: ToolUseStep): OutcomeCardDescriptor | null {
  if (step.status !== 'done') {
    return null;
  }
  const metaStructured = safeJsonRecord(step.metadata?.structured);
  const parsedOut = safeJsonRecord(step.output);
  const root = metaStructured ?? parsedOut;
  if (!root) {
    return null;
  }
  const payload = safeJsonRecord(root.data) ?? root;

  // WorkflowDraftCard
  const draft = safeJsonRecord(payload.workflowDraft) ?? payload;
  if (
    typeof draft.baseDocumentHash === 'string'
    && typeof draft.finalDigest === 'string'
    && Array.isArray(draft.steps)
    && draft.steps.length > 0
  ) {
    const steps = draft.steps.flatMap((item): Array<{ id: string; label: string; needs?: readonly string[] }> => {
      const rec = safeJsonRecord(item);
      if (!rec || typeof rec.id !== 'string' || typeof rec.label !== 'string') { return []; }
      return [{
        id: rec.id,
        label: rec.label,
        ...(Array.isArray(rec.needs) ? { needs: rec.needs.filter((n): n is string => typeof n === 'string') } : {}),
      }];
    });
    if (steps.length > 0) {
      return {
        kind: 'workflow_draft',
        id: `wf-draft-${step.id}`,
        title: firstString(draft, ['title', 'name']) ?? 'Workflow draft',
        destination: firstString(draft, ['destination']),
        baseDocumentHash: draft.baseDocumentHash,
        finalDigest: draft.finalDigest,
        approvedDigest: firstString(draft, ['approvedDigest']),
        steps,
        validationErrors: Array.isArray(draft.validationErrors)
          ? draft.validationErrors.filter((e): e is string => typeof e === 'string')
          : undefined,
        addedPermissions: Array.isArray(draft.addedPermissions)
          ? draft.addedPermissions.filter((p): p is string => typeof p === 'string')
          : undefined,
      };
    }
  }

  // AdapterSetupCard
  const adapter = safeJsonRecord(payload.adapterSetup) ?? payload;
  if (
    typeof adapter.adapterName === 'string'
    && (adapter.stage === 'staged' || adapter.stage === 'active')
  ) {
    return {
      kind: 'adapter_setup',
      id: `adapter-${step.id}`,
      adapterName: adapter.adapterName,
      stage: adapter.stage,
      consumerVerified: typeof adapter.consumerVerified === 'boolean' ? adapter.consumerVerified : undefined,
    };
  }

  // LogSummaryCard (denied or counts)
  const logSummary = safeJsonRecord(payload.logSummary) ?? payload;
  const counts = safeJsonRecord(logSummary.counts);
  if (
    logSummary.denied === true
    && (logSummary.kind === 'log_summary' || normalizeToolName(step.toolName).includes('log'))
  ) {
    return { kind: 'log_summary', id: `logs-${step.id}`, denied: true };
  }
  if (
    counts
    && typeof counts.warn === 'number'
    && typeof counts.error === 'number'
    && typeof counts.fatal === 'number'
  ) {
    return {
      kind: 'log_summary',
      id: `logs-${step.id}`,
      windowStartUtc: firstString(logSummary, ['windowStartUtc']),
      windowEndUtc: firstString(logSummary, ['windowEndUtc']),
      counts: { warn: counts.warn, error: counts.error, fatal: counts.fatal },
      topSources: Array.isArray(logSummary.topSources)
        ? logSummary.topSources.filter((s): s is string => typeof s === 'string')
        : undefined,
      truncated: typeof logSummary.truncated === 'boolean' ? logSummary.truncated : undefined,
      logsHref: firstString(logSummary, ['logsHref', 'destination']),
    };
  }

  // WorkflowRunCard
  const runObj = safeJsonRecord(payload.workflowRun) ?? payload;
  if (
    typeof runObj.runId === 'string'
    && typeof runObj.workflowName === 'string'
    && typeof runObj.status === 'string'
  ) {
    return {
      kind: 'workflow_run',
      id: `wf-run-${step.id}`,
      runId: runObj.runId,
      workflowName: runObj.workflowName,
      status: runObj.status,
      destination: firstString(runObj, ['destination']),
      durationMs: typeof runObj.durationMs === 'number' ? runObj.durationMs : undefined,
      failedStep: firstString(runObj, ['failedStep']),
    };
  }

  return null;
}

/**
 * Formats tool summary parts capped at `maxItems` distinct entries with a localized overflow indicator.
 */
export function summarizeToolLabels(
  counts: Record<string, number>,
  t: TranslateFn,
  maxItems = 3,
): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) {
    return '';
  }
  const shown = entries.slice(0, maxItems).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const hidden = entries.length - shown.length;
  if (hidden > 0) {
    shown.push(t('conversation.moreToolsCount', { count: hidden }, `+${hidden} more`));
  }
  return shown.join(' · ');
}

/**
 * Formats arbitrary tool output with honest truncation metadata.
 */
export function formatOutputWithTruncation(output: unknown, maxChars = 2000): TruncatedOutput {
  let raw: string;
  if (typeof output === 'string') {
    raw = output;
  } else {
    try {
      raw = JSON.stringify(output, null, 2);
    } catch {
      raw = String(output);
    }
  }
  const totalChars = raw.length;
  if (totalChars <= maxChars) {
    return { text: raw, truncated: false, totalChars };
  }
  return { text: raw.slice(0, maxChars), truncated: true, totalChars };
}
