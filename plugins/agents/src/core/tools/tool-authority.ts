import type { McpTarget } from '../../contracts/tool-pack.js';
import type { ToolConfirmationDecision } from '../../contracts/events.js';
import { pluginSourceBatch } from '../../tools/tools/filesystem/plugin-source-batch.js';
import { isToolPermittedByAccessProfile, type ThreadAccessProfileId } from './access-profile.js';
import { canonicalizeWriteTarget, isSensitiveWritePath } from '../../tools/utils.js';
import {
  parseSafeDevCommand,
  parseSafeReadOnlyCommand,
  type DirectCommandSegment,
} from './safe-commands.js';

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
  nonHumanPrincipal?: boolean;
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
export interface ToolAuthorityConfirmOptions {
  allowedDecisions: ToolConfirmationDecision[];
  devTrustNote?: boolean;
}
export interface ToolAuthorityServices {
  isApproved?: (request: ToolAuthorityRequest) => Promise<boolean>;
  isSessionCommandApproved?: (request: ToolAuthorityRequest) => Promise<boolean>;
  isDevCommandApproved?: (request: ToolAuthorityRequest) => Promise<boolean>;
  isEditApproved?: () => Promise<boolean>;
  classify?: (request: ToolAuthorityRequest) => Promise<RiskAssessment | null>;
  confirm?: (
    request: ToolAuthorityRequest,
    assessment?: RiskAssessment,
    options?: ToolAuthorityConfirmOptions,
  ) => Promise<boolean>;
}
export interface ToolAuthorityResult {
  allowed: boolean;
  reason: string;
  assessment?: RiskAssessment;
  directExec?: DirectCommandSegment[];
}

type ToolAccess = Pick<ToolAuthorityRequest, 'name' | 'capability' | 'readOnly' | 'withinGrantedScope'>;

function supportsCommandApproval(request: ToolAccess): boolean {
  return request.name === 'shell_exec' && request.capability === 'shell';
}

/** Discovery can rule out a tool but never grants permission to run it. */
export function mayRunWithoutConfirmation(request: ToolAccess, hasCommandApprovals: boolean): boolean {
  return Boolean(standingPermission(request)?.allowed || (hasCommandApprovals && supportsCommandApproval(request)));
}

export const APPROVED_WORKSPACE_WRITES = new Set(['fs_write', 'fs_patch', 'fs_replace', 'mass_replace']);

