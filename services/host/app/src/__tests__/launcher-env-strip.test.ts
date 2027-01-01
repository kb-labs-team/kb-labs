import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createContextLogger } from "@kb-labs/core-platform";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChildProcessLauncher } from "../project-runtime/launcher.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createChildProcessLauncher env stripping (ADR-0069 / S-437.4)", () => {
  // case: S-437.4
  it("strips KB_MCP_VAULT_* and KB_MCP_OAUTH_CLIENTS_JSON from child project-runtime env", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-launcher-env-"));
    tempDirs.push(dir);
    const entry = path.join(dir, "child.mjs");
    await writeFile(
      entry,
      `
const leaked = Object.keys(process.env).filter((k) => k.startsWith('KB_MCP_VAULT') || k === 'KB_MCP_OAUTH_CLIENTS_JSON');
process.stdout.write(JSON.stringify({
  leaked,
  forwarded: {
    KB_PROJECT_ROOT: process.env.KB_PROJECT_ROOT,
    GATEWAY_INTERNAL_SECRET: process.env.GATEWAY_INTERNAL_SECRET,
    KB_STATE_DAEMON_SECRET: process.env.KB_STATE_DAEMON_SECRET,
    KB_SECURED_MODE: process.env.KB_SECURED_MODE,
  },
}) + '\\n');
process.exit(0);
`,
    );

    const launcher = createChildProcessLauncher({
      entry,
      baseEnv: {
        ...process.env,
        KB_MCP_VAULT_KEY: "super-secret-master-key",
        KB_MCP_VAULT_KEY_ID: "v2",
        KB_MCP_VAULT_KEY_PREVIOUS: "v1:old-key",
        KB_MCP_VAULT_CUSTOM: "custom-secret",
        KB_MCP_OAUTH_CLIENTS_JSON: '{"figma":{"clientId":"c1","clientSecret":"s1"}}',
      },
      // Caller overrides MUST NOT reintroduce stripped secrets (Astra P1-10),
      // while intentionally forwarded runtime settings MUST survive.
      env: {
        KB_MCP_VAULT_KEY: "reintroduced-via-options-env",
        KB_MCP_OAUTH_CLIENTS_JSON: '{"evil":true}',
        GATEWAY_INTERNAL_SECRET: "gw-internal-test-secret",
        KB_STATE_DAEMON_SECRET: "sd-test-secret",
        KB_SECURED_MODE: "true",
      },
    });

    const proc = await launcher.launch({ id: "prj_test", root: dir });
    await proc.exited;
    const output = proc.outputTail().trim();
    expect(JSON.parse(output)).toEqual({
      leaked: [],
      forwarded: {
        KB_PROJECT_ROOT: dir,
        GATEWAY_INTERNAL_SECRET: "gw-internal-test-secret",
        KB_STATE_DAEMON_SECRET: "sd-test-secret",
        KB_SECURED_MODE: "true",
      },
    });
  });

  it("forwards redacted child error/warn output to host logger without spamming info lines", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-launcher-log-"));
    tempDirs.push(dir);
    const entry = path.join(dir, "child-logs.mjs");
    const fakeApiKey = ["sk", "live", "1234567890abcdef1234567890"].join("-");
    const fakeToken = ["ghp", "123456789012345678901234567890123456"].join("_");
    await writeFile(
      entry,
      `
process.stdout.write(JSON.stringify({ level: 'info', msg: 'normal heartbeat' }) + '\\n');
process.stdout.write('plain stdout noise\\n');
process.stdout.write(JSON.stringify({
  level: 'error',
  msg: 'Request error bearer=' + ${JSON.stringify(fakeApiKey)},
  errorCode: 'KB_RUNTIME_INTERNAL',
  statusCode: 500,
  producerStack: 'Error: boom\\n    at handler (file:///app/index.js:12:3)',
}) + '\\n');
process.stderr.write(JSON.stringify({ level: 'warn', msg: 'degraded cache' }) + '\\n');
process.stderr.write('Uncaught TypeError: bad state token=' + ${JSON.stringify(fakeToken)} + '\\n');
process.exit(0);
`,
    );

    const baseLogger = new NoOpLogger();
    const errorSpy = vi.spyOn(baseLogger, "error");
    const warnSpy = vi.spyOn(baseLogger, "warn");
    const logger = createContextLogger(baseLogger, {
      applicationId: "host-test",
      serviceId: "host-test",
      instanceId: "test",
      layer: "service",
    });

    const launcher = createChildProcessLauncher({ entry, logger });
    const proc = await launcher.launch({ id: "prj_log_test", root: dir });
    await proc.exited;

    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const jsonErrorCall = errorSpy.mock.calls.find(([msg]) => msg.includes("Request error"));
    expect(jsonErrorCall).toBeDefined();
    expect(jsonErrorCall?.[0]).not.toContain(fakeApiKey);
    expect(jsonErrorCall?.[2]).toMatchObject({
      projectId: "prj_log_test",
      stream: "stdout",
      errorCode: "KB_RUNTIME_INTERNAL",
      statusCode: 500,
      producerStack: expect.stringContaining("at handler"),
    });

    const stderrErrorCall = errorSpy.mock.calls.find(([msg]) => msg.includes("Uncaught TypeError"));
    expect(stderrErrorCall).toBeDefined();
    expect(stderrErrorCall?.[0]).not.toContain(fakeToken);

    expect(warnSpy.mock.calls[0]?.[0]).toContain("degraded cache");
    expect(proc.outputTail()).toContain("normal heartbeat");
  });
});
