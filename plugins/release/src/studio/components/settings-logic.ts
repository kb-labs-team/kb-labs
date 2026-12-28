/**
 * Pure, browser-safe helpers for the dedicated Release Settings page (`/p/release/settings`).
 *
 * Zero credentials are ever modeled, validated, or persisted here.
 */

import type {
  CfrScope,
  DiscoveredWorkflowItem,
  ReleaseSettings,
} from '../../contracts/schema/settings.schema.js';
import type {
  ReliabilityChannel,
  ReliabilityWorkflowMapping,
  ReleaseOperation,
  ReleaseTrack,
} from '../../contracts/schema/reliability.schema.js';

export interface WorkflowMappingDraftRow {
  id: string;
  workflow: string;
  operation: ReleaseOperation;
  track: ReleaseTrack;
  channel: ReliabilityChannel | '';
}

export interface ReleaseSettingsDraft {
  repository: string;
  platformPackage: string;
  promoteWorkflow: string;
  smokeWorkflow: string;
  candidateWorkflow: string;
  stableTag: string;
  canaryTag: string;
  requireApproval: boolean;
  requireSmokeBeforePromote: boolean;
  minSampleSize: number;
  staleAfterHours: number;
  maxSyncRuns: number;
  maxJobDetailFetches: number;
  cfrScope: CfrScope;
  eligibleRerunJobs: string[];
  workflowMappings: WorkflowMappingDraftRow[];
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function toSettingsDraft(settings: ReleaseSettings): ReleaseSettingsDraft {
  return {
    repository: settings.repository ?? '',
    platformPackage: settings.platformPackage ?? '',
    promoteWorkflow: settings.promoteWorkflow ?? '',
    smokeWorkflow: settings.smokeWorkflow ?? '',
    candidateWorkflow: settings.candidateWorkflow ?? '',
    stableTag: settings.channels.stableTag,
    canaryTag: settings.channels.canaryTag,
    requireApproval: settings.channels.requireApproval,
    requireSmokeBeforePromote: settings.channels.requireSmokeBeforePromote,
    minSampleSize: settings.reliability.minSampleSize,
    staleAfterHours: settings.reliability.staleAfterHours,
    maxSyncRuns: settings.reliability.maxSyncRuns,
    maxJobDetailFetches: settings.reliability.maxJobDetailFetches,
    cfrScope: settings.reliability.cfrScope,
    eligibleRerunJobs: [...settings.reliability.eligibleRerunJobs],
    workflowMappings: settings.reliability.workflowMappings.map((m, idx) => ({
      id: `wf-${idx}-${m.workflow}`,
      workflow: m.workflow,
      operation: m.operation,
      track: m.track,
      channel: m.channel ?? '',
    })),
  };
}

export function normalizeSettingsPayload(draft: ReleaseSettingsDraft): ReleaseSettings {
  const trimmedRepo = draft.repository.trim();
  const trimmedPlatformPkg = draft.platformPackage.trim();
  const trimmedPromoteWf = draft.promoteWorkflow.trim();
  const trimmedSmokeWf = draft.smokeWorkflow.trim();
  const trimmedCandidateWf = draft.candidateWorkflow.trim();

  const workflowMappings: ReliabilityWorkflowMapping[] = draft.workflowMappings
    .map((row) => ({
      workflow: row.workflow.trim(),
      operation: row.operation,
      track: row.track,
      ...(row.channel ? { channel: row.channel } : {}),
    }))
    .filter((row) => row.workflow.length > 0);

  const eligibleRerunJobs = draft.eligibleRerunJobs
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return {
    ...(trimmedRepo ? { repository: trimmedRepo } : {}),
    ...(trimmedPlatformPkg ? { platformPackage: trimmedPlatformPkg } : {}),
    ...(trimmedPromoteWf ? { promoteWorkflow: trimmedPromoteWf } : {}),
    ...(trimmedSmokeWf ? { smokeWorkflow: trimmedSmokeWf } : {}),
    ...(trimmedCandidateWf ? { candidateWorkflow: trimmedCandidateWf } : {}),
    channels: {
      stableTag: draft.stableTag.trim() || 'latest',
      canaryTag: draft.canaryTag.trim() || 'canary',
      requireApproval: draft.requireApproval,
      requireSmokeBeforePromote: draft.requireSmokeBeforePromote,
    },
    reliability: {
      minSampleSize: Math.round(draft.minSampleSize),
      staleAfterHours: Math.round(draft.staleAfterHours),
      maxSyncRuns: Math.round(draft.maxSyncRuns),
      maxJobDetailFetches: Math.round(draft.maxJobDetailFetches),
      cfrScope: draft.cfrScope,
      eligibleRerunJobs,
      workflowMappings,
    },
  };
}

export function areSettingsDraftsEqual(
  a: ReleaseSettingsDraft,
  b: ReleaseSettingsDraft,
): boolean {
  return JSON.stringify(normalizeSettingsPayload(a)) === JSON.stringify(normalizeSettingsPayload(b));
}

export interface SettingsValidationErrors {
  repository?: string;
  stableTag?: string;
  canaryTag?: string;
  minSampleSize?: string;
  staleAfterHours?: string;
  maxSyncRuns?: string;
  maxJobDetailFetches?: string;
}

export function validateSettingsDraft(draft: ReleaseSettingsDraft): SettingsValidationErrors {
  const errors: SettingsValidationErrors = {};
  const repo = draft.repository.trim();
  if (repo && !REPO_SLUG_RE.test(repo)) {
    errors.repository = 'settings.validation.repository';
  }
  if (!draft.stableTag.trim()) {
    errors.stableTag = 'settings.validation.required';
  }
  if (!draft.canaryTag.trim()) {
    errors.canaryTag = 'settings.validation.required';
  }
  if (!Number.isFinite(draft.minSampleSize) || draft.minSampleSize < 1 || draft.minSampleSize > 100) {
    errors.minSampleSize = 'settings.validation.range1to100';
  }
  if (!Number.isFinite(draft.staleAfterHours) || draft.staleAfterHours < 1 || draft.staleAfterHours > 720) {
    errors.staleAfterHours = 'settings.validation.range1to720';
  }
  if (!Number.isFinite(draft.maxSyncRuns) || draft.maxSyncRuns < 5 || draft.maxSyncRuns > 100) {
    errors.maxSyncRuns = 'settings.validation.range5to100';
  }
  if (!Number.isFinite(draft.maxJobDetailFetches) || draft.maxJobDetailFetches < 0 || draft.maxJobDetailFetches > 100) {
    errors.maxJobDetailFetches = 'settings.validation.range0to100';
  }
  return errors;
}

export function isLikelyReleaseWorkflow(wf: DiscoveredWorkflowItem): boolean {
  const hay = `${wf.name} ${wf.path}`.toLowerCase();
  if (/release|publish|promote|deliver|canary|rollback|smoke|train/.test(hay)) {
    return true;
  }
  return wf.suggestedOperation !== 'unknown' && /deploy|native|image|marketplace/.test(hay);
}

export function mergeDiscoveredWorkflows(
  existing: readonly WorkflowMappingDraftRow[],
  discovered: readonly DiscoveredWorkflowItem[],
  options?: { releaseOnly?: boolean },
): WorkflowMappingDraftRow[] {
  const candidates = options?.releaseOnly
    ? discovered.filter(isLikelyReleaseWorkflow)
    : discovered;
  const source = candidates.length > 0 ? candidates : discovered;
  const seen = new Set(existing.map((row) => row.workflow.trim().toLowerCase()).filter(Boolean));
  const next = [...existing];
  for (const wf of source) {
    const fileName = wf.path.split('/').pop() ?? wf.path;
    const keyByPath = fileName.toLowerCase();
    const keyByName = wf.name.trim().toLowerCase();
    if (seen.has(keyByPath) || seen.has(keyByName)) {
      continue;
    }
    seen.add(keyByPath);
    next.push({
      id: `disc-${wf.id}`,
      workflow: fileName,
      operation: wf.suggestedOperation,
      track: wf.suggestedTrack,
      channel: wf.suggestedChannel === 'unknown' ? '' : wf.suggestedChannel,
    });
  }
  return next;
}

export function addRerunJobPattern(list: readonly string[], raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [...list];
  }
  if (list.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
    return [...list];
  }
  return [...list, trimmed];
}
