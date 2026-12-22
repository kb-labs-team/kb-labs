import { access } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPlatformRuntime } from "@kb-labs/core-runtime";
import { runHost } from "@kb-labs/shared-daemon";
import { canBind, finishHostStop, startTestHost } from "./harness.js";
import { createHostConfig } from "../host.js";

vi.mock("@kb-labs/core-runtime", () => ({
  platform: { getAdapter: vi.fn() },
  resetPlatformRuntime: vi.fn(),
}));

vi.mock("@kb-labs/shared-daemon", () => ({
  runHost: vi.fn(),
}));

vi.mock("../host.js", () => ({
  createHostConfig: vi.fn(),
}));

const createHostConfigMock = vi.mocked(createHostConfig);
const resetPlatformRuntimeMock = vi.mocked(resetPlatformRuntime);
const runHostMock = vi.mocked(runHost);
const testHostConfig: Awaited<ReturnType<typeof createHostConfig>> = {
  appId: "host-fixture-test",
  projectScope: "platform",
  platform: { assemblyHook: () => ({}) },
  modules: [],
};

beforeEach(() => {
  createHostConfigMock.mockReset();
  resetPlatformRuntimeMock.mockReset();
  runHostMock.mockReset();
});

describe("host test harness shutdown", () => {
  it("propagates a shutdown handler rejection and still cleans up", async () => {
    const shutdownError = new Error("injected shutdown handler rejection");
    const processExited = new Promise<number>(() => {});
    const startShutdown = vi.fn(() => [Promise.reject(shutdownError)]);
    const cleanup = vi.fn(async () => {});

    await expect(
      finishHostStop(startShutdown, processExited, cleanup, 100),
    ).rejects.toBe(shutdownError);
    expect(startShutdown).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("holds the gateway reservation through host config creation and releases it at runHost handoff", async () => {
    let gatewayPort = 0;
    createHostConfigMock.mockImplementation(async (options) => {
      gatewayPort = Number(process.env.GATEWAY_PORT);
      expect(options?.startDir).toBeTruthy();
      expect(await canBind(gatewayPort)).toBe(false);
      return testHostConfig;
    });
    runHostMock.mockImplementation(async () => {
      expect(await canBind(gatewayPort)).toBe(true);
      process.once("SIGTERM", () => {process.exit(0);});
    });

    const host = await startTestHost();
    try {
      expect(host.gatewayPort).toBe(gatewayPort);
    } finally {
      await host.stop();
    }
    expect(await canBind(gatewayPort)).toBe(true);
  });

  it("releases the reserved gateway port and temporary project when host config creation throws", async () => {
    const failure = new Error("injected host config failure");
    let gatewayPort = 0;
    let projectRoot = "";
    createHostConfigMock.mockImplementation(async (options) => {
      gatewayPort = Number(process.env.GATEWAY_PORT);
      projectRoot = options?.startDir ?? "";
      expect(await canBind(gatewayPort)).toBe(false);
      throw failure;
    });

    await expect(startTestHost()).rejects.toBe(failure);
    expect(await canBind(gatewayPort)).toBe(true);
    await expect(access(projectRoot)).rejects.toThrow();
  });

  it("retries auto-allocated port startup on EADDRINUSE after cleaning up failed attempts", async () => {
    const attempts: Array<{ port: number; projectRoot: string }> = [];
    const leakedListeners: Array<() => void> = [];
    const codeError = Object.assign(new Error("address in use"), {
      code: "EADDRINUSE",
    });
    const messageError = new Error("listen EADDRINUSE: address already in use 127.0.0.1:34629");

    createHostConfigMock.mockImplementation(async (options) => {
      attempts.push({
        port: Number(process.env.GATEWAY_PORT),
        projectRoot: options?.startDir ?? "",
      });
      return testHostConfig;
    });
    runHostMock
      .mockImplementationOnce(async () => {
        const listener = () => {};
        leakedListeners.push(listener);
        process.on("SIGINT", listener);
        throw codeError;
      })
      .mockImplementationOnce(async () => {
        const listener = () => {};
        leakedListeners.push(listener);
        process.on("SIGTERM", listener);
        throw messageError;
      })
      .mockImplementationOnce(async () => {
        process.once("SIGTERM", () => {process.exit(0);});
      });

    const host = await startTestHost();
    try {
      expect(attempts).toHaveLength(3);
      expect(runHostMock).toHaveBeenCalledTimes(3);
      expect(host.gatewayPort).toBe(attempts[2]?.port);
      // resetPlatformRuntime runs once before each runHost (3) plus cleanup after each failure (2).
      expect(resetPlatformRuntimeMock).toHaveBeenCalledTimes(5);
      for (const failed of attempts.slice(0, 2)) {
        await expect(access(failed.projectRoot)).rejects.toThrow();
        expect(await canBind(failed.port)).toBe(true);
      }
      expect(process.listeners("SIGINT")).not.toContain(leakedListeners[0]);
      expect(process.listeners("SIGTERM")).not.toContain(leakedListeners[1]);
    } finally {
      await host.stop();
    }
  });

  it("stops retrying auto-allocated port startup after 3 EADDRINUSE attempts", async () => {
    const persistentError = Object.assign(new Error("address in use"), {
      code: "EADDRINUSE",
    });
    createHostConfigMock.mockResolvedValue(testHostConfig);
    runHostMock.mockRejectedValue(persistentError);

    await expect(startTestHost()).rejects.toBe(persistentError);
    expect(runHostMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    { label: "explicit gateway.port", config: { gateway: { port: 45678 } } },
    { label: "defaultGatewayPort: true", config: { defaultGatewayPort: true } },
  ])("does not retry on EADDRINUSE when $label is requested", async ({ config }) => {
    const addrInUse = Object.assign(new Error("listen EADDRINUSE"), {
      code: "EADDRINUSE",
    });
    createHostConfigMock.mockResolvedValue(testHostConfig);
    runHostMock.mockRejectedValue(addrInUse);

    await expect(startTestHost(config)).rejects.toBe(addrInUse);
    expect(runHostMock).toHaveBeenCalledTimes(1);
  });
});
