import type { AdapterManifest } from '@kb-labs/sdk/adapters';

export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'service-transport-http',
  name: 'HTTP Service Transport',
  version: '2.123.0',
  description: 'HTTP/unix-socket transport for gateway → service communication',
  type: 'core',
  implements: 'IServiceTransport',
  networkRequired: true,
  configSchema: {
    services: { type: 'object', required: true },
    projectServices: { type: 'object' },
    offset: { type: 'number' },
    timeoutMs: { type: 'number', default: 30000, description: 'Default request timeout in milliseconds' },
    bodyTimeoutMs: { type: 'number', description: 'Body idle timeout in milliseconds for RPC calls' },
    maxResponseBytes: { type: 'number', default: 33554432, description: 'Maximum buffered response size in bytes' },
  },
};
