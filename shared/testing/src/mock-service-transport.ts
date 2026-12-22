/**
 * @module @kb-labs/shared-testing/mock-service-transport
 *
 * Service transport mock with vi.fn() spies and optional per-method overrides.
 *
 * @example
 * ```typescript
 * const transport = mockServiceTransport({
 *   connectionInfo: (serviceId) =>
 *     serviceId === 'workflow' ? { baseUrl: 'http://127.0.0.1:7778' } : undefined,
 *   call: async () => ({ ok: true, statusCode: 200, payload: { status: 'ok' } }),
 * });
 *
 * expect(transport.connectionInfo('workflow')).toEqual({ baseUrl: 'http://127.0.0.1:7778' });
 * expect(transport.connectionInfo).toHaveBeenCalledWith('workflow');
 * ```
 */

import { vi, type Mock } from 'vitest';
import type {
  IServiceTransport,
  ServiceTransportRequest,
  ServiceTransportResponse,
  ServiceTransportStream,
  ServiceConnectionInfo,
  ProjectServiceConnectionInfo,
  ServiceListenAddress,
  ServiceTransportHealth,
} from '@kb-labs/core-platform';

/** Optional method overrides accepted by {@link mockServiceTransport}. */
export interface MockServiceTransportOptions {
  connectionInfo?: (serviceId: string) => ServiceConnectionInfo | undefined;
  resolveProjectService?: (
    projectId: string,
    serviceId: string,
  ) => Promise<ProjectServiceConnectionInfo | undefined>;
  listenAddress?: (serviceId: string) => ServiceListenAddress | undefined;
  call?: (serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportResponse>;
  stream?: (serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportStream>;
  health?: () => Promise<ServiceTransportHealth>;
}

/**
 * Mock {@link IServiceTransport} instance with vi.fn() spies on every method.
 */
export interface MockServiceTransportInstance extends IServiceTransport {
  connectionInfo: Mock<(serviceId: string) => ServiceConnectionInfo | undefined>;
  resolveProjectService: Mock<
    (projectId: string, serviceId: string) => Promise<ProjectServiceConnectionInfo | undefined>
  >;
  listenAddress: Mock<(serviceId: string) => ServiceListenAddress | undefined>;
  call: Mock<(serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportResponse>>;
  stream: Mock<(serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportStream>>;
  health: Mock<() => Promise<ServiceTransportHealth>>;
  /** Reset spy call history for all methods. */
  reset: () => void;
}

async function* emptyStreamBody(): AsyncIterable<Uint8Array> {
  // empty stream
}

/**
 * Create a mock {@link IServiceTransport} with vi.fn() spies.
 *
 * Defaults:
 * - `connectionInfo`: returns `undefined`
 * - `resolveProjectService`: resolves to `undefined`
 * - `listenAddress`: returns `undefined`
 * - `call`: resolves to `{ ok: true, statusCode: 200 }`
 * - `stream`: resolves to `{ ok: true, statusCode: 200, body: <empty AsyncIterable> }`
 * - `health`: resolves to `{ status: 'ok', services: {} }`
 */
export function mockServiceTransport(
  overrides: MockServiceTransportOptions = {},
): MockServiceTransportInstance {
  const connectionInfo = vi.fn<(serviceId: string) => ServiceConnectionInfo | undefined>(
    overrides.connectionInfo ?? (() => undefined),
  );
  const resolveProjectService = vi.fn<
    (projectId: string, serviceId: string) => Promise<ProjectServiceConnectionInfo | undefined>
  >(overrides.resolveProjectService ?? (async () => undefined));
  const listenAddress = vi.fn<(serviceId: string) => ServiceListenAddress | undefined>(
    overrides.listenAddress ?? (() => undefined),
  );
  const call = vi.fn<
    (serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportResponse>
  >(overrides.call ?? (async () => ({ ok: true, statusCode: 200 })));
  const stream = vi.fn<
    (serviceId: string, req: ServiceTransportRequest) => Promise<ServiceTransportStream>
  >(overrides.stream ?? (async () => ({ ok: true, statusCode: 200, body: emptyStreamBody() })));
  const health = vi.fn<() => Promise<ServiceTransportHealth>>(
    overrides.health ?? (async () => ({ status: 'ok', services: {} })),
  );

  return {
    connectionInfo,
    resolveProjectService,
    listenAddress,
    call,
    stream,
    health,
    reset: () => {
      connectionInfo.mockClear();
      resolveProjectService.mockClear();
      listenAddress.mockClear();
      call.mockClear();
      stream.mockClear();
      health.mockClear();
    },
  };
}
