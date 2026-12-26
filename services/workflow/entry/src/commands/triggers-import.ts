import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createErrorEnvelope, ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { defineCommand, handleError, type CLIInput, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { WorkflowDaemonClient } from '../http-client.js';
import { workflowCommandError } from './errors.js';

export interface TriggersImportFlags {
  file?: string;
  ref?: string;
  apply?: boolean;
  'expected-revision'?: string;
  json?: boolean;
}

export interface TriggerImportResponse {
  mode?: 'preview' | 'apply';
  revision?: string;
  changes?: Array<{ id: string; action: string; reason?: string }>;
  applied?: number;
  keptPaused?: string[];
  warnings?: string[];
  [key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function unwrapImportResponse(response: {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  gatewayUrl?: string;
}): TriggerImportResponse {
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
  return data as TriggerImportResponse;
}

export default defineCommand<unknown, CLIInput<TriggersImportFlags>, unknown>({
  id: 'workflow:triggers-import',
  description: 'Preview or apply operator-confirmed YAML trigger imports with CAS revision checks',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TriggersImportFlags>): Promise<CommandResult> {
      const outputJson = input.flags?.json ?? false;
      const apply = input.flags?.apply ?? false;
      const filePath = input.flags?.file;
      const ref = input.flags?.ref;
      let expectedRevision = input.flags?.['expected-revision'];

      let content: string | undefined;
      if (filePath) {
        try {
          content = await readFile(filePath, 'utf8');
        } catch {
          return workflowCommandError(
            'KB_RUNTIME_INPUT_INVALID',
            `Could not read trigger YAML file: ${filePath}`,
            'Pass a readable YAML file path with --file, then retry.',
            { details: { field: 'file' } },
          );
        }
      }

      const basePayload: Record<string, unknown> = {};
      if (filePath) {
        basePayload.file = filePath;
      }
      if (content !== undefined) {
        basePayload.content = content;
      }
      if (ref) {
        basePayload.ref = ref;
      }

      try {
        const client = new WorkflowDaemonClient({ projectId: ctx.projectId });

        if (!apply) {
          const previewResponse = await client.requestServiceOperation({
            method: 'POST',
            path: '/triggers/import',
            payload: { ...basePayload, apply: false },
          });
          const preview = unwrapImportResponse(previewResponse);
          if (outputJson) {
            return preview;
          }
          ctx.ui?.info?.(`Trigger import preview (revision: ${preview.revision ?? 'none'})`);
          for (const change of preview.changes ?? []) {
            ctx.ui?.info?.(`- ${change.id}: ${change.action}${change.reason ? ` (${change.reason})` : ''}`);
          }
          for (const warning of preview.warnings ?? []) {
            ctx.ui?.warn?.(warning);
          }
          return undefined;
        }

        if (!expectedRevision) {
          const previewResponse = await client.requestServiceOperation({
            method: 'POST',
            path: '/triggers/import',
            payload: { ...basePayload, apply: false },
          });
          const preview = unwrapImportResponse(previewResponse);
          if (typeof preview.revision !== 'string' || preview.revision.length === 0) {
            return workflowCommandError(
              'KB_RUNTIME_INPUT_INVALID',
              'Cannot apply trigger import without a CAS expected revision from preview.',
              'Re-run preview or pass --expected-revision <rev> explicitly.',
              { details: { field: 'expected-revision' } },
            );
          }
          expectedRevision = preview.revision;
        }

        const applyResponse = await client.requestServiceOperation({
          method: 'POST',
          path: '/triggers/import',
          payload: { ...basePayload, apply: true, expectedRevision },
        });
        const applied = unwrapImportResponse(applyResponse);
        if (outputJson) {
          return applied;
        }
        ctx.ui?.success?.(
          `Applied trigger import (revision: ${applied.revision ?? expectedRevision}, applied: ${applied.applied ?? 0})`,
        );
        if (applied.keptPaused?.length) {
          ctx.ui?.info?.(`Kept paused: ${applied.keptPaused.join(', ')}`);
        }
        for (const warning of applied.warnings ?? []) {
          ctx.ui?.warn?.(warning);
        }
        return undefined;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
