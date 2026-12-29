import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  PERMISSIONS,
  pluginAccessPermissionId,
} from "@kb-labs/core-contracts";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import {
  createPluginSettingsRoutes,
  type PluginSettingsManifestEntry,
} from "../plugin-settings-routes.js";

const commitSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    llm: {
      type: "object",
      properties: {
        temperature: { type: "number", minimum: 0, maximum: 1 },
        maxTokens: { type: "integer", minimum: 1 },
      },
      required: ["temperature", "maxTokens"],
      additionalProperties: false,
    },
    git: {
      type: "object",
      properties: {
        protectedBranches: { type: "array", items: { type: "string" } },
      },
      required: ["protectedBranches"],
      additionalProperties: false,
    },
  },
  required: ["enabled", "llm", "git"],
  additionalProperties: false,
};

const baseManifests: PluginSettingsManifestEntry[] = [
  {
    pluginId: "@kb-labs/commit",
    manifest: {
      configSection: "commit",
      settings: {
        schema: commitSchema,
        defaults: {
          enabled: true,
          llm: { temperature: 0.3, maxTokens: 500 },
          git: { protectedBranches: ["main"] },
        },
        userOverridable: ["llm.temperature"],
      },
    },
  },
  {
    pluginId: "@acme/zod-plugin",
    manifest: {
      configSection: "zodplugin",
      settings: {
        schema: { zod: "./dist/schema.js#settingsSchema" },
        defaults: { enabled: true },
      },
    },
  },
];

const dirs: string[] = [];

