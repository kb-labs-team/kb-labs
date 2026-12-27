import { z } from 'zod'

// ─── fetch-issue ──────────────────────────────────────────────────────────────

export const FetchIssueInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  issueNumber: z.number(),
  token: z.string().optional(),
})
export type FetchIssueInput = z.infer<typeof FetchIssueInputSchema>

export const FetchIssueOutputSchema = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.string(),
  url: z.string(),
  labels: z.array(z.string()),
  author: z.string(),
})
export type FetchIssueOutput = z.infer<typeof FetchIssueOutputSchema>

// ─── post-comment ─────────────────────────────────────────────────────────────

export const PostCommentInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  issueNumber: z.number(),
  body: z.string(),
  token: z.string().optional(),
})
export type PostCommentInput = z.infer<typeof PostCommentInputSchema>

export const PostCommentOutputSchema = z.object({
  commentId: z.number(),
  url: z.string(),
})
export type PostCommentOutput = z.infer<typeof PostCommentOutputSchema>

// ─── create-branch ────────────────────────────────────────────────────────────

export const CreateBranchInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  branchName: z.string(),
  fromBranch: z.string().default('main'),
  token: z.string().optional(),
})
export type CreateBranchInput = z.infer<typeof CreateBranchInputSchema>

export const CreateBranchOutputSchema = z.object({
  branchName: z.string(),
  sha: z.string(),
  url: z.string(),
})
export type CreateBranchOutput = z.infer<typeof CreateBranchOutputSchema>

// ─── create-pr ────────────────────────────────────────────────────────────────

export const CreatePRInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  title: z.string(),
  body: z.string().optional().default(''),
  head: z.string(),
  base: z.string().default('main'),
  issueNumber: z.number().optional(),
  labels: z.array(z.string()).optional().default([]),
  token: z.string().optional(),
})
export type CreatePRInput = z.infer<typeof CreatePRInputSchema>

export const CreatePROutputSchema = z.object({
  prNumber: z.number(),
  url: z.string(),
  title: z.string(),
})
export type CreatePROutput = z.infer<typeof CreatePROutputSchema>

// ─── enable-auto-merge ────────────────────────────────────────────────────────

export const MergeMethodSchema = z.enum(['SQUASH', 'MERGE', 'REBASE'])
export type MergeMethod = z.infer<typeof MergeMethodSchema>

export const EnableAutoMergeInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  prNumber: z.number().int().positive(),
  mergeMethod: MergeMethodSchema.default('SQUASH'),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
})
export type EnableAutoMergeInput = z.infer<typeof EnableAutoMergeInputSchema>

export const EnableAutoMergeOutputSchema = z.object({
  prNumber: z.number(),
  enabled: z.boolean(),
  mergeMethod: MergeMethodSchema,
  nodeId: z.string(),
})
export type EnableAutoMergeOutput = z.infer<typeof EnableAutoMergeOutputSchema>

// ─── create-tag ───────────────────────────────────────────────────────────────

export const CreateTagInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  tagName: z.string(),
  sha: z.string(),
  message: z.string().optional(),
  annotated: z.boolean().optional(),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
})
export type CreateTagInput = z.infer<typeof CreateTagInputSchema>

export const CreateTagOutputSchema = z.object({
  tagName: z.string(),
  sha: z.string(),
  ref: z.string(),
  annotated: z.boolean(),
  url: z.string(),
})
export type CreateTagOutput = z.infer<typeof CreateTagOutputSchema>

// ─── dispatch-workflow ────────────────────────────────────────────────────────

export const DispatchWorkflowInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  workflow: z.string(),
  ref: z.string(),
  inputs: z.record(z.string(), z.string()).optional(),
  waitForRunId: z.boolean().optional().default(false),
  pollTimeoutMs: z.number().int().positive().optional().default(30_000),
  pollIntervalMs: z.number().int().positive().optional().default(2_000),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
  allowCliFallback: z.boolean().optional(),
})
export type DispatchWorkflowInput = z.infer<typeof DispatchWorkflowInputSchema>

export const DispatchWorkflowOutputSchema = z.object({
  dispatched: z.literal(true),
  workflow: z.string(),
  ref: z.string(),
  runId: z.number().optional(),
  runUrl: z.string().optional(),
  htmlUrl: z.string().optional(),
})
export type DispatchWorkflowOutput = z.infer<typeof DispatchWorkflowOutputSchema>

