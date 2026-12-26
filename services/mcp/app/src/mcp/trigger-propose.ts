/**
 * Built-in MCP tool for proposing an async event trigger change (ADR-0069 / S-439.3).
 *
 * Mirrors `mcp-propose-server.ts`:
 *   - Forwards ONLY caller `authorization`, `cookie`, and `x-csrf-token` headers.
 *   - Pins `projectId` to the active MCP session when bound.
 *   - Never mutates triggers or grants directly — creates a pending operator-only
 *     proposal requiring explicit human browser-session approval.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { extractCallerAuthHeaders } from './auth-tokens.js';
import {
  invalidMcpToolArguments,
  mcpToolError,
  mcpToolErrorEnvelope,
  mcpToolSuccessValue,
  unexpectedMcpResult,
  validateToolArguments,
} from './request-handler.js';

export const TRIGGER_PROPOSE_TOOL_NAME = 'kb_trigger_propose' as const;

const VALID_OPERATIONS = ['create', 'update', 'enable', 'disable', 'delete'] as const;

export interface TriggerProposeToolDescriptor {
  name: typeof TRIGGER_PROPOSE_TOOL_NAME;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, object>;
    required: string[];
    additionalProperties: false;
  };
}

export const TRIGGER_PROPOSE_TOOL: TriggerProposeToolDescriptor = {
  name: TRIGGER_PROPOSE_TOOL_NAME,
  description:
    'Propose creating, updating, enabling, disabling, or deleting an asynchronous workflow event trigger for the selected project. Opens a pending operator-only approval request in Studio Activity Center and never mutates triggers or grants directly.',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: [...VALID_OPERATIONS] },
      name: { type: 'string', minLength: 1 },
      triggerId: { type: 'string', minLength: 1 },
      source: { type: 'string', minLength: 1 },
      event: { type: 'string', minLength: 1 },
      connectionId: { type: 'string', minLength: 1 },
      workflowRef: { type: 'string', minLength: 1 },
      filter: { type: 'object' },
      inputMapping: { type: 'object' },
      derivedPermissions: { type: 'array', items: { type: 'string', minLength: 1 } },
      reason: { type: 'string', minLength: 1 },
      projectId: { type: 'string', minLength: 1 },
    },
    required: ['operation', 'reason'],
    additionalProperties: false,
  },
};

export function isTriggerProposeToolName(name: string): boolean {
  return name === TRIGGER_PROPOSE_TOOL_NAME;
}

export function listTriggerProposeTools(
  isAuthenticated: boolean,
): readonly TriggerProposeToolDescriptor[] {
  return isAuthenticated ? [TRIGGER_PROPOSE_TOOL] : [];
}

function normalizeGatewayOrigin(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function unwrapGatewayPayload(payload: unknown): unknown {
  if (
    typeof payload === 'object'
    && payload !== null
    && 'ok' in payload
    && payload.ok === true
    && 'data' in payload
  ) {
    return payload.data;
  }
  return payload;
}

export interface ExecuteTriggerProposeToolCallOptions {
  args: Record<string, unknown>;
  authCtx: AuthContext | null;
  allowLocalAnonymous?: boolean;
  projectId: string | undefined;
  gatewayUrl: string | undefined;
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
  logger: ILogger;
  fetchImpl?: typeof fetch;
}

export async function executeTriggerProposeToolCall(
  options: ExecuteTriggerProposeToolCallOptions,
): Promise<CallToolResult> {
  const {
    args,
    authCtx,
    allowLocalAnonymous = false,
    projectId: defaultProjectId,
    gatewayUrl,
    callerHeaders,
    logger,
    fetchImpl = fetch,
  } = options;

  if (!authCtx && !allowLocalAnonymous) {
    return mcpToolError({
      code: 'KB_AUTH_REQUIRED',
      details: { gatewayUrl: gatewayUrl ?? '<url>' },
    });
  }

  const schemaError = validateToolArguments(TRIGGER_PROPOSE_TOOL.inputSchema, args);
  if (schemaError) {
    return invalidMcpToolArguments(schemaError);
  }

  const operation = typeof args.operation === 'string' ? args.operation : '';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!(VALID_OPERATIONS as readonly string[]).includes(operation) || !reason) {
    return mcpToolError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      details: { field: !reason ? 'reason' : 'operation' },
    });
  }

  const requestedProjectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  const pinnedProjectId = defaultProjectId?.trim() || '';
  if (pinnedProjectId && requestedProjectId && requestedProjectId !== pinnedProjectId) {
    return mcpToolError({
      code: 'KB_AUTH_FORBIDDEN',
      details: { permission: 'projects:read' },
      message: 'This MCP session is pinned to a different project.',
    });
  }
  const projectId = pinnedProjectId || requestedProjectId;
  if (!projectId) {
    return mcpToolError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      details: { field: 'projectId' },
    });
  }

  const gatewayOrigin = normalizeGatewayOrigin(gatewayUrl);
  if (!gatewayOrigin) {
    return unexpectedMcpResult(
      new Error('Gateway URL is not configured for trigger proposals.'),
      logger,
    );
  }

  const headers = extractCallerAuthHeaders(callerHeaders);
  headers['content-type'] = 'application/json';

  const body: Record<string, unknown> = {
    operation,
    reason,
    ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
    ...(typeof args.triggerId === 'string' && args.triggerId.trim()
      ? { triggerId: args.triggerId.trim() }
      : {}),
    ...(typeof args.source === 'string' && args.source.trim()
      ? { source: args.source.trim() }
      : {}),
    ...(typeof args.event === 'string' && args.event.trim() ? { event: args.event.trim() } : {}),
    ...(typeof args.connectionId === 'string' && args.connectionId.trim()
      ? { connectionId: args.connectionId.trim() }
      : {}),
    ...(typeof args.workflowRef === 'string' && args.workflowRef.trim()
      ? { workflowRef: args.workflowRef.trim() }
      : {}),
    ...(args.filter !== undefined ? { filter: args.filter } : {}),
    ...(args.inputMapping !== undefined ? { inputMapping: args.inputMapping } : {}),
    ...(Array.isArray(args.derivedPermissions)
      ? { derivedPermissions: args.derivedPermissions }
      : {}),
  };

  let response: Response;
  try {
    const endpoint = `/api/v1/projects/${encodeURIComponent(projectId)}/trigger-proposals`;
    response = await fetchImpl(new URL(endpoint, gatewayOrigin).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (error) {
    return unexpectedMcpResult(error, logger);
  }

  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch (error) {
    if (!response.ok) {
      if (response.status === 401) {
        return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
      }
      if (response.status === 403) {
        return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'workflows:write' } });
      }
    }
    return unexpectedMcpResult(error, logger);
  }

  if (!response.ok) {
    if (typeof payload === 'object' && payload !== null && 'error' in payload && isErrorEnvelope(payload.error)) {
      return mcpToolErrorEnvelope(payload.error);
    }
    if (response.status === 401) {
      return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
    }
    if (response.status === 403) {
      return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'workflows:write' } });
    }
    return mcpToolError({ code: 'KB_RUNTIME_INPUT_INVALID' });
  }

  return mcpToolSuccessValue(unwrapGatewayPayload(payload));
}
