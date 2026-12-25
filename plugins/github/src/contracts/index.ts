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
})
export type DispatchWorkflowInput = z.infer<typeof DispatchWorkflowInputSchema>

export const DispatchWorkflowOutputSchema = z.object({
  dispatched: z.literal(true),
  workflow: z.string(),
  ref: z.string(),
  runId: z.number().optional(),
  runUrl: z.string().optional(),
})
export type DispatchWorkflowOutput = z.infer<typeof DispatchWorkflowOutputSchema>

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
