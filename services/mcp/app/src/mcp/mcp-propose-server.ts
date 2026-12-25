/**
 * Built-in MCP tool for proposing an outbound MCP server change (ADR-0068 / S-429.2).
 *
 * Mirrors `plugin-propose-enable.ts`:
 *   - Forwards ONLY caller `authorization`, `cookie`, and `x-csrf-token` headers.
 *   - Pins `projectId` to the active MCP session when bound.
 *   - Never mutates the MCP registry directly — creates a pending Host proposal
 *     requiring explicit human operator approval.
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

export const MCP_PROPOSE_SERVER_TOOL_NAME = 'kb_mcp_propose_server' as const;

export interface McpProposeServerToolDescriptor {
  name: typeof MCP_PROPOSE_SERVER_TOOL_NAME;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, object>;
    required: string[];
    additionalProperties: false;
  };
}

export const MCP_PROPOSE_SERVER_TOOL: McpProposeServerToolDescriptor = {
  name: MCP_PROPOSE_SERVER_TOOL_NAME,
  description:
    'Propose adding, updating, or removing an outbound MCP server for the selected project. Host opens a pending operator-only approval request in Studio Activity Center and Platform MCP settings. Does not mutate the registry immediately.',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['add', 'update', 'remove'] },
      serverId: { type: 'string', minLength: 1 },
      config: { type: 'object' },
      reason: { type: 'string', minLength: 1 },
      projectId: { type: 'string', minLength: 1 },
    },
    required: ['operation', 'serverId'],
    additionalProperties: false,
  },
};

export function isMcpProposeServerToolName(name: string): boolean {
  return name === MCP_PROPOSE_SERVER_TOOL_NAME;
}

export function listMcpProposeServerTools(
  isAuthenticated: boolean,
): readonly McpProposeServerToolDescriptor[] {
  return isAuthenticated ? [MCP_PROPOSE_SERVER_TOOL] : [];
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

export interface ExecuteMcpProposeServerToolCallOptions {
  args: Record<string, unknown>;
  authCtx: AuthContext | null;
  allowLocalAnonymous?: boolean;
  projectId: string | undefined;
  gatewayUrl: string | undefined;
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
  logger: ILogger;
  fetchImpl?: typeof fetch;
}

export async function executeMcpProposeServerToolCall(
  options: ExecuteMcpProposeServerToolCallOptions,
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

  const schemaError = validateToolArguments(MCP_PROPOSE_SERVER_TOOL.inputSchema, args);
  if (schemaError) {
    return invalidMcpToolArguments(schemaError);
  }

  const operation = typeof args.operation === 'string' ? args.operation : '';
  const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : '';
  if (!['add', 'update', 'remove'].includes(operation) || !serverId) {
    return mcpToolError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      details: { field: 'operation' },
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
      new Error('Gateway URL is not configured for MCP server proposals.'),
      logger,
    );
  }

  const headers = extractCallerAuthHeaders(callerHeaders);
  headers['content-type'] = 'application/json';

  const body: Record<string, unknown> = {
    scope: 'project',
    projectId,
    operation,
    serverId,
    ...(args.config !== undefined ? { config: args.config } : {}),
    ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
  };

  let response: Response;
  try {
    response = await fetchImpl(new URL('/api/v1/platform/mcp/proposals', gatewayOrigin).toString(), {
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
        return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'plugins:write' } });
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
      return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'plugins:write' } });
    }
    return mcpToolError({ code: 'KB_RUNTIME_INPUT_INVALID' });
  }

  return mcpToolSuccessValue(unwrapGatewayPayload(payload));
}
