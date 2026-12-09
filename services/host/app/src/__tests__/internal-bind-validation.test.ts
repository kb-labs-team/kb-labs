import { describe, expect, it, vi } from "vitest";
import { resolveServiceListenAddress, type IServiceTransport } from "@kb-labs/core-platform";
import {
  assertInternalBindConfiguration,
  setupInternalModule,
} from "../host.js";
import {
  createGeneratedTransport,
  formatServiceAddressUrl,
  HostServiceTransport,
} from "../transport.js";

function configured(
  listenAddress: IServiceTransport["listenAddress"],
  routeOverride?: string,
): IServiceTransport {
  return {
    connectionInfo: (serviceId) => {
      if (serviceId !== "marketplace") {
        return undefined;
      }
      const address = listenAddress?.(serviceId);
      if (address && "socketPath" in address) {
        return { baseUrl: "http://127.0.0.1", socketPath: address.socketPath };
      }
      if (address && "port" in address) {
        return {
          baseUrl:
            routeOverride ??
            formatServiceAddressUrl(address.host ?? "127.0.0.1", address.port),
        };
      }
      return undefined;
    },
    listenAddress,
    resolveProjectService: async () => undefined,
    call: async () => ({ ok: true, statusCode: 200 }),
    stream: async () => {
      throw new Error("not used");
    },
  };
}

describe("internal module bind validation", () => {
  it.each([
    [
      "external TCP route",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { host: "192.0.2.1", port: 41500 }
          : undefined,
    ],
    [
      "Unix socket route",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { socketPath: "/tmp/marketplace.sock" }
          : undefined,
    ],
    [
      "loopback port-zero route",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { host: "localhost", port: 0 }
          : undefined,
    ],
    [
      "localhost alias route",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { host: "localhost", port: 41500 }
          : undefined,
    ],
    [
      "DNS-prefixed loopback lookalike",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { host: "127.internal.example", port: 41500 }
          : undefined,
    ],
    [
      "external-host port-zero route",
      (serviceId: string) =>
        serviceId === "marketplace"
          ? { host: "example.com", port: 0 }
          : undefined,
    ],
  ])("rejects configured %s before internal setup", (_label, listenAddress) => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(listenAddress),
    );
    const address = transport.listenAddress?.("marketplace");
    const bindHost = address && "port" in address ? address.host ?? "127.0.0.1" : "127.0.0.1";
    const bindPort = address && "port" in address ? address.port : 0;
    expect(() =>
      assertInternalBindConfiguration(bindHost, bindPort, "marketplace", transport),
    ).toThrow(/incompatible service transport/);
  });

  it("accepts a fixed loopback TCP route whose bind address matches", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(() => ({ host: "127.0.0.1", port: 5070 })),
    );
    expect(() =>
      assertInternalBindConfiguration("127.0.0.1", 5070, "marketplace", transport),
    ).not.toThrow();
  });

  it("accepts and publishes the configured IPv6 loopback consistently", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(() => ({ host: "::1", port: 5070 })),
    );
    expect(() =>
      assertInternalBindConfiguration("::1", 5070, "marketplace", transport),
    ).not.toThrow();
    expect(formatServiceAddressUrl("::1", 5070)).toBe("http://[::1]:5070");
  });

  it("accepts an alternate numeric IPv4 loopback when route and bind match", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(() => ({ host: "127.0.0.2", port: 5070 })),
    );
    expect(() =>
      assertInternalBindConfiguration("127.0.0.2", 5070, "marketplace", transport),
    ).not.toThrow();
  });

  it("rejects a different loopback destination than the actual bind host", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(
        () => ({ host: "127.0.0.1", port: 5070 }),
        "http://127.0.0.2:5070",
      ),
    );
    const effectiveAddress = resolveServiceListenAddress(
      transport,
      { serviceId: "marketplace", defaultPort: 0, defaultHost: "127.0.0.1" },
      0,
    );
    expect(effectiveAddress).toEqual({ host: "127.0.0.1", port: 5070 });
    expect(() =>
      assertInternalBindConfiguration(
        effectiveAddress.host,
        effectiveAddress.port,
        "marketplace",
        transport,
      ),
    ).toThrow(/incompatible service transport/);
  });

  it("runs teardown if validation fails after setup", async () => {
    const teardown = vi.fn(async () => {});
    await expect(
      setupInternalModule(
        async () => teardown,
        () => {
          throw new Error("address was not published");
        },
        () => {},
      ),
    ).rejects.toThrow("address was not published");
    expect(teardown).toHaveBeenCalledOnce();
  });
});
