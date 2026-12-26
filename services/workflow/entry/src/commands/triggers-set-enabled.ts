import { randomUUID } from 'node:crypto';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';
import { workflowCommandError } from './errors.js';

export interface TriggerEnabledFlags {
  json?: boolean;
}

export interface TriggerToggleResult {
  id: string;
  enabled: boolean;
  resumeMode?: string;
  suppressedWhilePaused?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function unwrapToggleResult(
  id: string,
  expectedEnabled: boolean,
  response: { ok: boolean; statusCode: number; payload?: unknown; gatewayUrl?: string },
): TriggerToggleResult {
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
  const enabled = typeof data?.enabled === 'boolean' ? data.enabled : expectedEnabled;
  const result: TriggerToggleResult = {
    id: typeof data?.id === 'string' && data.id.length > 0 ? data.id : id,
    enabled,
  };
  if (typeof data?.resumeMode === 'string') {
    result.resumeMode = data.resumeMode;
  }
  if (typeof data?.suppressedWhilePaused === 'number') {
    result.suppressedWhilePaused = data.suppressedWhilePaused;
  }
  return result;
}

export function createTriggerEnabledCommand(enabled: boolean) {
  const action = enabled ? 'enable' : 'disable';
  return defineCommand<unknown, CLIInput<TriggerEnabledFlags>, unknown>({
    id: `workflow:triggers-${action}`,
    description: `${enabled ? 'Enable' : 'Disable'} a project workflow trigger`,
    handler: {
      async execute(ctx: PluginCommandContextV3, input: CLIInput<TriggerEnabledFlags>): Promise<CommandResult<TriggerToggleResult>> {
        const id = input.argv?.[0];
        const outputJson = input.flags?.json ?? false;
        if (typeof id !== 'string' || id.trim().length === 0) {
          return workflowCommandError(
            'KB_RUNTIME_INPUT_INVALID',
            `Missing required trigger ID for ${action}.`,
            `Run kb workflow triggers ${action} <id> to ${action} a trigger.`,
            { details: { field: 'id' } },
          );
        }

        try {
          const client = new WorkflowDaemonClient({ projectId: ctx.projectId });
          const response = await client.requestServiceOperation({
            method: 'POST',
            path: `/triggers/${encodeURIComponent(id)}/${action}`,
          });
          const result = unwrapToggleResult(id, enabled, response);
          if (!outputJson) {
            const suffix = enabled && result.resumeMode ? ` (resume: ${result.resumeMode})` : '';
            ctx.ui?.success?.(`Trigger ${result.id} ${enabled ? 'enabled' : 'disabled'}${suffix}`);
          }
          return result;
        } catch (error) {
          return handleError(error);
        }
      },
    },
  });
}

export const triggersEnableCommand = createTriggerEnabledCommand(true);
export const triggersDisableCommand = createTriggerEnabledCommand(false);