async function setupFixture(options: {
  authEnabled?: boolean;
  manifests?: PluginSettingsManifestEntry[];
} = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "kb-plugin-settings-api-"));
  dirs.push(base);
  const platformRoot = path.join(base, "platform");
  const storeRoot = path.join(base, "home");
  const projectARoot = path.join(base, "proj-a");
  const projectBRoot = path.join(base, "proj-b");
  await Promise.all([
    mkdir(path.join(platformRoot, ".kb"), { recursive: true }),
    mkdir(storeRoot, { recursive: true }),
    mkdir(projectARoot, { recursive: true }),
    mkdir(projectBRoot, { recursive: true }),
  ]);

  const registry = createProjectRegistry({ root: storeRoot });
  const projA = (await registry.add(projectARoot)).project;
  const projB = (await registry.add(projectBRoot)).project;

  const app: FastifyInstance = Fastify();
  let authHeaderUser: {
    userId: string;
    permissions: string[];
    source?: string;
    namespaceId?: string;
    type?: string;
  } | undefined;

  app.addHook("onRequest", async (request) => {
    const raw = request.headers["x-test-auth"];
    if (typeof raw === "string") {
      authHeaderUser = JSON.parse(raw);
      (request as unknown as { authContext?: unknown }).authContext = {
        type: authHeaderUser?.type ?? "user",
        userId: authHeaderUser?.userId,
        namespaceId: authHeaderUser?.namespaceId ?? "tenant-1",
        source: authHeaderUser?.source ?? "browser-session",
        permissions: authHeaderUser?.permissions ?? [],
      };
    }
  });

  await app.register(
    createPluginSettingsRoutes({
      platformRoot,
      registry,
      authEnabled: options.authEnabled ?? false,
      getManifests: () => options.manifests ?? baseManifests,
    }),
  );

  return { app, registry, projA, projB, platformRoot, storeRoot, projectARoot };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Host /api/v1/plugins/settings (ADR-0065)", () => {
  // case: S-417.2
  it("returns projected schema, defaults, provenance, and zod-json-editor without exposing code", async () => {
    const { app, projA } = await setupFixture();

    const commitRes = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
    });
    expect(commitRes.statusCode, commitRes.body).toBe(200);
    const commitBody = commitRes.json().data;
    expect(commitBody.schemaMode).toBe("json-schema");
    expect(commitBody.configSection).toBe("commit");
    expect(commitBody.provenance["llm.temperature"].layer).toBe("manifest");
    expect(commitBody.effective.llm.temperature).toBe(0.3);

    const zodRes = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@acme/zod-plugin")}&scope=project`,
    });
    expect(zodRes.statusCode).toBe(200);
    expect(zodRes.json().data.schemaMode).toBe("zod-json-editor");
    expect(zodRes.json().data.schema).toBeNull();
  });

  // case: S-417.3
  it("performs atomic batch PATCH and reset to inherited", async () => {
    const { app, projA } = await setupFixture();
    const getRes = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
    });
    const initial = getRes.json().data;

    const patchRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        scope: "project",
        expectedRevision: initial.expectedRevision,
        registrationId: initial.registrationId,
        set: {
          "llm.temperature": 0.65,
          "git.protectedBranches": ["main", "custom-protected"],
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updated = patchRes.json().data;
    expect(updated.effective.llm.temperature).toBe(0.65);
    expect(updated.provenance["llm.temperature"].layer).toBe("project");
    expect(updated.effective.git.protectedBranches).toEqual(["main", "custom-protected"]);

    const resetRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        scope: "project",
        expectedRevision: updated.expectedRevision,
        unset: ["llm.temperature"],
      },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().data.effective.llm.temperature).toBe(0.3);
    expect(resetRes.json().data.provenance["llm.temperature"].layer).toBe("manifest");
  });

  // case: S-417.5
  it("returns 400 KB_PLUGIN_SETTINGS_INVALID, 409 KB_CONFIG_CONFLICT on stale revision/registration, and rejects collisions", async () => {
    const { app, registry, projA, projectARoot } = await setupFixture();
    const initial = (
      await app.inject({
        method: "GET",
        url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
      })
    ).json().data;

    const badSchema = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        expectedRevision: initial.expectedRevision,
        set: { "llm.temperature": 5 },
      },
    });
    expect(badSchema.statusCode).toBe(400);
    expect(badSchema.json().error.code).toBe("KB_PLUGIN_SETTINGS_INVALID");

    const staleRev = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        expectedRevision: "stale-rev",
        set: { "llm.temperature": 0.4 },
      },
    });
    expect(staleRev.statusCode).toBe(409);
    expect(staleRev.json().error.code).toBe("KB_CONFIG_CONFLICT");

    await registry.remove(projA.id);
    await registry.add(projectARoot);
    const staleReg = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        registrationId: initial.registrationId,
        set: { "llm.temperature": 0.4 },
      },
    });
    expect(staleReg.statusCode).toBe(409);
    expect(staleReg.json().error.code).toBe("KB_CONFIG_CONFLICT");

    const colliding = await setupFixture({
      manifests: [
        ...baseManifests,
        {
          pluginId: "@acme/duplicate-commit",
          manifest: {
            configSection: "commit",
            settings: { schema: commitSchema, defaults: {} },
          },
        },
      ],
    });
    const collisionRes = await colliding.app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(colliding.projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}`,
    });
    expect(collisionRes.statusCode).toBe(400);
    expect(collisionRes.json().error.code).toBe("KB_CONFIG_INVALID");
  });

  // case: S-417.6
  it("enforces strict RBAC for project scope (denies developer/viewer, missing access, and PAT without plugins:write)", async () => {
    const { app, projA } = await setupFixture({ authEnabled: true });
    const commitAccess = pluginAccessPermissionId("@kb-labs/commit");

    const developerHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "dev-1",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, commitAccess],
      }),
    };
    const devGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
      headers: developerHeaders,
    });
    expect(devGet.statusCode).toBe(403);
    expect(devGet.json().error.code).toBe("KB_AUTH_FORBIDDEN");

    const devPatch = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: developerHeaders,
      payload: { projectId: projA.id, pluginId: "@kb-labs/commit", set: { "llm.temperature": 0.4 } },
    });
    expect(devPatch.statusCode).toBe(403);

    const missingAccessAdmin = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
      headers: {
        "x-test-auth": JSON.stringify({
          userId: "admin-no-access",
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, PERMISSIONS.PLUGINS_WRITE],
        }),
      },
    });
    expect(missingAccessAdmin.statusCode).toBe(403);

    const patReadOnly = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: {
        "x-test-auth": JSON.stringify({
          userId: "admin-1",
          source: "api-token",
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, commitAccess],
        }),
      },
      payload: { projectId: projA.id, pluginId: "@kb-labs/commit", set: { "llm.temperature": 0.4 } },
    });
    expect(patReadOnly.statusCode).toBe(403);

    const adminHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "admin-1",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, PERMISSIONS.PLUGINS_WRITE, commitAccess],
      }),
    };
    const crossSection = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: adminHeaders,
      payload: { projectId: projA.id, pluginId: "@kb-labs/commit", set: { "platform.adapters.llm": "openai" } },
    });
    expect(crossSection.statusCode).toBe(400);
    expect(crossSection.json().error.code).toBe("KB_CONFIG_INVALID");
  });

  // case: S-418.1
  // case: S-418.2
  // case: S-418.5
  it("allows developer user-scoped opt-in overrides only, isolated per user and project, and resettable", async () => {
    const { app, projA, projB, platformRoot } = await setupFixture({ authEnabled: true });
    await writeFile(
      path.join(platformRoot, ".kb", "kb.config.jsonc"),
      JSON.stringify({ plugins: { commit: { llm: { temperature: 0.4 } } } }),
    );
    const commitAccess = pluginAccessPermissionId("@kb-labs/commit");
    const aliceHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "alice",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, commitAccess],
      }),
    };
    const bobHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "bob",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, commitAccess],
      }),
    };

    const aliceGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=user`,
      headers: aliceHeaders,
    });
    expect(aliceGet.statusCode).toBe(200);
    const aliceInitial = aliceGet.json().data;
    // Non-overridable fields must not leak through scope=user.
    expect(aliceInitial.effective).toEqual({ llm: { temperature: 0.4 } });

    const forbiddenOverride = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: aliceHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        scope: "user",
        set: { "git.protectedBranches": [] },
      },
    });
    expect(forbiddenOverride.statusCode).toBe(403);
    expect(forbiddenOverride.json().error.code).toBe("KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN");

    const aliceSave = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: aliceHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        scope: "user",
        expectedRevision: aliceInitial.expectedRevision,
        set: { "llm.temperature": 0.2 },
      },
    });
    expect(aliceSave.statusCode).toBe(200);
    expect(aliceSave.json().data.effective).toEqual({ llm: { temperature: 0.2 } });
    expect(aliceSave.json().data.provenance["llm.temperature"].layer).toBe("user");

    const bobGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=user`,
      headers: bobHeaders,
    });
    expect(bobGet.json().data.effective).toEqual({ llm: { temperature: 0.4 } });

    const aliceProjB = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projB.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=user`,
      headers: aliceHeaders,
    });
    expect(aliceProjB.json().data.effective).toEqual({ llm: { temperature: 0.4 } });

    const reset = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: aliceHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/commit",
        scope: "user",
        expectedRevision: aliceSave.json().data.expectedRevision,
        unset: ["llm.temperature"],
      },
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().data.effective).toEqual({ llm: { temperature: 0.4 } });
  });

  // case: S-468.4
  it("enforces shipped @kb-labs/qa manifest.settings contract in kb.config.jsonc, blocks credential keys, persists casesPath/profiles/gates, and isolates userOverridable preferences", async () => {
    const shippedManifestUrl = pathToFileURL(
      path.resolve(import.meta.dirname, "../../../../../plugins/qa/dist/manifest.js"),
    ).href;
    const shippedQaModule = (await import(shippedManifestUrl)) as {
      manifest: PluginSettingsManifestEntry["manifest"] & { id: string };
    };
    expect(shippedQaModule.manifest.id).toBe("@kb-labs/qa");
    expect(shippedQaModule.manifest.configSection).toBe("qa");

    const qaManifest: PluginSettingsManifestEntry = {
      pluginId: shippedQaModule.manifest.id,
      manifest: {
        configSection: shippedQaModule.manifest.configSection,
        settings: shippedQaModule.manifest.settings,
      },
    };

    const { app, projA, platformRoot } = await setupFixture({
      authEnabled: true,
      manifests: [...baseManifests, qaManifest],
    });
    await writeFile(
      path.join(platformRoot, ".kb", "kb.config.jsonc"),
      JSON.stringify({
        plugins: {
          qa: {
            ci: {
              provider: "github-actions",
              repository: "kb-labs-team/kb-labs",
              dataBranch: "ci-data",
            },
          },
        },
      }),
    );

    const qaAccess = pluginAccessPermissionId("@kb-labs/qa");
    const adminHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "admin-qa",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, PERMISSIONS.PLUGINS_WRITE, qaAccess],
      }),
    };
    const devHeaders = {
      "x-test-auth": JSON.stringify({
        userId: "dev-qa",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ, qaAccess],
      }),
    };

    // Developer cannot read or mutate project-scoped QA release policy
    const devProjectGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/qa")}&scope=project`,
      headers: devHeaders,
    });
    expect(devProjectGet.statusCode).toBe(403);
    expect(devProjectGet.json().error.code).toBe("KB_AUTH_FORBIDDEN");

    // Admin reads merged kb.config.jsonc + manifest defaults
    const adminGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/qa")}&scope=project`,
      headers: adminHeaders,
    });
    expect(adminGet.statusCode).toBe(200);
    const initial = adminGet.json().data;
    expect(initial.configSection).toBe("qa");
    expect(initial.effective.ci.repository).toBe("kb-labs-team/kb-labs");
    expect(initial.effective.gates.requireCaseForNewSurfaces).toBe(true);

    // Reject plaintext secrets (KB_CONFIG_SECRET_PLAINTEXT) AND env-ref credential keys (KB_PLUGIN_SETTINGS_INVALID)
    const secretAttempt = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: adminHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "project",
        expectedRevision: initial.expectedRevision,
        set: { githubToken: "plain-test-credential-fixture" },
      },
    });
    expect(secretAttempt.statusCode).toBe(400);
    expect(secretAttempt.json().error.code).toBe("KB_CONFIG_SECRET_PLAINTEXT");

    const bypassSkipAttempt = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: adminHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "project",
        expectedRevision: initial.expectedRevision,
        set: { "gates.failOnSkipped": false },
      },
    });
    expect(bypassSkipAttempt.statusCode).toBe(400);
    expect(bypassSkipAttempt.json().error.code).toBe("KB_PLUGIN_SETTINGS_INVALID");

    // Admin updates project casesPath, profiles, and gates cleanly, while stale revision conflicts with 409
    const adminPatch = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: adminHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "project",
        expectedRevision: initial.expectedRevision,
        registrationId: initial.registrationId,
        set: {
          casesPath: "docs/qa/product-cases",
          profiles: {
            "local-linux": { mode: "local", os: "linux", topology: "local", required: true },
            "local-macos": { mode: "local", os: "macos", topology: "local", required: false },
            "secured-linux": { mode: "secured", os: "linux", topology: "self-hosted", required: true },
          },
          gates: {
            requireCaseForNewSurfaces: true,
            requireFailureProofForNewE2e: false,
            autoAllowTestAdditions: true,
          },
        },
      },
    });
    expect(adminPatch.statusCode).toBe(200);
    expect(adminPatch.json().data.effective.casesPath).toBe("docs/qa/product-cases");
    expect(adminPatch.json().data.effective.profiles["local-macos"].required).toBe(false);
    expect(adminPatch.json().data.effective.gates.requireFailureProofForNewE2e).toBe(false);

    const stalePatch = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: adminHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "project",
        expectedRevision: initial.expectedRevision,
        set: { casesPath: "docs/qa/other" },
      },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error.code).toBe("KB_CONFIG_CONFLICT");

    // Developer cannot override release gates via scope=user, but can save defaultScope and attentionMode
    const forbiddenGateOverride = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: devHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "user",
        set: { "gates.requireCaseForNewSurfaces": false },
      },
    });
    expect(forbiddenGateOverride.statusCode).toBe(403);
    expect(forbiddenGateOverride.json().error.code).toBe("KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN");

    const devUserGet = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(projA.id)}&pluginId=${encodeURIComponent("@kb-labs/qa")}&scope=user`,
      headers: devHeaders,
    });
    expect(devUserGet.statusCode).toBe(200);
    expect(devUserGet.json().data.effective).toEqual({
      defaultScope: "release",
      attentionMode: "pending",
    });

    const devUserSave = await app.inject({
      method: "PATCH",
      url: "/api/v1/plugins/settings",
      headers: devHeaders,
      payload: {
        projectId: projA.id,
        pluginId: "@kb-labs/qa",
        scope: "user",
        expectedRevision: devUserGet.json().data.expectedRevision,
        set: {
          defaultScope: "all",
          attentionMode: "pending_and_failures",
        },
      },
    });
    expect(devUserSave.statusCode).toBe(200);
    expect(devUserSave.json().data.effective).toEqual({
      defaultScope: "all",
      attentionMode: "pending_and_failures",
    });
  });
});
