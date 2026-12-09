/**
 * @module @kb-labs/host-app/transport
 *
 * In-process service topology for modules the host runs itself.
 *
 * The host publishes each internal module's bound loopback address into its
 * generated `serviceTransport`, so nobody has to write
 * `adapterOptions.serviceTransport.services` by hand.
 * A transport already configured (explicit routes in kb.config) stays
 * authoritative for the service ids it knows.
 */

import { HttpServiceTransport } from "@kb-labs/adapters-service-transport-http";
import { isIP } from "node:net";
import type {
  IServiceTransport,
  ServiceConnectionInfo,
  ServiceListenAddress,
  ServiceTransportRequest,
  ServiceTransportResponse,
  ServiceTransportStream,
} from "@kb-labs/core-platform";
import { LOOPBACK_HOST } from "@kb-labs/shared-daemon";

export const INTERNAL_BIND_HOST = LOOPBACK_HOST;

export function formatServiceAddressUrl(host: string, port: number): string {
  const authorityHost = isIP(host) === 6 ? `[${host}]` : host;
  return `http://${authorityHost}:${port}`;
}

/** Builds the initially empty transport for host-owned services. */
export function createGeneratedTransport(
  ports: Readonly<Record<string, number>>,
): HttpServiceTransport {
  const services: Record<string, { url: string }> = {};
  for (const [serviceId, port] of Object.entries(ports)) {
    services[serviceId] = { url: formatServiceAddressUrl(INTERNAL_BIND_HOST, port) };
  }
  // offset 0: these ports are already free ephemeral ports; the local network
  // shift applies to configured (well-known) ports only.
  return new HttpServiceTransport({ services, offset: 0 });
}

function hasDestroy(value: object): value is { destroy(): Promise<void> } {
  return "destroy" in value && typeof value.destroy === "function";
}

/**
 * Routes a service id to the explicitly configured transport when that knows
 * the id, otherwise to the generated one. Platform shutdown calls `close()`,
 * which releases both connection pools.
 */
export class HostServiceTransport implements IServiceTransport {
  constructor(
    private readonly generated: HttpServiceTransport,
    private readonly configured?: IServiceTransport,
  ) {}

  private pick(serviceId: string): IServiceTransport {
    if (this.configured?.connectionInfo(serviceId)) {
      return this.configured;
    }
    return this.generated;
  }

  connectionInfo(serviceId: string): ServiceConnectionInfo | undefined {
    return this.pick(serviceId).connectionInfo(serviceId);
  }

  resolveProjectService(projectId: string, serviceId: string) {
    return this.configured?.resolveProjectService(projectId, serviceId)
      ?? Promise.resolve(undefined);
  }

  listenAddress(serviceId: string): ServiceListenAddress | undefined {
    const transport = this.pick(serviceId);
    const address = transport.listenAddress?.(serviceId);
    if (
      !address ||
      !("port" in address) ||
      !["marketplace", "state-daemon"].includes(serviceId)
    ) {
      return address;
    }
    if (address.host !== undefined) {
      return address;
    }
    const connection = transport.connectionInfo(serviceId);
    if (!connection || connection.socketPath) {
      return address;
    }
    try {
      const routeHost = new URL(connection.baseUrl).hostname.replace(/^\[|\]$/g, "");
      return { ...address, host: routeHost };
    } catch {
      return address;
    }
  }

  call(
    serviceId: string,
    req: ServiceTransportRequest,
  ): Promise<ServiceTransportResponse> {
    return this.pick(serviceId).call(serviceId, req);
  }

  stream(
    serviceId: string,
    req: ServiceTransportRequest,
  ): Promise<ServiceTransportStream> {
    return this.pick(serviceId).stream(serviceId, req);
  }

  async close(): Promise<void> {
    await this.generated.destroy();
    if (this.configured && hasDestroy(this.configured)) {
      await this.configured.destroy();
    }
  }
}
