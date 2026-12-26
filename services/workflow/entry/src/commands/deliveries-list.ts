import { randomUUID } from 'node:crypto';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';
import { workflowCommandError } from './errors.js';

export interface DeliveriesListFlags {
  trigger?: string;
  status?: string;
  limit?: number;
  json?: boolean;
}

export interface DeliverySummary {
  deliveryId: string;
  subscriptionId: string;
  status: string;
  attempts: number;
  reason?: string;
  runId?: string;
  updatedAt?: number | string;
}

export interface DeliveryListResponse {
  deliveries: DeliverySummary[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function unwrapDeliveryList(response: {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  gatewayUrl?: string;
}): DeliveryListResponse {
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
  const deliveries = Array.isArray(data?.deliveries) ? data.deliveries as DeliverySummary[] : [];
  return { deliveries };
}

export default defineCommand<unknown, CLIInput<DeliveriesListFlags>, unknown>({
  id: 'workflow:deliveries-list',
  description: 'List project trigger deliveries',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<DeliveriesListFlags>): Promise<CommandResult> {
      const outputJson = input.flags?.json ?? false;
      const query = new URLSearchParams();
      if (input.flags?.trigger) {
        query.set('triggerId', input.flags.trigger);
      }
      if (input.flags?.status) {
        query.set('status', input.flags.status);
      }
      if (input.flags?.limit !== undefined) {
        const limit = Number(input.flags.limit);
        if (!Number.isInteger(limit) || limit <= 0) {
          return workflowCommandError(
            'KB_RUNTIME_INPUT_INVALID',
            'Invalid --limit value. Expected a positive integer.',
            'Pass a positive integer with --limit, then retry.',
            { details: { field: 'limit' } },
          );
        }
        query.set('limit', String(limit));
      }
      const qs = query.toString();
      const path = `/deliveries${qs ? `?${qs}` : ''}`;

      try {
        const client = new WorkflowDaemonClient({ projectId: ctx.projectId });
        const response = await client.requestServiceOperation({ method: 'GET', path });
        const result = unwrapDeliveryList(response);
        if (outputJson) {
          return result;
        }
        if (result.deliveries.length === 0) {
          ctx.ui?.info?.('No deliveries found.');
          return undefined;
        }
        ctx.ui?.table?.(
          result.deliveries.map((delivery) => ({
            id: delivery.deliveryId,
            trigger: delivery.subscriptionId,
            status: delivery.status,
            attempts: String(delivery.attempts),
            reason: delivery.reason ?? '-',
            runId: delivery.runId ?? '-',
          })),
          [
            { header: 'Delivery ID', key: 'id' },
            { header: 'Trigger', key: 'trigger' },
            { header: 'Status', key: 'status' },
            { header: 'Attempts', key: 'attempts' },
            { header: 'Reason', key: 'reason' },
            { header: 'Run ID', key: 'runId' },
          ],
        );
        return undefined;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
