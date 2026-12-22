import { describe, expect, it, vi } from "vitest";
import type { ILogger } from "../adapters/logger.js";
import { createContextLogger } from "./context.js";
import { logDiagnosticEvent } from "./diagnostic-events.js";

function createMockLogger() {
  const logger: ILogger & {
    info: ReturnType<typeof vi.fn<ILogger["info"]>>;
    warn: ReturnType<typeof vi.fn<ILogger["warn"]>>;
    error: ReturnType<typeof vi.fn<ILogger["error"]>>;
    debug: ReturnType<typeof vi.fn<ILogger["debug"]>>;
    trace: ReturnType<typeof vi.fn<ILogger["trace"]>>;
    fatal: ReturnType<typeof vi.fn<ILogger["fatal"]>>;
    flush: ReturnType<typeof vi.fn<ILogger["flush"]>>;
    child: ReturnType<typeof vi.fn<ILogger["child"]>>;
  } = {
    info: vi.fn<ILogger["info"]>(),
    warn: vi.fn<ILogger["warn"]>(),
    error: vi.fn<ILogger["error"]>(),
    debug: vi.fn<ILogger["debug"]>(),
    trace: vi.fn<ILogger["trace"]>(),
    fatal: vi.fn<ILogger["fatal"]>(),
    flush: vi.fn<ILogger["flush"]>(async () => {}),
    child: vi.fn<ILogger["child"]>(() => logger),
  };

  return logger;
}

describe("logDiagnosticEvent", () => {
  it("logs structured reason codes and evidence", () => {
    const logger = createMockLogger();

    logDiagnosticEvent(logger, {
      event: "plugin.routes.validation",
      message: "Plugin route validation failed",
      reasonCode: "route_validation_failed",
      level: "warn",
      pluginId: "@kb-labs/test-plugin",
      issues: ["Route GET /broken: invalid handler reference"],
      evidence: { routeCount: 1 },
    });

    expect(logger.warn).toHaveBeenCalledWith(
      "Plugin route validation failed",
      expect.objectContaining({
        diagnosticDomain: "plugin",
        diagnosticEvent: "plugin.routes.validation",
        reasonCode: "route_validation_failed",
        pluginId: "@kb-labs/test-plugin",
        issues: ["Route GET /broken: invalid handler reference"],
        evidence: { routeCount: 1 },
      }),
    );
  });

  it("forwards errors on error-level diagnostic events", () => {
    const logger = createMockLogger();
    const error = new Error("handler missing");

    logDiagnosticEvent(logger, {
      event: "plugin.handler.resolve",
      message: "Plugin handler file not found",
      reasonCode: "handler_not_found",
      level: "error",
      error,
      handlerPath: "/tmp/plugin/dist/missing.js",
    });

    expect(logger.error).toHaveBeenCalledWith(
      "Plugin handler file not found",
      error,
      expect.objectContaining({
        diagnosticEvent: "plugin.handler.resolve",
        reasonCode: "handler_not_found",
        handlerPath: "/tmp/plugin/dist/missing.js",
      }),
    );
  });

  it("uses the context logger event envelope and only adds agent diagnostics when enabled", () => {
    const logger = createMockLogger();
    const contextLogger = createContextLogger(logger, {
      applicationId: "kb-labs",
      serviceId: "gateway",
      instanceId: "test",
      layer: "service",
    });

    logDiagnosticEvent(contextLogger, {
      event: "gateway.route.resolve",
      message: "Route resolution failed",
      reasonCode: "route_not_found",
      level: "error",
      issues: ["No route matches the request"],
    });

    expect(logger.error).toHaveBeenCalledWith(
      "Route resolution failed",
      undefined,
      expect.objectContaining({
        event: "gateway.route.resolve",
        diagnosticEvent: "gateway.route.resolve",
        reasonCode: "route_not_found",
      }),
    );
    expect(logger.error!.mock.calls[0]?.[2]).not.toHaveProperty("diagnostic");
  });
});
