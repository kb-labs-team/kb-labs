import { describe, expect, it, vi } from "vitest";
import type { IServiceTransport } from "@kb-labs/core-platform";
import {
  assertInternalBindConfiguration,
  setupInternalModule,
} from "../host.js";
import {
  createGeneratedTransport,
  HostServiceTransport,
} from "../transport.js";

function configured(
  listenAddress: IServiceTransport["listenAddress"],
  routeOverride?: string,
): IServiceTransport {
  return {
    connectionInfo: (serviceId) => {
      if (serviceId !== "marketplace") return undefined;
      const address = listenAddress?.(serviceId);
      if (address && "socketPath" in address) {
        return { baseUrl: "http://127.0.0.1", socketPath: address.socketPath };
      }
      if (address && "port" in address) {
        return {
          baseUrl:
            routeOverride ??
            `http://${address.host ?? "127.0.0.1"}:${address.port}`,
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
    expect(() =>
      assertInternalBindConfiguration("127.0.0.1", 0, "marketplace", transport),
    ).toThrow(/incompatible service transport/);
  });

  it("accepts a fixed loopback TCP route whose bind address matches", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(() => ({ host: "127.0.0.1", port: 5070 })),
    );
    expect(() =>
      assertInternalBindConfiguration("127.0.0.1", 0, "marketplace", transport),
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
    expect(() =>
      assertInternalBindConfiguration(
        "127.0.0.1",
        5070,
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
