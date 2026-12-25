import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ONBOARDING_SCHEMA,
  createOnboardingRoute,
  type OnboardingMetadata,
} from "../onboarding-route.js";

interface DataBody<T> {
  ok: true;
  data: T;
}

describe("createOnboardingRoute", () => {
  let platformRoot: string;
  let dataDir: string;
  let app: FastifyInstance | undefined;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    platformRoot = await mkdtemp(join(tmpdir(), "kb-host-onboarding-root-"));
    dataDir = await mkdtemp(join(tmpdir(), "kb-host-onboarding-data-"));
    prevDataDir = process.env.KB_DATA_DIR;
    delete process.env.KB_DATA_DIR;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (prevDataDir === undefined) {
      delete process.env.KB_DATA_DIR;
    } else {
      process.env.KB_DATA_DIR = prevDataDir;
    }
    await rm(platformRoot, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  async function setup(options?: { platformRoot?: string; dataDir?: string }) {
    app = Fastify();
    await app.register(createOnboardingRoute(options ?? { platformRoot }));
    await app.ready();
    return app;
  }

  async function writeJsonAt(dir: string, segments: string[], content: string) {
    const targetDir = join(dir, ...segments.slice(0, -1));
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(dir, ...segments), content, "utf8");
  }

  // case: S-415.1
  it("returns only the 4 allowlisted non-secret fields from platform onboarding.json", async () => {
    await writeJsonAt(
      platformRoot,
      [".kb", "data", "state", "onboarding.json"],
      JSON.stringify({
        schema: ONBOARDING_SCHEMA,
        preset: "ai-control-plane",
        title: "Full AI Control Plane",
        installedAt: "2026-12-25T05:00:00Z",
        token: "kbl_pat_super_secret",
        apiKey: "sk-live-secret",
        headers: { Authorization: "Bearer secret" },
        nested: { private: true },
      }),
    );

    const server = await setup({ platformRoot });
    const res = await server.inject({ method: "GET", url: "/api/v1/onboarding" });

    expect(res.statusCode).toBe(200);
    const body = res.json<DataBody<OnboardingMetadata>>();
    expect(body).toEqual({
      ok: true,
      data: {
        schema: ONBOARDING_SCHEMA,
        preset: "ai-control-plane",
        title: "Full AI Control Plane",
        installedAt: "2026-12-25T05:00:00Z",
      },
    });
    expect(Object.keys(body.data).sort()).toEqual(["installedAt", "preset", "schema", "title"]);
  });

  // case: S-415.1
  it("returns null cleanly when onboarding.json is missing", async () => {
    const server = await setup({ platformRoot });
    const res = await server.inject({ method: "GET", url: "/api/v1/onboarding" });

    expect(res.statusCode).toBe(200);
    expect(res.json<DataBody<null>>()).toEqual({ ok: true, data: null });
  });

  // case: S-415.1
  it("returns null cleanly for malformed JSON or invalid schema instead of 500", async () => {
    await writeJsonAt(platformRoot, [".kb", "data", "state", "onboarding.json"], "{not valid json");
    const server = await setup({ platformRoot });
    const malformed = await server.inject({ method: "GET", url: "/api/v1/onboarding" });

    expect(malformed.statusCode).toBe(200);
    expect(malformed.json<DataBody<null>>()).toEqual({ ok: true, data: null });

    await writeJsonAt(
      platformRoot,
      [".kb", "data", "state", "onboarding.json"],
      JSON.stringify({
        schema: "kb.create.onboarding/v999",
        preset: "minimal",
        title: "Minimal",
        installedAt: "2026-12-25T05:00:00Z",
      }),
    );
    const wrongSchema = await server.inject({ method: "GET", url: "/api/v1/onboarding" });

    expect(wrongSchema.statusCode).toBe(200);
    expect(wrongSchema.json<DataBody<null>>()).toEqual({ ok: true, data: null });
  });

  // case: S-415.1
  it("falls back to KB_DATA_DIR/state/onboarding.json when platformRoot file is missing", async () => {
    process.env.KB_DATA_DIR = dataDir;
    await writeJsonAt(
      dataDir,
      ["state", "onboarding.json"],
      JSON.stringify({
        schema: ONBOARDING_SCHEMA,
        preset: "custom-plugins",
        title: "Build Custom Plugins with AI",
        installedAt: "2026-12-25T05:10:00Z",
        secret: "must-be-stripped",
      }),
    );

    const server = await setup({ platformRoot });
    const res = await server.inject({ method: "GET", url: "/api/v1/onboarding" });

    expect(res.statusCode).toBe(200);
    expect(res.json<DataBody<OnboardingMetadata>>()).toEqual({
      ok: true,
      data: {
        schema: ONBOARDING_SCHEMA,
        preset: "custom-plugins",
        title: "Build Custom Plugins with AI",
        installedAt: "2026-12-25T05:10:00Z",
      },
    });
  });
});
