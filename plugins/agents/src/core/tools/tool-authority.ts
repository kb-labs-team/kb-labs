import type { McpTarget } from '../../contracts/tool-pack.js';
import { pluginSourceBatch } from '../../tools/tools/filesystem/plugin-source-batch.js';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isToolPermittedByAccessProfile, type ThreadAccessProfileId } from './access-profile.js';
import { canonicalizeWriteTarget, isSensitiveWritePath } from '../../tools/utils.js';

export type ToolPolicyMode = 'ask' | 'auto' | 'full';
export interface ToolAuthorityRequest {
  name: string;
  readOnly: boolean;
  capability?: string;
  input: Record<string, unknown>;
  workingDir?: string;
  hardDenied?: boolean;
  withinGrantedScope?: boolean;
  accessProfile?: ThreadAccessProfileId;
  isMcp?: boolean;
  mcpTarget?: McpTarget;
  scopedVerification?: boolean;
  signal?: AbortSignal;
}
export interface RiskAssessment {
  risk: 'low' | 'high' | 'uncertain' | 'invalid';
  tokens: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  costUsd?: number | null;
}
export interface ToolAuthorityServices {
  isApproved?: (request: ToolAuthorityRequest) => Promise<boolean>;
  classify?: (request: ToolAuthorityRequest) => Promise<RiskAssessment | null>;
  confirm?: (request: ToolAuthorityRequest, assessment?: RiskAssessment) => Promise<boolean>;
}
export interface ToolAuthorityResult {
  allowed: boolean;
  reason: string;
  assessment?: RiskAssessment;
}

type ToolAccess = Pick<ToolAuthorityRequest, 'name' | 'capability' | 'readOnly' | 'withinGrantedScope'>;

function supportsCommandApproval(request: ToolAccess): boolean {
  return request.name === 'shell_exec' && request.capability === 'shell';
}

/** Discovery can rule out a tool but never grants permission to run it. */
export function mayRunWithoutConfirmation(request: ToolAccess, hasCommandApprovals: boolean): boolean {
  return Boolean(standingPermission(request)?.allowed || (hasCommandApprovals && supportsCommandApproval(request)));
}

const approvedWrites = new Set(['fs_write', 'fs_patch', 'fs_replace', 'mass_replace']);

function isSensitiveFilesystemWrite(request: ToolAuthorityRequest): boolean {
  if (request.name === 'mass_replace') {
    const rawScope = request.input.scope;
    const scope = typeof rawScope === 'string' && rawScope.trim() !== '' ? rawScope : '.';
    const target = canonicalizeWriteTarget(request.workingDir, scope);
    if (target.escapes || isSensitiveWritePath(target.relative)) {
      return true;
    }
    const filesPattern = request.input.files;
    if (typeof filesPattern === 'string' && isSensitiveWritePath(filesPattern)) {
      return true;
    }
    return false;
  }

  const rawPath = request.input.path;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return true;
  }
  const target = canonicalizeWriteTarget(request.workingDir, rawPath);
  return target.escapes || isSensitiveWritePath(target.relative);
}

// A low score can only clear a simple, non-mutating command. Never infer
// shell semantics from a prefix or let an assessment authorize arbitrary code.
export function eligibleForAutomaticExecution(request: ToolAuthorityRequest): boolean {
  const command = request.input.command;
  if (!supportsCommandApproval(request) || typeof command !== 'string') { return false; }
  const cwd = typeof request.input.cwd === 'string' ? request.input.cwd.trim() : '';
  if (!request.workingDir && cwd) { return false; }
  if (command.length > 500 || /[^ -~]/.test(command)) { return false; }
  try {
    const root = request.workingDir && realpathSync(request.workingDir);
    const dir = request.workingDir && realpathSync(resolve(request.workingDir, cwd));
    if (root && dir) {
      const path = relative(root, dir);
      if (isAbsolute(path) || path.startsWith('..')) { return false; }
    }
    return command.split('&&').every(part => {
      const operation = part.trim();
      if (operation === 'cat package.json') {
        return Boolean(dir && lstatSync(join(dir, 'package.json')).isFile());
      }
      return /^(?:pwd|ls(?: +-[laht]+)*|git +branch +--show-current|(?:node|pnpm|npm|git) +--version|echo +[a-zA-Z0-9._ -]+)$/.test(operation)
        || /^git +status(?: +(?:--short|--branch|--porcelain|-sb|-s))*$/.test(operation);
    });
  } catch { return false; }
}

export class ConfirmationError extends Error {
  constructor(readonly reason: 'expired' | 'delivery failed' | 'unavailable for this run' | 'requires an updated Activity host' | 'no longer valid' | 'could not read the answer. Retry the operation.') {
    super('Confirmation ' + reason);
  }
}

async function requireApproval(
  request: ToolAuthorityRequest, services: ToolAuthorityServices, assessment?: RiskAssessment,
): Promise<ToolAuthorityResult> {
  const details = assessment ? { assessment } : {};
  if (request.signal?.aborted) { return { allowed: false, reason: 'Execution stopped', ...details }; }
  let approved = false;
  let reason = 'Confirmation unavailable';
  try {
    const response = await services.confirm?.(request, assessment);
    approved = response === true;
    if (response === false) { reason = 'Confirmation declined'; }
  } catch (error) {
    if (error instanceof ConfirmationError) {
      reason = error.message;
      if (request.name === 'shell_exec' && error.reason === 'unavailable for this run') {
        reason += '. shell_exec did not run. Do not retry the denied command. Continue other permitted work and identify any checks that remain unverified.';
      }
    }
  }
  if (request.signal?.aborted) { return { allowed: false, reason: 'Execution stopped', ...details }; }
  return { allowed: approved, reason: approved ? 'Confirmed' : reason, ...details };
}

