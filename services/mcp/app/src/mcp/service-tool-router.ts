import type { ILogger, IServiceTransport } from '@kb-labs/core-platform';
import { isErrorEnvelope } from '@kb-labs/core-platform';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import type { RegisteredServiceCommandOperation } from '@kb-labs/plugin-contracts';
import { unexpectedMcpResult, mcpToolErrorEnvelope, mcpToolSuccess, mcpToolSuccessValue } from './request-handler.js';
import type { McpServiceTool } from './tool-builder.js';
import { projectWorkflowPage, workflowRunPage } from './workflow-run-projection.js';

/** Invoke an enabled service command through the platform's topology-aware transport. */
export async function callServiceTool(
  tool: McpServiceTool,
  args: Record<string, unknown>,
  transport: IServiceTransport,
  logger: ILogger,
  authCtx?: AuthContext | null,
) {
  try {
    const pathParameters = new Set([...tool.route.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!));
    const route = tool.route.path.replace(/\{([^}]+)\}/g, (_match, key: string) => encodeURIComponent(String(args[key])));
    const basePath = `${tool.route.mount === 'project-api' ? '/api/v1' : ''}${route}`;
    const inputNames = new Set(Object.keys(tool.inputSchema.properties));
    const page = workflowRunPage(tool);
    if (page) {inputNames.delete('full');}
    const query = new URLSearchParams();
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (pathParameters.has(key) || !inputNames.has(key) || value === undefined) {continue;}
      if (tool.route.body === true) {
        payload[key] = value;
      } else if (Array.isArray(value)) {
        for (const item of value) {query.append(key, String(item));}
      } else {
        query.append(key, String(value));
      }
    }
    const path = query.size > 0 ? `${basePath}?${query}` : basePath;
    const hasBody = tool.route.body === true;
    const identityHeaders = forwardedIdentityHeaders(authCtx ?? undefined, process.env.GATEWAY_INTERNAL_SECRET);
    const response = await transport.call(tool.serviceId, {
      path,
      metadata: {
        ...identityHeaders,
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
        'http-method': tool.route.method,
      },
      ...(hasBody ? { payload } : {}),
    });
    if (!response.ok) {
      return unexpectedMcpResult(new Error(`Service ${tool.serviceId} returned HTTP ${response.statusCode}.`), logger);
    }
    const output = page && args.full !== true ? projectWorkflowPage(page, response.payload) : response.payload;
    return mcpToolSuccess(JSON.stringify(output ?? null));
  } catch (error) {
    return unexpectedMcpResult(error, logger);
  }
}

/** Execute a trusted host-neutral operation with a service-scoped request capability. */
export async function callRegisteredServiceOperation(
  input: Record<string, unknown>,
  operation: RegisteredServiceCommandOperation,
  servicePathPrefix: string,
  gatewayUrl: string | undefined,
  transport: IServiceTransport,
  logger: ILogger,
  authCtx?: AuthContext | null,
) {
  try {
    const identityHeaders = forwardedIdentityHeaders(authCtx ?? undefined, process.env.GATEWAY_INTERNAL_SECRET);
    const result = await operation.execute(input, async (request) => transport.call(operation.serviceId, {
      path: `${servicePathPrefix}${request.path}`,
      metadata: {
        ...identityHeaders,
        'http-method': request.method,
        ...(request.payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(request.payload === undefined ? {} : { payload: request.payload }),
    }).then((response) => ({ ...response, gatewayUrl })));
    return mcpToolSuccessValue(result);
  } catch (error) {
    const envelope = typeof error === 'object' && error !== null && 'envelope' in error
      ? error.envelope
      : undefined;
    if (isErrorEnvelope(envelope)) {
      return mcpToolErrorEnvelope(envelope);
    }
    return unexpectedMcpResult(error, logger);
  }
}