export function isSensitiveFilesystemWrite(request: ToolAuthorityRequest): boolean {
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

/** Tier 0: bounded read-only inspection safe for zero-LLM Auto execution. */
export function eligibleForAutoReadOnlyShell(request: ToolAuthorityRequest): ReturnType<typeof parseSafeReadOnlyCommand> {
  if (!supportsCommandApproval(request)) { return null; }
  return parseSafeReadOnlyCommand({
    command: request.input.command,
    cwd: request.input.cwd,
    workingDir: request.workingDir,
  });
}

/** Tier 1: bounded single dev/test/build command (never silently run without session trust). */
export function eligibleForAutoDevShell(request: ToolAuthorityRequest): ReturnType<typeof parseSafeDevCommand> {
  if (!supportsCommandApproval(request)) { return null; }
  return parseSafeDevCommand({
    command: request.input.command,
    cwd: request.input.cwd,
    workingDir: request.workingDir,
  });
}

/** Exact bounded read-only command eligible for saving across chats in a project (excludes echo). */
export function eligibleForProjectSavedCommand(request: ToolAuthorityRequest): ReturnType<typeof parseSafeReadOnlyCommand> {
  if (!supportsCommandApproval(request)) { return null; }
  return parseSafeReadOnlyCommand({
    command: request.input.command,
    cwd: request.input.cwd,
    workingDir: request.workingDir,
  }, { allowEcho: false });
}

/**
 * Backwards-compatible alias for Tier 0 automatic eligibility checks.
 */
export function eligibleForAutomaticExecution(request: ToolAuthorityRequest): boolean {
  return Boolean(eligibleForAutoReadOnlyShell(request));
}

export class ConfirmationError extends Error {
  constructor(readonly reason: 'expired' | 'delivery failed' | 'unavailable for this run' | 'requires an updated Activity host' | 'no longer valid' | 'could not read the answer. Retry the operation.') {
    super('Confirmation ' + reason);
  }
}

async function requireApproval(
  request: ToolAuthorityRequest,
  services: ToolAuthorityServices,
  assessment?: RiskAssessment,
  options?: ToolAuthorityConfirmOptions,
  directExec?: DirectCommandSegment[],
): Promise<ToolAuthorityResult> {
  const details = assessment ? { assessment } : {};
  if (request.signal?.aborted) { return { allowed: false, reason: 'Execution stopped', ...details }; }
  let approved = false;
  let reason = 'Confirmation unavailable';
  const confirmOptions: ToolAuthorityConfirmOptions = options ?? { allowedDecisions: ['approve', 'decline'] };
  try {
    const response = await services.confirm?.(request, assessment, confirmOptions);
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
  return {
    allowed: approved,
    reason: approved ? 'Confirmed' : reason,
    ...details,
    ...(approved && directExec ? { directExec } : {}),
  };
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

function isPluginSourceBatchRequest(request: ToolAuthorityRequest): boolean {
  if (request.name !== 'fs_write') { return false; }
  const batch = pluginSourceBatch(request.workingDir, request.input);
  return Boolean(batch && !('error' in batch));
}

function validAssessment(assessment: RiskAssessment | null): assessment is RiskAssessment & { risk: 'low' | 'high' | 'uncertain' } {
  return Boolean(
    assessment
    && ['low', 'high', 'uncertain'].includes(assessment.risk)
    && (assessment.tokens === null || (Number.isFinite(assessment.tokens) && assessment.tokens >= 0)),
  );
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

  const isHuman = !request.nonHumanPrincipal;

  if (mode === 'full') {
    return { allowed: true, reason: 'Operation permitted within granted scope' };
  }

  // ── Mode: ASK ─────────────────────────────────────────────────────────────
  if (mode === 'ask') {
    const readOnlyShell = eligibleForProjectSavedCommand(request);
    if (readOnlyShell && isHuman) {
      try {
        if (await services.isSessionCommandApproved?.(request) && !request.signal?.aborted) {
          return { allowed: true, reason: 'Approved session command', directExec: readOnlyShell.segments };
        }
        if (await services.isApproved?.(request) && !request.signal?.aborted) {
          return { allowed: true, reason: 'Approved project command', directExec: readOnlyShell.segments };
        }
      } catch { /* Unavailable store never grants permission. */ }
      return requireApproval(request, services, undefined, {
        allowedDecisions: ['approve', 'approve_session', 'approve_project', 'decline'],
      }, readOnlyShell.segments);
    }

    const devShell = eligibleForAutoDevShell(request);
    if (devShell && isHuman) {
      try {
        if (await services.isSessionCommandApproved?.(request) && !request.signal?.aborted) {
          return { allowed: true, reason: 'Approved dev command in session', directExec: devShell.segments };
        }
        if (await services.isDevCommandApproved?.(request) && !request.signal?.aborted) {
          return { allowed: true, reason: 'Approved dev commands in session', directExec: devShell.segments };
        }
      } catch { /* Unavailable store never grants permission. */ }
      return requireApproval(request, services, undefined, {
        allowedDecisions: ['approve', 'approve_session', 'decline'],
        devTrustNote: true,
      }, devShell.segments);
    }

    if (
      request.capability === 'filesystem'
      && APPROVED_WORKSPACE_WRITES.has(request.name)
      && !isSensitiveFilesystemWrite(request)
      && !isPluginSourceBatchRequest(request)
      && isHuman
    ) {
      try {
        if (await services.isEditApproved?.() && !request.signal?.aborted) {
          return { allowed: true, reason: 'Workspace edits accepted for this chat' };
        }
      } catch { /* Unavailable store never grants permission. */ }
      return requireApproval(request, services, undefined, {
        allowedDecisions: ['approve', 'approve_session_edits', 'decline'],
      });
    }

    return requireApproval(request, services, undefined, {
      allowedDecisions: ['approve', 'decline'],
    });
  }

  // ── Mode: AUTO ────────────────────────────────────────────────────────────
  if (request.scopedVerification && request.capability === 'verification' && !request.isMcp && Object.keys(request.input).length === 0) {
    return { allowed: true, reason: 'Operator-selected isolated test' };
  }
  // A risk score cannot authorize remote execution. The MCP pack still
  // rechecks the project grant after the operator replies.
  if (request.isMcp || request.capability === 'mcp') {
    return requireApproval(request, services, undefined, { allowedDecisions: ['approve', 'decline'] });
  }
  if (request.capability === 'filesystem' && APPROVED_WORKSPACE_WRITES.has(request.name)) {
    if (isSensitiveFilesystemWrite(request)) {
      // Never auto-approve or delegate sensitive path writes (.git/**, .kb/**,
      // .github/workflows/**, .env* except .env.example/.env.sample) to an LLM
      // risk classifier where prompt injection could downgrade the score.
      return requireApproval(request, services, { risk: 'high', tokens: null }, {
        allowedDecisions: ['approve', 'decline'],
      });
    }
    return { allowed: true, reason: 'Scoped write permitted' };
  }
  if ((request.capability === 'delegation' && ['task_submit', 'task_status', 'task_collect'].includes(request.name)) ||
      (request.capability === 'planning' && ['plan_write', 'plan_validate'].includes(request.name))) {
    return { allowed: true, reason: 'Scoped write permitted' };
  }

  // Tier 0: bounded read-only inspection executes directly with zero LLM call.
  const readOnlyAuto = eligibleForAutoReadOnlyShell(request);
  if (readOnlyAuto) {
    return { allowed: true, reason: 'Read-only shell command', directExec: readOnlyAuto.segments };
  }

  // Tier 1: bounded dev/test/build commands require explicit 1-click session trust
  // on unsandboxed hosts; high risk ALWAYS overrides session trust.
  const devAuto = eligibleForAutoDevShell(request);
  if (devAuto) {
    let hasDevTrust = false;
    if (isHuman) {
      try {
        hasDevTrust = Boolean(await services.isDevCommandApproved?.(request))
          || Boolean(await services.isSessionCommandApproved?.(request));
      } catch { hasDevTrust = false; }
    }

    if (services.classify) {
      let assessment: RiskAssessment | null = null;
      try { assessment = await services.classify(request) ?? null; } catch { /* Escalate or fail closed. */ }
      if (!validAssessment(assessment)) {
        if (services.confirm) {
          return requireApproval(request, services, { risk: 'uncertain', tokens: null }, {
            allowedDecisions: ['approve', 'decline'],
          }, devAuto.segments);
        }
        return { allowed: false, reason: 'Risk assessment unavailable or invalid', ...(assessment ? { assessment } : {}) };
      }
      if (assessment.risk === 'high') {
        return requireApproval(request, services, assessment, {
          allowedDecisions: ['approve', 'decline'],
        }, devAuto.segments);
      }
      if (assessment.risk === 'uncertain') {
        return requireApproval(request, services, assessment, {
          allowedDecisions: ['approve', 'decline'],
        }, devAuto.segments);
      }
      // risk === 'low'
      if (!request.signal?.aborted && hasDevTrust) {
        return { allowed: true, reason: 'Approved dev command in session', assessment, directExec: devAuto.segments };
      }
      if (services.confirm) {
        return requireApproval(request, services, assessment, {
          allowedDecisions: isHuman ? ['approve', 'approve_session_dev_commands', 'decline'] : ['approve', 'decline'],
          devTrustNote: isHuman,
        }, devAuto.segments);
      }
      return { allowed: false, reason: 'Session trust required for test/build commands', assessment };
    }

    // No classifier configured (e.g. Codex Auto without Native small tier)
    if (!request.signal?.aborted && hasDevTrust) {
      return { allowed: true, reason: 'Approved dev command in session', directExec: devAuto.segments };
    }
    if (services.confirm) {
      return requireApproval(request, services, undefined, {
        allowedDecisions: isHuman ? ['approve', 'approve_session_dev_commands', 'decline'] : ['approve', 'decline'],
        devTrustNote: isHuman,
      }, devAuto.segments);
    }
    return { allowed: false, reason: 'Session trust required for test/build commands' };
  }

  // All other operations (arbitrary shell, unknown capabilities)
  let assessment: RiskAssessment | null = null;
  if (services.classify) {
    try { assessment = await services.classify(request) ?? null; } catch { /* Escalate or fail closed. */ }
  }
  if (!validAssessment(assessment)) {
    if (services.confirm) {
      return requireApproval(request, services, { risk: 'uncertain', tokens: null }, {
        allowedDecisions: ['approve', 'decline'],
      });
    }
    return { allowed: false, reason: 'Risk assessment unavailable or invalid', ...(assessment ? { assessment } : {}) };
  }
  return requireApproval(request, services, assessment, { allowedDecisions: ['approve', 'decline'] });
}

/** Only tools with an independently enforced local scope can bypass prompts. */
export function hasGrantedToolScope(name: string, capability?: string): boolean {
  if (capability === 'threads') { return ['thread_send', 'thread_compact'].includes(name); }
  if (capability === 'filesystem') { return APPROVED_WORKSPACE_WRITES.has(name); }
  if (capability === 'planning') { return ['plan_write', 'plan_validate'].includes(name); }
  if (capability === 'organization') { return ['todo_create', 'todo_update'].includes(name); }
  if (capability === 'memory') { return ['memory_correction'].includes(name); }
  if (capability === 'delegation') { return ['task_submit', 'task_status', 'task_collect'].includes(name); }
  return false;
}