// ─── get-workflow-run ─────────────────────────────────────────────────────────

export const WorkflowRunJobSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  stepsCount: z.number().int().nonnegative(),
  failedStepName: z.string().optional(),
})
export type WorkflowRunJob = z.infer<typeof WorkflowRunJobSchema>

export const GetWorkflowRunInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  runId: z.number().int().positive(),
  attempt: z.number().int().positive().optional(),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
  allowCliFallback: z.boolean().optional(),
})
export type GetWorkflowRunInput = z.infer<typeof GetWorkflowRunInputSchema>

export const GetWorkflowRunOutputSchema = z.object({
  runId: z.number(),
  name: z.string(),
  workflowId: z.number(),
  path: z.string(),
  branch: z.string(),
  headSha: z.string(),
  runNumber: z.number(),
  attempt: z.number(),
  status: z.string(),
  conclusion: z.string().nullable(),
  htmlUrl: z.string(),
  createdAt: z.string(),
  runStartedAt: z.string().nullable(),
  updatedAt: z.string(),
  queueMs: z.number().nullable(),
  durationMs: z.number().nullable(),
  jobs: z.array(WorkflowRunJobSchema),
  failureSummary: z.string().max(240).optional(),
})
export type GetWorkflowRunOutput = z.infer<typeof GetWorkflowRunOutputSchema>

// ─── list-workflow-runs ───────────────────────────────────────────────────────

export const WorkflowRunSummarySchema = z.object({
  runId: z.number(),
  name: z.string(),
  workflowId: z.number(),
  path: z.string(),
  branch: z.string(),
  headSha: z.string(),
  runNumber: z.number(),
  attempt: z.number(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  htmlUrl: z.string(),
  createdAt: z.string(),
  runStartedAt: z.string().nullable(),
  updatedAt: z.string(),
  queueMs: z.number().nullable(),
  durationMs: z.number().nullable(),
})
export type WorkflowRunSummary = z.infer<typeof WorkflowRunSummarySchema>

export const ListWorkflowRunsInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  workflow: z.string().optional(),
  branch: z.string().optional(),
  status: z.string().optional(),
  event: z.string().optional(),
  created: z.string().optional(),
  perPage: z.number().int().min(1).max(100).optional(),
  page: z.number().int().min(1).optional(),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
  allowCliFallback: z.boolean().optional(),
})
export type ListWorkflowRunsInput = z.infer<typeof ListWorkflowRunsInputSchema>

export const ListWorkflowRunsOutputSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  runs: z.array(WorkflowRunSummarySchema),
})
export type ListWorkflowRunsOutput = z.infer<typeof ListWorkflowRunsOutputSchema>

// ─── rerun-failed-jobs ────────────────────────────────────────────────────────

export const RerunFailedJobsInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  runId: z.number().int().positive(),
  attempt: z.number().int().positive().optional(),
  eligibleJobs: z.array(z.string()).optional(),
  enableDebugLogging: z.boolean().optional(),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
  allowCliFallback: z.boolean().optional(),
})
export type RerunFailedJobsInput = z.infer<typeof RerunFailedJobsInputSchema>

export const RerunFailedJobsOutputSchema = z.object({
  rerun: z.literal(true),
  runId: z.number(),
  attempt: z.number(),
  failedJobs: z.array(z.string()).optional(),
})
export type RerunFailedJobsOutput = z.infer<typeof RerunFailedJobsOutputSchema>

// ─── publish-release ──────────────────────────────────────────────────────────

export const PublishReleaseInputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  tagName: z.string(),
  name: z.string().optional(),
  body: z.string().optional(),
  draft: z.boolean().optional().default(false),
  prerelease: z.boolean().optional().default(false),
  targetCommitish: z.string().optional(),
  generateReleaseNotes: z.boolean().optional().default(false),
  updateIfExists: z.boolean().optional().default(false),
  token: z.string().optional(),
  useReleaseBot: z.boolean().optional(),
})
export type PublishReleaseInput = z.infer<typeof PublishReleaseInputSchema>

export const PublishReleaseOutputSchema = z.object({
  releaseId: z.number(),
  tagName: z.string(),
  url: z.string(),
  htmlUrl: z.string(),
  updated: z.boolean(),
})
export type PublishReleaseOutput = z.infer<typeof PublishReleaseOutputSchema>
