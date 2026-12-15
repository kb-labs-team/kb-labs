import { createErrorEnvelope } from '@kb-labs/sdk';

export interface LlmReportInput {
  resource?: 'llm' | 'embeddings';
  days?: number;
  /** Inclusive UTC calendar date in YYYY-MM-DD format. */
  endDate?: string;
  model?: string;
  /** Agent run identity carried in LLM usage events. */
  runId?: string;
}

function invalid(field: string): never {
  const envelope = createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
    message: `Invalid analytics report field: ${field}.`,
    hint: 'Use resource llm or embeddings, days from 1 to 31, a valid UTC date in YYYY-MM-DD format, and a nonempty model name.',
    details: { field },
  });
  throw Object.assign(new Error(envelope.message), envelope);
}

/** Normalize both command flags and HTTP query parameters. */
export function parseLlmReportInput(value: unknown): LlmReportInput {
  if (value === undefined) {return {};}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {return invalid('input');}
  const input = value as Record<string, unknown>;
  const result: LlmReportInput = {};
  if (input.resource !== undefined) {
    if (input.resource !== 'llm' && input.resource !== 'embeddings') {return invalid('resource');}
    result.resource = input.resource;
  }
  if (input.days !== undefined) {
    const days = typeof input.days === 'string' && /^\d+$/.test(input.days) ? Number(input.days) : input.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 31) {return invalid('days');}
    result.days = days;
  }
  if (input.endDate !== undefined) {
    const date = input.endDate;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {return invalid('endDate');}
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {return invalid('endDate');}
    result.endDate = date;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string' || !input.model.trim()) {return invalid('model');}
    result.model = input.model.trim();
  }
  if (input.runId !== undefined) {
    if (typeof input.runId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(input.runId.trim())) { return invalid('runId'); }
    if (result.resource === 'embeddings' || result.model) { return invalid('runId with resource or model'); }
    result.runId = input.runId.trim();
  }
  return result;
}
