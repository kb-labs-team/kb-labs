import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';
import { workflowCommandError } from './errors.js';

export interface TriggersTestFlags {
  payload?: string;
  json?: boolean;
}

export interface TriggerTestResult {
  matched: boolean;
  mappedInputs?: Record<string, unknown>;
  runsCreated: number;
  reason?: string;
  [key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function resolvePayload(raw: string | undefined): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  if (raw === undefined) {
    return { ok: true, value: {} };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'The --payload value must be a JSON string or path to a JSON file.' };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false, message: 'The --payload value is not valid JSON.' };
    }
  }
  try {
    const fileContent = await readFile(trimmed, 'utf8');
    return { ok: true, value: JSON.parse(fileContent) };
  } catch {
    return { ok: false, message: `Could not read valid JSON from payload file: ${trimmed}` };
  }
}

function unwrapTriggerTestResult(response: {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  gatewayUrl?: string;
}): TriggerTestResult {
  const envelope = asRecord(response.payload);
  if (!response.ok || envelope?.ok === false) {
    const failure = asRecord(envelope?.error);
    if (isErrorEnvelope(failure)) {
      throw new ErrorEnvelopeError({ ...failure, correlationId: failure.correlationId ?? randomUUID() });
    }
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE', {
      details: {
        httpStatus: String(response.statusCode),
        requestStage: 'Gateway request',
        gatewayUrl: response.gatewayUrl ?? '<url>',
      },
      correlationId: randomUUID(),
    }));
  }
  const data = envelope?.ok === true ? asRecord(envelope.data) : envelope;
  if (!data) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE', {
      details: {
        httpStatus: String(response.statusCode),
        requestStage: 'Gateway request',
        gatewayUrl: response.gatewayUrl ?? '<url>',
      },
      correlationId: randomUUID(),
    }));
  }
  return data as TriggerTestResult;
}

export default defineCommand<unknown, CLIInput<TriggersTestFlags>, unknown>({
  id: 'workflow:triggers-test',
  description: 'Run a dry-run test event against a project workflow trigger',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TriggersTestFlags>): Promise<CommandResult> {
      const id = input.argv?.[0];
      const outputJson = input.flags?.json ?? false;
      if (typeof id !== 'string' || id.trim().length === 0) {
        return workflowCommandError(
          'KB_RUNTIME_INPUT_INVALID',
          'Missing required trigger ID for dry-run test.',
          'Run kb workflow triggers test <id> [--payload <path-or-json>] to test a trigger.',
          { details: { field: 'id' } },
        );
      }

      const parsed = await resolvePayload(input.flags?.payload);
      if (!parsed.ok) {
        return workflowCommandError(
          'KB_RUNTIME_INPUT_INVALID',
          parsed.message,
          'Pass a valid JSON object or path to a JSON file via --payload.',
          { details: { field: 'payload' } },
        );
      }

      try {
        const client = new WorkflowDaemonClient({ projectId: ctx.projectId });
        const response = await client.requestServiceOperation({
          method: 'POST',
          path: `/triggers/${encodeURIComponent(id)}/test`,
          payload: { dryRun: true, payload: parsed.value },
        });
        const result = unwrapTriggerTestResult(response);
        if (outputJson) {
          return result;
        }
        ctx.ui?.info?.(
          `Trigger ${id} dry-run: ${result.matched ? 'matched' : 'did not match'} (${result.runsCreated ?? 0} runs created)`,
        );
        if (result.mappedInputs !== undefined) {
          ctx.ui?.info?.(`Mapped inputs: ${JSON.stringify(result.mappedInputs)}`);
        }
        if (result.reason) {
          ctx.ui?.warn?.(result.reason);
        }
        return undefined;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
