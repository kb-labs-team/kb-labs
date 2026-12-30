import { defineFlags } from '@kb-labs/sdk';

export const qaBriefShowFlags = defineFlags({
  paths: {
    type: 'string',
    description: 'Comma-separated repository paths to inspect governing product cases and unmapped surfaces for',
  },
  case: {
    type: 'string',
    description: 'Specific case ID to inspect (e.g. S-187)',
  },
  module: {
    type: 'string',
    description: 'Module name or slug to filter product cases by',
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type QaBriefShowFlags = typeof qaBriefShowFlags.infer;

export const qaVerifyRunFlags = defineFlags({
  base: {
    type: 'string',
    description: 'Git base revision to verify asymmetric case/test protection against (e.g. HEAD or origin/master)',
  },
  head: {
    type: 'string',
    description: 'Optional Git head revision to materialize instead of the working tree',
  },
  profile: {
    type: 'string',
    description: 'Optional release profile ID filter (requires passing evidence for that profile)',
  },
  run: {
    type: 'string',
    description: 'Optional comma-separated kb.qa-case-run/v3 JSON evidence files',
  },
  candidate: {
    type: 'string',
    description: 'Optional expected candidate digest/ID that all run evidence must match',
  },
  'require-evidence': {
    type: 'boolean',
    description: 'Require complete candidate-bound passing run evidence across all required release profiles',
    default: false,
  },
  'evidence-plan': {
    type: 'string',
    description: 'Optional independent expected evidence plan JSON file (kb.qa-evidence-plan/v1)',
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type QaVerifyRunFlags = typeof qaVerifyRunFlags.infer;

export const qaProposalListFlags = defineFlags({
  status: {
    type: 'string',
    description: 'Filter by proposal status: pending, accepted, deferred, superseded',
  },
  case: {
    type: 'string',
    description: 'Filter proposals by case ID (e.g. S-187)',
  },
  limit: {
    type: 'number',
    description: 'Maximum number of proposals to return',
    default: 50,
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type QaProposalListFlags = typeof qaProposalListFlags.infer;

export const qaProposalCreateFlags = defineFlags({
  case: {
    type: 'string',
    description: 'Target case ID (e.g. S-187)',
  },
  step: {
    type: 'string',
    description: 'Optional step ID within the case (e.g. S-187.4)',
  },
  surface: {
    type: 'string',
    description: 'Target unmapped surface ID when proposing a new case (e.g. cli:kb foo list)',
  },
  title: {
    type: 'string',
    description: 'Optional concise proposal title',
  },
  reason: {
    type: 'string',
    description: 'Human-readable rationale explaining why the case contract or release scope should change',
  },
  trigger: {
    type: 'string',
    description: 'Proposal category: expectation_change, scope_relaxation, new_case, unmapped_surface',
  },
  base: {
    type: 'string',
    description: 'Optional base commit SHA',
  },
  head: {
    type: 'string',
    description: 'Optional head commit SHA',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Preview the proposal payload without persisting it to the review queue',
    default: false,
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type QaProposalCreateFlags = typeof qaProposalCreateFlags.infer;

export const qaE2eFlakyListFlags = defineFlags({
  agent: {
    type: 'boolean',
    description: 'Emit compact machine-readable agent JSON (alias for --json)',
    default: false,
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
  case: {
    type: 'string',
    description: 'Drill down into one case: "<suite>/<spec>#<testId>"',
  },
  window: {
    type: 'number',
    description: 'Number of e2e-flaky history entries (runs) to analyze',
    default: 20,
  },
});
export type QaE2eFlakyListFlags = typeof qaE2eFlakyListFlags.infer;

export const qaE2eFlakyUpdateFlags = defineFlags({
  sync: {
    type: 'boolean',
    description: 'Fetch the latest flaky history from the configured CI data branch',
    default: false,
  },
  ingest: {
    type: 'string',
    description: 'Directory of per-shard flaky-report.json files to merge and record as a new snapshot',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Validate inputs without fetching from Git or writing snapshot files',
    default: false,
  },
  agent: {
    type: 'boolean',
    description: 'Emit compact machine-readable agent JSON (alias for --json)',
    default: false,
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type QaE2eFlakyUpdateFlags = typeof qaE2eFlakyUpdateFlags.infer;

export const qaCiEvidenceCaptureFlags = defineFlags({
  'run-id': {
    type: 'string',
    description: 'GitHub Actions run ID (defaults to GITHUB_RUN_ID)',
  },
  repository: {
    type: 'string',
    description: 'GitHub repository in owner/name form (defaults to GITHUB_REPOSITORY)',
  },
  output: {
    type: 'string',
    description: 'Path for the immutable dossier JSON',
    default: '.kb/qa/ci/dossier.json',
  },
  'exclude-job': {
    type: 'string',
    description: 'Comma-separated job names to exclude from evidence',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Preview capture configuration without writing dossier files',
    default: false,
  },
  json: {
    type: 'boolean',
    description: 'Output the captured dossier as JSON',
    default: false,
  },
});
export type QaCiEvidenceCaptureFlags = typeof qaCiEvidenceCaptureFlags.infer;

export const qaCiEvidenceSyncFlags = defineFlags({
  repository: {
    type: 'string',
    description: 'GitHub repository in owner/name form (defaults to config or GITHUB_REPOSITORY)',
  },
  workflow: {
    type: 'string',
    description: 'GitHub Actions workflow file or name',
    default: 'e2e-platform.yml',
  },
  limit: {
    type: 'number',
    description: 'Recent workflow runs to inspect for evidence artifacts',
    default: 50,
  },
  output: {
    type: 'string',
    description: 'Local evidence cache directory',
    default: '.kb/qa/ci/evidence',
  },
  'slo-snapshot': {
    type: 'string',
    description: 'Optional path to a kb.ci-slo-snapshot/v1 JSON file to ingest into documentDatabase',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Preview sync target without writing files',
    default: false,
  },
  json: {
    type: 'boolean',
    description: 'Output sync details as JSON',
    default: false,
  },
});
export type QaCiEvidenceSyncFlags = typeof qaCiEvidenceSyncFlags.infer;

export const qaCiOverviewFlags = defineFlags({
  input: {
    type: 'string',
    description: 'Dossier JSON file or directory containing dossier.json files',
    default: '.kb/qa/ci',
  },
  json: {
    type: 'boolean',
    description: 'Output the agent-ready reliability overview as JSON',
    default: false,
  },
});
export type QaCiOverviewFlags = typeof qaCiOverviewFlags.infer;

export const qaCasesListFlags = defineFlags({
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export type QaCasesListFlags = typeof qaCasesListFlags.infer;

export const qaCasesInventoryFlags = defineFlags({
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export type QaCasesInventoryFlags = typeof qaCasesInventoryFlags.infer;

export const qaCasesValidateFlags = defineFlags({
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export type QaCasesValidateFlags = typeof qaCasesValidateFlags.infer;

export const qaCasesCoverageFlags = defineFlags({
  run: { type: 'string', description: 'Comma-separated run result JSON files' },
  evidence: { type: 'boolean', description: 'Require versioned candidate, profile, configuration, and log evidence' },
  'evidence-plan': { type: 'string', description: 'Independent expected candidate and profile plan JSON' },
  level: { type: 'string', description: 'Coverage level: all or release', default: 'all' },
  mode: { type: 'string', description: 'Install mode: local or secured', default: 'local' },
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export type QaCasesCoverageFlags = typeof qaCasesCoverageFlags.infer;
