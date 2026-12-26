/**
 * Shared helpers for `kb release train *` CLI commands.
 */

import { readFileSync, existsSync } from 'node:fs';
import {
  ReleaseTrainApprovalSchema,
  type BreakingChangeOverride,
  type ReleaseTrainApproval,
} from '../../../contracts/schema/train.schema.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  parseBreakingFlag,
} from '../../../core/train/index.js';

export function normalizeRepeatableFlag(value: string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  const raw = Array.isArray(value) ? value : [value];
  return raw.map((item) => item.trim()).filter(Boolean);
}

export function collectBreakingOverrides(
  breakingFlag: string | string[] | undefined,
  nonBreakingFlag: string | string[] | undefined,
): BreakingChangeOverride[] {
  const overrides: BreakingChangeOverride[] = [];
  for (const item of normalizeRepeatableFlag(breakingFlag)) {
    overrides.push(parseBreakingFlag(item));
  }
  for (const target of normalizeRepeatableFlag(nonBreakingFlag)) {
    overrides.push({
      target,
      breaking: false,
      reason: 'Explicitly marked non-breaking via --non-breaking',
    });
  }
  return overrides;
}

export function loadApprovalInput(raw: string | undefined): ReleaseTrainApproval | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith('{')
    ? trimmed
    : existsSync(trimmed)
      ? readFileSync(trimmed, 'utf-8')
      : (() => {
          throw new ReleaseTrainError(
            'TRAIN_APPROVAL_INVALID',
            `Approval file not found: ${trimmed}`,
          );
        })();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_INVALID',
      'Approval input must be valid JSON or a path to a JSON file.',
    );
  }
  assertNoCredentialFields(parsedJson);
  const parsed = ReleaseTrainApprovalSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_INVALID',
      `Invalid approval payload: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

const TRAIN_ERROR_HINTS: Record<string, string> = {
  TRAIN_NOT_FOUND: 'Run `kb release train plan --help` to create a plan or verify the `--plan <trainId>` value, then retry.',
  TRAIN_PLAN_TAMPERED: 'The train manifest no longer matches its sealed planSha256. Recreate the plan with `kb release train plan`, then retry.',
  TRAIN_APPROVAL_REQUIRED: 'Provide a matching approval JSON binding via `--approval <path-or-json>`, then retry.',
  TRAIN_APPROVAL_INVALID: 'Verify the approval JSON schema, planSha256, commit, channel, and versions, then retry.',
  TRAIN_ID_REQUIRED: 'Pass `--plan <trainId>` or a positional train ID, then retry.',
};

export function formatTrainError(err: unknown): { code: string; message: string; hint: string } {
  if (err instanceof ReleaseTrainError) {
    return {
      code: err.code,
      message: err.message,
      hint: TRAIN_ERROR_HINTS[err.code] ?? 'Inspect the error details and run the command with `--help` to verify arguments, then retry.',
    };
  }
  return {
    code: 'KB_RUNTIME_COMMAND_FAILED',
    message: err instanceof Error ? err.message : String(err),
    hint: 'Inspect the error details and run the command with `--help` to verify arguments, then retry.',
  };
}
