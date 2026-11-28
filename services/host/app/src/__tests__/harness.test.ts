import { access } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
const runHostMock = vi.mocked(runHost);
const testHostConfig: Awaited<ReturnType<typeof createHostConfig>> = {
  appId: "host-fixture-test",
  projectScope: "platform",
  platform: { assemblyHook: () => ({}) },
  modules: [],
};

beforeEach(() => {
  createHostConfigMock.mockReset();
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
});