/** Shared static decision for discovery and dispatch. A grant still needs the actual arguments. */
function standingPermission(request: ToolAccess): ToolAuthorityResult | undefined {
  if (request.readOnly || (request.name === 'report' && request.capability === 'interaction')) {
    return { allowed: true, reason: 'Read or reporting permitted' };
  }
  if (request.capability === 'mcp_settings' && ['mcp_add', 'mcp_update', 'mcp_remove', 'plugin_propose_enable'].includes(request.name)) {
    return { allowed: true, reason: 'Proposal only. Human approval is required to apply it.' };
  }
  if (request.capability === 'planning' && request.withinGrantedScope &&
      ['plan_write', 'plan_validate'].includes(request.name)) {
    return { allowed: true, reason: 'Session-scoped planning permitted' };
  }
  return undefined;
}

/** Deterministic authority is evaluated before any model or user decision. */
export async function authorizeTool(
  request: ToolAuthorityRequest, mode: ToolPolicyMode, services: ToolAuthorityServices = {},
): Promise<ToolAuthorityResult> {
  if (request.signal?.aborted || request.hardDenied || !['ask', 'auto', 'full'].includes(mode)) {
    return { allowed: false, reason: 'Blocked by hard policy' };
  }
  if (request.accessProfile && request.accessProfile !== 'all') {
    const decision = isToolPermittedByAccessProfile(request.accessProfile, {
      name: request.name, readOnly: request.readOnly, capability: request.capability, isMcp: request.isMcp,
    });
    if (!decision.allowed) { return { allowed: false, reason: decision.reason ?? 'Blocked by thread access profile' }; }
  }
  if (request.name === 'fs_write') {
    const batch = pluginSourceBatch(request.workingDir, request.input);
    if (batch && 'error' in batch) { return { allowed: false, reason: batch.error }; }
  }
  const standing = standingPermission(request);
  if (standing) { return standing; }
  if (mode !== 'full' && services.isApproved && eligibleForAutomaticExecution(request)) {
    try {
      if (await services.isApproved(request) && !request.signal?.aborted) {
        return { allowed: true, reason: 'Approved project command' };
      }
    } catch { /* An unavailable grant never permits execution. Continue with the selected policy. */ }
  }
  if (mode === 'ask') { return requireApproval(request, services); }
  if (request.scopedVerification && request.capability === 'verification' && !request.isMcp && Object.keys(request.input).length === 0) {
    return { allowed: true, reason: 'Operator-selected isolated test' };
  }
  if (mode === 'full') {
    return { allowed: true, reason: 'Operation permitted within granted scope' };
  }
  // A risk score cannot authorize remote execution. The MCP pack still
  // rechecks the project grant after the operator replies.
  if (request.isMcp || request.capability === 'mcp') {
    return requireApproval(request, services);
  }
  if (request.capability === 'filesystem' && approvedWrites.has(request.name)) {
    if (isSensitiveFilesystemWrite(request)) {
      // Never auto-approve or delegate sensitive path writes (.git/**, .kb/**,
      // .github/workflows/**, .env* except .env.example/.env.sample) to an LLM
      // risk classifier where prompt injection could downgrade the score.
      return requireApproval(request, services, { risk: 'high', tokens: null });
    }
    return { allowed: true, reason: 'Scoped write permitted' };
  }
  if ((request.capability === 'delegation' && ['task_submit', 'task_status', 'task_collect'].includes(request.name)) ||
      (request.capability === 'planning' && ['plan_write', 'plan_validate'].includes(request.name))) {
    return { allowed: true, reason: 'Scoped write permitted' };
  }

  let assessment: RiskAssessment | null = null;
  try { assessment = await services.classify?.(request) ?? null; } catch { /* Fail closed. */ }
  if (!assessment || !['low', 'high', 'uncertain'].includes(assessment.risk) ||
      !(assessment.tokens === null || (Number.isFinite(assessment.tokens) && assessment.tokens >= 0))) {
    return { allowed: false, reason: 'Risk assessment unavailable or invalid', ...(assessment ? { assessment } : {}) };
  }
  if (!request.signal?.aborted && assessment.risk === 'low' && eligibleForAutomaticExecution(request)) {
    return { allowed: true, reason: 'Low-risk shell command', assessment };
  }
  return requireApproval(request, services, assessment);
}

/** Only tools with an independently enforced local scope can bypass prompts. */
export function hasGrantedToolScope(name: string, capability?: string): boolean {
  if (capability === 'threads') { return ['thread_send', 'thread_compact'].includes(name); }
  if (capability === 'filesystem') { return approvedWrites.has(name); }
  if (capability === 'planning') { return ['plan_write', 'plan_validate'].includes(name); }
  if (capability === 'organization') { return ['todo_create', 'todo_update'].includes(name); }
  if (capability === 'memory') { return ['memory_correction'].includes(name); }
  if (capability === 'delegation') { return ['task_submit', 'task_status', 'task_collect'].includes(name); }
  return false;
}
