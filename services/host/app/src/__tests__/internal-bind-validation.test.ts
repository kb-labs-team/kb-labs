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
): IServiceTransport {
  return {
    connectionInfo: (serviceId) =>
      serviceId === "marketplace"
        ? { baseUrl: "http://configured" }
        : undefined,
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
      assertInternalBindConfiguration("127.0.0.1", "marketplace", transport),
    ).toThrow(/incompatible service transport/);
  });

  it("accepts a fixed loopback TCP route whose bind address matches", () => {
    const transport = new HostServiceTransport(
      createGeneratedTransport({}),
      configured(() => ({ host: "127.0.0.1", port: 5070 })),
    );
    expect(() =>
      assertInternalBindConfiguration("127.0.0.1", "marketplace", transport),
    ).not.toThrow();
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
