import { randomUUID } from 'node:crypto';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';
import { workflowCommandError } from './errors.js';

export interface DeliveriesReplayFlags {
  json?: boolean;
}

export interface DeliveryReplayResult {
  deliveryId: string;
  replayedFromDeliveryId?: string;
  status: string;
  auditEventId?: string;
  [key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function unwrapReplayResult(response: {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  gatewayUrl?: string;
}): DeliveryReplayResult {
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
  const data = envelope?.ok === true ? (asRecord(envelope.data) ?? envelope) : envelope;
  const delivery = data ? (asRecord(data.delivery) ?? data) : undefined;
  if (!delivery || typeof delivery.deliveryId !== 'string' || typeof delivery.status !== 'string') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE', {
      details: {
        httpStatus: String(response.statusCode),
        requestStage: 'Gateway request',
        gatewayUrl: response.gatewayUrl ?? '<url>',
      },
      correlationId: randomUUID(),
    }));
  }
  return delivery as DeliveryReplayResult;
}

export default defineCommand<unknown, CLIInput<DeliveriesReplayFlags>, unknown>({
  id: 'workflow:deliveries-replay',
  description: 'Replay a dead-letter, expired, or rejected delivery (operator only)',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<DeliveriesReplayFlags>): Promise<CommandResult> {
      const deliveryId = input.argv?.[0];
      const outputJson = input.flags?.json ?? false;
      if (typeof deliveryId !== 'string' || deliveryId.trim().length === 0) {
        return workflowCommandError(
          'KB_RUNTIME_INPUT_INVALID',
          'Missing required delivery ID for replay.',
          'Run kb workflow deliveries replay <deliveryId> to replay a delivery.',
          { details: { field: 'deliveryId' } },
        );
      }

      try {
        const client = new WorkflowDaemonClient({ projectId: ctx.projectId });
        const response = await client.requestServiceOperation({
          method: 'POST',
          path: `/deliveries/${encodeURIComponent(deliveryId)}/replay`,
        });
        const result = unwrapReplayResult(response);
        if (outputJson) {
          return result;
        }
        ctx.ui?.success?.(
          `Replayed delivery ${result.replayedFromDeliveryId ?? deliveryId} -> ${result.deliveryId} (${result.status})`,
        );
        return undefined;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
