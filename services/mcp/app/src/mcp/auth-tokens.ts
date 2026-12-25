/**
 * Human-session-only MCP tools for managing personal API tokens via Gateway.
 *
 * Security invariants:
 *  - Tools are omitted from `tools/list` for delegated API tokens (`source: 'api-token'`),
 *    machine tokens, and unauthenticated callers.
 *  - Direct `tools/call` requests from API tokens or machine tokens fail closed with
 *    `KB_AUTH_FORBIDDEN` before any outbound Gateway request is made.
 *  - Requests forward only the caller's own `authorization`, `cookie`, and
 *    `x-csrf-token` headers to the configured Gateway origin — never internal
 *    identity headers, internal secrets, or caller-supplied target URLs.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createErrorEnvelope, isErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  invalidMcpToolArguments,
  mcpToolError,
  mcpToolErrorEnvelope,
  mcpToolSuccessValue,
  unexpectedMcpResult,
  validateToolArguments,
} from './request-handler.js';

export const AUTH_TOKEN_TOOL_NAMES = {
  list: 'kb-labs__auth_tokens_list',
  create: 'kb-labs__auth_tokens_create',
  revoke: 'kb-labs__auth_tokens_revoke',
} as const;

export interface AuthTokenToolDescriptor {
  name: typeof AUTH_TOKEN_TOOL_NAMES[keyof typeof AUTH_TOKEN_TOOL_NAMES];
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, object>;
    required?: string[];
    additionalProperties: false;
  };
}

export const AUTH_TOKEN_TOOLS: readonly AuthTokenToolDescriptor[] = [
  {
    name: AUTH_TOKEN_TOOL_NAMES.list,
    description: 'List your personal API tokens (metadata only; secrets are never returned). Human user session only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: AUTH_TOKEN_TOOL_NAMES.create,
    description: 'Create a personal API token for agents or CI. The secret is returned only once. Human user session only.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80 },
        expiresInDays: { type: 'integer', minimum: 1, maximum: 365 },
        allowedProjectIds: { type: 'array', items: { type: 'string', minLength: 1 } },
        allowedPermissions: { type: 'array', items: { type: 'string', minLength: 1 } },
        profile: { type: 'string', minLength: 1 },
        purpose: { type: 'string', enum: ['ci', 'mcp', 'agent', 'cli'] },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: AUTH_TOKEN_TOOL_NAMES.revoke,
    description: 'Revoke one of your personal API tokens by token ID. Human user session only.',
    inputSchema: {
      type: 'object',
      properties: {
        tokenId: { type: 'string', minLength: 1 },
      },
      required: ['tokenId'],
      additionalProperties: false,
    },
  },
];

const AUTH_TOKEN_TOOL_NAME_SET = new Set<string>(AUTH_TOKEN_TOOLS.map((tool) => tool.name));

export function isAuthTokenToolName(name: string): boolean {
  return AUTH_TOKEN_TOOL_NAME_SET.has(name);
}

/** True only for a verified human user session (cookie session or CLI bearer JWT), never API tokens, proxy, local-admin, or machine identities. */
export function isHumanUserSession(authCtx: AuthContext | null): boolean {
  if (!authCtx || authCtx.type !== 'user') {
    return false;
  }
  return authCtx.source === 'browser-session' || authCtx.source === 'cli-session';
}

export function listAuthTokenTools(authCtx: AuthContext | null): readonly AuthTokenToolDescriptor[] {
  return isHumanUserSession(authCtx) ? AUTH_TOKEN_TOOLS : [];
}

/** Copy only the caller's own HTTP authentication headers; drop internal identity material. */
export function extractCallerAuthHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const name of ['authorization', 'cookie', 'x-csrf-token'] as const) {
    const value = headers[name];
    if (typeof value === 'string') {
      forwarded[name] = value;
    }
  }
  return forwarded;
}

function humanSessionRequiredEnvelope() {
  return createErrorEnvelope('KB_AUTH_FORBIDDEN', {
    details: { permission: 'human user session' },
    cause: 'API tokens and machine credentials cannot manage account tokens, sessions, or passwords.',
    hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to manage API tokens.',
  });
}

function normalizeGatewayOrigin(raw: string | undefined): string | null {
  if (!raw) { return null; }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') { return null; }
    return url.origin;
  } catch {
    return null;
  }
}

