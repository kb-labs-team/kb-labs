import { PluginError } from '@kb-labs/sdk';

export function agentSessionNotFound(sessionId: string): PluginError {
  return new PluginError(
    `Agent session ${sessionId} was not found.`,
    'KB_RUNTIME_RESOURCE_NOT_FOUND',
    { plugin: '@kb-labs/agents', sessionId },
  );
}

export function agentRunNotFound(agentId: string): PluginError {
  return new PluginError(
    `Agent run ${agentId} was not found.`,
    'KB_RUNTIME_RESOURCE_NOT_FOUND',
    { plugin: '@kb-labs/agents', sessionId: agentId },
  );
}

export function invalidRunNodeId(value: unknown): PluginError {
  return new PluginError(
    'Invalid run node ID.',
    'KB_RUNTIME_INPUT_INVALID',
    { field: 'agentId', reason: typeof value === 'string' ? value.slice(0, 64) : typeof value },
  );
}
