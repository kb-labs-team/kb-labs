/**
 * Built-in MCP tool for proposing that a plugin be enabled in the selected project.
 *
 * Mirrors the header-forwarding and Gateway-origin safety model of `auth-tokens.ts`:
 *  - Forwards only the caller's own `authorization`, `cookie`, and `x-csrf-token` headers
 *    (never internal identity headers, internal secrets, or caller-supplied URLs).
 *  - Sends only `{ projectId, packageId, reason? }` to `POST /api/v1/plugins/propose-enable`
 *    so Host resolves the real manifest and opens an `operatorOnly` Activity Center approval.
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

export const PLUGIN_PROPOSE_ENABLE_TOOL_NAME = 'kb_plugin_propose_enable' as const;

export interface PluginProposeEnableToolDescriptor {
  name: typeof PLUGIN_PROPOSE_ENABLE_TOOL_NAME;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, object>;
    required: string[];
    additionalProperties: false;
  };
}

export const PLUGIN_PROPOSE_ENABLE_TOOL: PluginProposeEnableToolDescriptor = {
  name: PLUGIN_PROPOSE_ENABLE_TOOL_NAME,
  description:
    'Propose enabling an installed plugin for the selected project. Host inspects the real plugin manifest and opens an operator-only approval request in Studio Activity Center. Does not enable the plugin immediately.',
  inputSchema: {
    type: 'object',
    properties: {
      packageId: { type: 'string', minLength: 1 },
      reason: { type: 'string', minLength: 1 },
      projectId: { type: 'string', minLength: 1 },
    },
    required: ['packageId'],
    additionalProperties: false,
  },
};

export function isPluginProposeEnableToolName(name: string): boolean {
  return name === PLUGIN_PROPOSE_ENABLE_TOOL_NAME;
}

export function listPluginProposeEnableTools(
  isAuthenticated: boolean,
): readonly PluginProposeEnableToolDescriptor[] {
  return isAuthenticated ? [PLUGIN_PROPOSE_ENABLE_TOOL] : [];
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
    typeof payload === 'object' &&
    payload !== null &&
    'ok' in payload &&
    payload.ok === true &&
    'data' in payload
  ) {
    return payload.data;
  }
  return payload;
}

export interface ExecutePluginProposeEnableToolCallOptions {
  args: Record<string, unknown>;
  authCtx: AuthContext | null;
  allowLocalAnonymous?: boolean;
  projectId: string | undefined;
  gatewayUrl: string | undefined;
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
  logger: ILogger;
  fetchImpl?: typeof fetch;
}

export async function executePluginProposeEnableToolCall(
  options: ExecutePluginProposeEnableToolCallOptions,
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

  const schemaError = validateToolArguments(PLUGIN_PROPOSE_ENABLE_TOOL.inputSchema, args);
  if (schemaError) {
    return invalidMcpToolArguments(schemaError);
  }

  const packageId = typeof args.packageId === 'string' ? args.packageId.trim() : '';
  if (!packageId) {
    return mcpToolError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      details: { field: 'packageId' },
      hint: 'Provide the package ID of the installed plugin to propose enabling.',
    });
  }

  const requestedProjectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  const pinnedProjectId = defaultProjectId?.trim() || '';
  if (pinnedProjectId && requestedProjectId && requestedProjectId !== pinnedProjectId) {
    return mcpToolError({
      code: 'KB_AUTH_FORBIDDEN',
      details: { permission: 'projects:read' },
      message: 'This MCP session is pinned to a different project.',
      hint: 'Omit projectId or pass the active project ID for this session.',
    });
  }
  const projectId = pinnedProjectId || requestedProjectId;
  if (!projectId) {
    return mcpToolError({
      code: 'KB_RUNTIME_INPUT_INVALID',
      details: { field: 'projectId' },
      hint: 'Select a project or pass projectId before proposing a plugin enable.',
    });
  }

  const rawReason = args.reason;
  const reason = typeof rawReason === 'string' && rawReason.trim().length > 0
    ? rawReason.trim()
    : undefined;

  const gatewayOrigin = normalizeGatewayOrigin(gatewayUrl);
  if (!gatewayOrigin) {
    return unexpectedMcpResult(
      new Error('Gateway URL is not configured for plugin-enable proposals.'),
      logger,
    );
  }

  const headers = extractCallerAuthHeaders(callerHeaders);
  headers['content-type'] = 'application/json';

  const path = '/api/v1/plugins/propose-enable';
  let response: Response;
  try {
    response = await fetchImpl(new URL(path, gatewayOrigin).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId,
        packageId,
        ...(reason !== undefined ? { reason } : {}),
      }),
    });
  } catch (error) {
    return unexpectedMcpResult(error, logger);
  }

  let payload: unknown = null;
  try {
    const text = await response.text();
    payload = text ? JSON.parse(text) : null;
  } catch (error) {
    if (!response.ok) {
      if (response.status === 401) {
        return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
      }
      if (response.status === 403) {
        return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'plugins:read' } });
      }
    }
    return unexpectedMcpResult(error, logger);
  }

  if (!response.ok) {
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'error' in payload &&
      isErrorEnvelope(payload.error)
    ) {
      return mcpToolErrorEnvelope(payload.error);
    }
    if (response.status === 401) {
      return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
    }
    if (response.status === 403) {
      return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'plugins:read' } });
    }
    if (response.status === 400) {
      return mcpToolError({ code: 'KB_RUNTIME_INPUT_INVALID' });
    }
    return unexpectedMcpResult(
      new Error(`Gateway returned HTTP ${response.status} for POST ${path}.`),
      logger,
    );
  }

  return mcpToolSuccessValue(unwrapGatewayPayload(payload));
}