function unwrapGatewayPayload(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && 'ok' in payload && payload.ok === true && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

export interface ExecuteAuthTokenToolCallOptions {
  name: string;
  args: Record<string, unknown>;
  authCtx: AuthContext | null;
  gatewayUrl: string | undefined;
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
  logger: ILogger;
  fetchImpl?: typeof fetch;
}

export async function executeAuthTokenToolCall(
  options: ExecuteAuthTokenToolCallOptions,
): Promise<CallToolResult> {
  const { name, args, authCtx, gatewayUrl, callerHeaders, logger, fetchImpl = fetch } = options;

  if (!authCtx) {
    return mcpToolError({
      code: 'KB_AUTH_REQUIRED',
      details: { gatewayUrl: gatewayUrl ?? '<url>' },
    });
  }

  if (!isHumanUserSession(authCtx)) {
    return mcpToolErrorEnvelope(humanSessionRequiredEnvelope());
  }

  const tool = AUTH_TOKEN_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) {
    return mcpToolError({ code: 'KB_RUNTIME_MCP_UNKNOWN_TOOL', details: { tool: name } });
  }

  const schemaError = validateToolArguments(tool.inputSchema, args);
  if (schemaError) {
    return invalidMcpToolArguments(schemaError);
  }

  const gatewayOrigin = normalizeGatewayOrigin(gatewayUrl);
  if (!gatewayOrigin) {
    return unexpectedMcpResult(new Error('Gateway URL is not configured for API token management.'), logger);
  }

  let path: string;
  let method: 'GET' | 'POST';
  let body: string | undefined;

  if (name === AUTH_TOKEN_TOOL_NAMES.list) {
    path = '/auth/tokens';
    method = 'GET';
  } else if (name === AUTH_TOKEN_TOOL_NAMES.create) {
    const rawName = args.name;
    const trimmedName = typeof rawName === 'string' ? rawName.trim() : '';
    if (!trimmedName || trimmedName.length > 80) {
      return mcpToolError({
        code: 'KB_RUNTIME_INPUT_INVALID',
        details: { field: 'name' },
        hint: 'Provide a token name between 1 and 80 characters.',
      });
    }
    const expiresInDays = args.expiresInDays;
    if (
      expiresInDays !== undefined
      && (typeof expiresInDays !== 'number' || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)
    ) {
      return mcpToolError({
        code: 'KB_RUNTIME_INPUT_INVALID',
        details: { field: 'expiresInDays' },
        hint: 'Provide an integer expiry from 1 to 365 days, or omit it for no expiry.',
      });
    }
    const allowedProjectIds = args.allowedProjectIds;
    const allowedPermissions = args.allowedPermissions;
    const profile = args.profile;
    const purpose = args.purpose;
    path = '/auth/tokens';
    method = 'POST';
    body = JSON.stringify({
      name: trimmedName,
      ...(expiresInDays === undefined ? {} : { expiresInDays }),
      ...(allowedProjectIds === undefined ? {} : { allowedProjectIds }),
      ...(allowedPermissions === undefined ? {} : { allowedPermissions }),
      ...(profile === undefined ? {} : { profile }),
      ...(purpose === undefined ? {} : { purpose }),
    });
  } else {
    const rawTokenId = args.tokenId;
    const trimmedTokenId = typeof rawTokenId === 'string' ? rawTokenId.trim() : '';
    if (!trimmedTokenId) {
      return mcpToolError({
        code: 'KB_RUNTIME_INPUT_INVALID',
        details: { field: 'tokenId' },
        hint: 'Provide the ID of the API token to revoke.',
      });
    }
    path = `/auth/tokens/${encodeURIComponent(trimmedTokenId)}/revoke`;
    method = 'POST';
  }

  const headers = extractCallerAuthHeaders(callerHeaders);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetchImpl(new URL(path, gatewayOrigin).toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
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
      if (response.status === 403) {
        return mcpToolErrorEnvelope(humanSessionRequiredEnvelope());
      }
      if (response.status === 401) {
        return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
      }
    }
    return unexpectedMcpResult(error, logger);
  }

  if (!response.ok) {
    if (typeof payload === 'object' && payload !== null && 'error' in payload && isErrorEnvelope(payload.error)) {
      return mcpToolErrorEnvelope(payload.error);
    }
    if (response.status === 403) {
      return mcpToolErrorEnvelope(humanSessionRequiredEnvelope());
    }
    if (response.status === 401) {
      return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayOrigin } });
    }
    if (response.status === 400) {
      return mcpToolError({ code: 'KB_RUNTIME_INPUT_INVALID' });
    }
    return unexpectedMcpResult(new Error(`Gateway returned HTTP ${response.status} for ${method} ${path}.`), logger);
  }

  return mcpToolSuccessValue(unwrapGatewayPayload(payload));
}
