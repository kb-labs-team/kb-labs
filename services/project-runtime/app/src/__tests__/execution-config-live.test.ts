import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectExecutionConfigResolver } from "@kb-labs/core-runtime";
import { createPluginContextV3, setExecutionConfigResolver } from "@kb-labs/plugin-runtime";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import type { PluginContextDescriptor } from "@kb-labs/plugin-contracts";

const schema = {
  type: "object",
  properties: {
    llm: {
      type: "object",
      properties: {
        temperature: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["temperature"],
      additionalProperties: false,
    },
  },
  required: ["llm"],
  additionalProperties: false,
};

const dirs: string[] = [];

function userDirKey(userId: string, tenantId: string): string {
  const hash = createHash("sha256").update(`${tenantId}\u0000${userId}`).digest("hex").slice(0, 24);
  const slug = userId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return `${slug}-${hash}`;
}

afterEach(async () => {
  setExecutionConfigResolver(undefined);
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("live execution-scoped config resolver (ADR-0065)", () => {
  // case: S-417.4
  // case: S-418.2
  it("resolves updated project and user settings on the next execution while keeping in-flight snapshots immutable", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "kb-live-resolver-"));
    dirs.push(base);
    const platformRoot = path.join(base, "platform");
    const storeRoot = path.join(base, "home");
    await mkdir(path.join(platformRoot, ".kb"), { recursive: true });
    await mkdir(path.join(storeRoot, "state", "proj-a"), { recursive: true });

    setExecutionConfigResolver(
      createProjectExecutionConfigResolver({
        platformRoot,
        projectId: "proj-a",
        storeRoot,
        getManifests: () => [
          {
            pluginId: "@kb-labs/commit",
            manifest: {
              configSection: "commit",
              settings: {
                schema,
                defaults: { llm: { temperature: 0.3 } },
                userOverridable: ["llm.temperature"],
              },
            },
          },
        ],
      }),
    );

    const makeCtx = (userId: string) =>
      createPluginContextV3({
        descriptor: {
          hostType: "rest",
          hostContext: { host: "rest", method: "GET", path: "/x", requestId: `req-${userId}`, traceId: `trace-${userId}`, securedMode: true },
          permissions: {},
          pluginId: "@kb-labs/commit",
          pluginVersion: "1.0.0",
          requestId: `req-${userId}`,
          tenantId: "t1",
          projectId: "proj-a",
          mode: "secured",
          configSection: "commit",
          caller: {
            authenticated: true,
            principalId: userId,
            principalType: "user",
            tenantId: "t1",
            projectId: "proj-a",
            userId,
            permissions: ["projects:read", "plugins:read"],
          },
        } as PluginContextDescriptor,
        platform: { logger: new NoOpLogger() } as never,
        ui: { write: () => {}, info: () => {}, warn: () => {}, error: () => {}, success: () => {}, json: () => {}, debug: () => {} } as never,
        cwd: base,
        platformRoot,
      }).context;

    const first = makeCtx("alice");
    expect(await first.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.3 } });

    await writeFile(
      path.join(storeRoot, "state", "proj-a", "config.jsonc"),
      JSON.stringify({ plugins: { commit: { llm: { temperature: 0.5 } } } }),
    );

    // In-flight context keeps its immutable snapshot.
    expect(await first.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.3 } });

    // Next execution for bob sees updated project value immediately.
    const bob = makeCtx("bob");
    expect(await bob.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.5 } });

    // User override applies only to alice.
    const aliceUserDir = path.join(storeRoot, "state", "proj-a", "users", userDirKey("alice", "t1"));
    await mkdir(aliceUserDir, { recursive: true });
    await writeFile(
      path.join(aliceUserDir, "config.jsonc"),
      JSON.stringify({ plugins: { commit: { llm: { temperature: 0.1 } } } }),
    );

    const aliceNext = makeCtx("alice");
    expect(await aliceNext.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.1 } });
    expect(await makeCtx("bob").platform.config!.getConfig()).toEqual({ llm: { temperature: 0.5 } });
  });
});
