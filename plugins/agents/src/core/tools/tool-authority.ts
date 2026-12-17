export type ToolPolicyMode = 'ask' | 'auto' | 'full';
export interface ToolAuthorityRequest {
  name: string;
  readOnly: boolean;
  capability?: string;
  input: Record<string, unknown>;
  hardDenied?: boolean;
  withinGrantedScope?: boolean;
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
  classify?: (request: ToolAuthorityRequest) => Promise<RiskAssessment | null>;
  confirm?: (request: ToolAuthorityRequest, assessment: RiskAssessment) => Promise<boolean>;
}
export interface ToolAuthorityResult {
  allowed: boolean;
  reason: string;
  assessment?: RiskAssessment;
}

const approvedWrites = new Set(['fs_write', 'fs_patch', 'fs_replace', 'mass_replace']);

/** Deterministic authority is evaluated before any model or user decision. */
export async function authorizeTool(
  request: ToolAuthorityRequest, mode: ToolPolicyMode, services: ToolAuthorityServices = {},
): Promise<ToolAuthorityResult> {
  if (request.signal?.aborted || request.hardDenied || !['ask', 'auto', 'full'].includes(mode)) {
    return { allowed: false, reason: 'Blocked by hard policy' };
  }
  if (request.readOnly || (request.name === 'report' && request.capability === 'interaction')) {
    return { allowed: true, reason: 'Read or reporting permitted' };
  }
  if (request.capability === 'mcp_settings' && ['mcp_add', 'mcp_update', 'mcp_remove'].includes(request.name)) {
    return { allowed: true, reason: 'Proposal only. Human approval is required to apply it.' };
  }
  if (request.capability === 'planning' && request.withinGrantedScope &&
      ['plan_write', 'plan_validate'].includes(request.name)) {
    return { allowed: true, reason: 'Session-scoped planning permitted' };
  }
  if (mode === 'ask') { return { allowed: false, reason: 'Change tool policy mode to permit writes' }; }
  if (mode === 'full' && request.withinGrantedScope) {
    return { allowed: true, reason: 'Operation permitted within granted scope' };
  }
  if ((request.capability === 'filesystem' && approvedWrites.has(request.name)) ||
      (request.capability === 'delegation' && ['task_submit', 'task_status', 'task_collect'].includes(request.name)) ||
      (request.capability === 'planning' && ['plan_write', 'plan_validate'].includes(request.name))) {
    return { allowed: true, reason: 'Scoped write permitted' };
  }
  // An opaque operation cannot acquire authority from a model assessment.
  let assessment: RiskAssessment | null = null;
  try { assessment = await services.classify?.(request) ?? null; } catch { /* Fail closed. */ }
  if (!assessment || !['low', 'high', 'uncertain'].includes(assessment.risk) ||
      !(assessment.tokens === null || (Number.isFinite(assessment.tokens) && assessment.tokens >= 0))) {
    return { allowed: false, reason: 'Risk assessment unavailable or invalid', ...(assessment ? { assessment } : {}) };
  }
  let approved = false;
  try { approved = await services.confirm?.(request, assessment) === true; } catch { /* Fail closed. */ }
  if (request.signal?.aborted) { return { allowed: false, reason: 'Execution stopped', assessment }; }
  return { allowed: approved, reason: approved ? 'Confirmed' : 'Confirmation declined or unavailable', assessment };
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
