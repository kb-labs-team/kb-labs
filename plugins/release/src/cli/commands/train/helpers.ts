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

export function formatTrainError(err: unknown): { code: string; message: string } {
  if (err instanceof ReleaseTrainError) {
    return { code: err.code, message: err.message };
  }
  return {
    code: 'KB_RUNTIME_COMMAND_FAILED',
    message: err instanceof Error ? err.message : String(err),
  };
}
