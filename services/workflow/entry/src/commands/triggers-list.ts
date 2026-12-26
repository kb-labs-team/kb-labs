import { randomUUID } from 'node:crypto';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';

export interface TriggersListFlags {
  json?: boolean;
  enabled?: boolean;
}

export interface TriggerSummary {
  id: string;
  source: string;
  event: string;
  workflowRef: string;
  enabled: boolean;
  pausedReason?: string;
  revision?: string;
}

export interface TriggerListResponse {
  triggers: TriggerSummary[];
  errors?: Array<{ file?: string; reason: string }>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function unwrapTriggerList(response: {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  gatewayUrl?: string;
}): TriggerListResponse {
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
  const triggers = Array.isArray(data?.triggers) ? data.triggers as TriggerSummary[] : [];
  const errors = Array.isArray(data?.errors) ? data.errors as Array<{ file?: string; reason: string }> : undefined;
  return errors ? { triggers, errors } : { triggers };
}

export default defineCommand<unknown, CLIInput<TriggersListFlags>, unknown>({
  id: 'workflow:triggers-list',
  description: 'List project workflow event triggers',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TriggersListFlags>): Promise<CommandResult> {
      const outputJson = input.flags?.json ?? false;
      const query = new URLSearchParams();
      if (typeof input.flags?.enabled === 'boolean') {
        query.set('enabled', String(input.flags.enabled));
      }
      const qs = query.toString();
      const path = `/triggers${qs ? `?${qs}` : ''}`;

      try {
        const client = new WorkflowDaemonClient({ projectId: ctx.projectId });
        const response = await client.requestServiceOperation({ method: 'GET', path });
        const result = unwrapTriggerList(response);
        if (outputJson) {
          return result;
        }
        if (result.triggers.length === 0) {
          ctx.ui?.warn?.('No workflow triggers found. Create one in Studio or import .kb/triggers/*.yaml.');
          return undefined;
        }
        ctx.ui?.table?.(
          result.triggers.map((trigger) => ({
            id: trigger.id,
            source: trigger.source,
            event: trigger.event,
            workflow: trigger.workflowRef,
            enabled: trigger.enabled ? 'yes' : 'no',
            status: trigger.pausedReason ?? (trigger.enabled ? 'active' : 'paused'),
            revision: trigger.revision ?? '-',
          })),
          [
            { header: 'ID', key: 'id' },
            { header: 'Source', key: 'source' },
            { header: 'Event', key: 'event' },
            { header: 'Workflow', key: 'workflow' },
            { header: 'Enabled', key: 'enabled' },
            { header: 'Status', key: 'status' },
            { header: 'Revision', key: 'revision' },
          ],
        );
        for (const error of result.errors ?? []) {
          ctx.ui?.warn?.(`${error.file ? `${error.file}: ` : ''}${error.reason}`);
        }
        return undefined;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
