/**
 * `/api/v1/projects` host routes: the same operations as `kb project *`, over
 * HTTP. Uses a real registry against a temp `KB_HOME` and a stubbed runtime
 * manager (only `status()` is exercised by this module).
 */

import { mkdtemp, mkdir, readdir, rm, realpath, readFile, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import { createProjectsRoutes } from "../projects-routes.js";
import type { ManagerSnapshot, ProjectRuntimeManager } from "../project-runtime/manager.js";

function stubManager(snapshot: ManagerSnapshot): ProjectRuntimeManager {
  return { status: () => snapshot } as unknown as ProjectRuntimeManager;
}

const EMPTY_SNAPSHOT: ManagerSnapshot = { limit: 4, active: 0, runtimes: [] };

interface ErrorBody {
  ok: false;
  error: { code: string; message: string; hint: string };
}

interface DataBody<T> {
  ok: true;
  data: T;
}

describe("createProjectsRoutes", () => {
  let kbHome: string;
  let registry: IProjectRegistry;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), "kb-host-projects-"));
    registry = createProjectRegistry({ root: kbHome });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(kbHome, { recursive: true, force: true });
  });

  async function setup(
    manager: ProjectRuntimeManager = stubManager(EMPTY_SNAPSHOT),
    pickFolder?: () => Promise<string | null>,
  ) {
    app = Fastify();
    await app.register(createProjectsRoutes({ registry, manager, pickFolder }));
    await app.ready();
    return app;
  }

  it("lists registered projects with stopped runtime state when none is active", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    await mkdir(join(dir, ".kb"));
    const { project } = await registry.add(dir);
    const instance = await setup();

    const res = await instance.inject({ method: "GET", url: "/api/v1/projects" });

    expect(res.statusCode).toBe(200);
    const body = res.json() as DataBody<Array<{ id: string; runtime: { state: string } }>>;
    expect(body.ok).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ id: project.id, runtime: { state: "stopped" } });
  });

  // case: S-336.2
  it("returns the selected Host folder path without reading or changing the project registry", async () => {
    const selectedPath = join(kbHome, "My Project");
    const picker = vi.fn().mockResolvedValue(selectedPath);
    const instance = await setup(stubManager(EMPTY_SNAPSHOT), picker);

    const res = await instance.inject({ method: "POST", url: "/api/v1/projects/pick-folder" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { path: selectedPath } });
    expect(picker).toHaveBeenCalledOnce();
    expect((await registry.list()).projects).toHaveLength(0);
  });

  // case: S-336.3
  it("returns path null when the user cancels the Host folder picker", async () => {
    const picker = vi.fn().mockResolvedValue(null);
    const instance = await setup(stubManager(EMPTY_SNAPSHOT), picker);

    const res = await instance.inject({ method: "POST", url: "/api/v1/projects/pick-folder" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { path: null } });
    expect((await registry.list()).projects).toHaveLength(0);
  });

  // case: S-336.4
  it("returns a catalogued unavailable error when no Host desktop chooser can open", async () => {
    const instance = await setup(stubManager(EMPTY_SNAPSHOT), async () => {
      throw new Error("headless Host");
    });

    const res = await instance.inject({ method: "POST", url: "/api/v1/projects/pick-folder" });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_HOST_FOLDER_PICKER_UNAVAILABLE",
      message: expect.stringContaining("native folder chooser"),
    } });
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("reports runtime state from the manager snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    await mkdir(join(dir, ".kb"));
    const { project } = await registry.add(dir);
    const instance = await setup(
      stubManager({
        limit: 4,
        active: 1,
        runtimes: [
          {
            projectId: project.id,
            state: "ready",
            lastUsedAt: "2026-01-01T00:00:00.000Z",
            inflight: 0,
            restarts: 2,
            keptRunningSchedules: 0,
          },
        ],
      }),
    );

    const res = await instance.inject({ method: "GET", url: `/api/v1/projects/${project.id}` });

    expect(res.statusCode).toBe(200);
    const body = res.json() as DataBody<{ runtime: { state: string; restarts: number } }>;
    expect(body.data.runtime).toEqual({
      state: "ready",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      restarts: 2,
      keptRunningSchedules: 0,
    });
  });

  it("GET /api/v1/projects/:id returns KB_PROJECT_UNKNOWN for an unregistered id", async () => {
    const instance = await setup();

    const res = await instance.inject({ method: "GET", url: "/api/v1/projects/prj_missing" });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_PROJECT_UNKNOWN",
      message: expect.any(String),
      hint: expect.any(String),
      correlationId: expect.any(String),
    } });
  });

  it("POST registers a folder that already has .kb/", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "kb-proj-")));
    await mkdir(join(dir, ".kb"));
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { path: dir },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as DataBody<{ path: string; runtime: { state: string } }>;
    expect(body.data.path).toBe(dir);
    expect(body.data.runtime.state).toBe("stopped");
    expect((await registry.list()).projects).toHaveLength(1);
  });

  it("POST registers a folder without .kb/ and leaves it unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { path: dir },
    });

    expect(res.statusCode).toBe(201);
    expect(await readdir(dir)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(1);
  });

  it("POST rejects a missing path with KB_RUNTIME_INPUT_INVALID", async () => {
    const instance = await setup();

    const res = await instance.inject({ method: "POST", url: "/api/v1/projects", payload: {} });

    expect(res.statusCode).toBe(400);
    expect((res.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
  });

  // case: S-336.2
  it("creates one new empty project folder under the selected parent and registers it", async () => {
    const parentPath = join(kbHome, "projects");
    await mkdir(parentPath);
    const canonicalParent = await realpath(parentPath);
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "new-project", name: "project-title" },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as DataBody<{ path: string; name: string; runtime: { state: string } }>;
    expect(body.data).toMatchObject({
      path: join(canonicalParent, "new-project"),
      name: "project-title",
      runtime: { state: "stopped" },
    });
    expect(await readdir(body.data.path)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(1);
  });

  it.each(["my project", "Проект 🚀"]) (
    "creates a project folder with ordinary Unicode or whitespace characters: %s",
    async (folderName) => {
      const parentPath = join(kbHome, "projects");
      await mkdir(parentPath);
      const instance = await setup();

      const res = await instance.inject({
        method: "POST",
        url: "/api/v1/projects/create",
        payload: { parentPath, folderName, name: "project-alias" },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json() as DataBody<{ path: string; name: string }>;
      expect(body.data.path).toBe(join(await realpath(parentPath), folderName));
      expect(body.data.name).toBe("project-alias");
      expect(await readdir(body.data.path)).toEqual([]);
    },
  );

  // case: S-336.3
  it("refuses an existing destination without changing its contents or registry", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "existing");
    await mkdir(destination, { recursive: true });
    const marker = join(destination, "keep.txt");
    await writeFile(marker, "keep this data");
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "existing" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_RUNTIME_INPUT_INVALID",
      message: expect.stringContaining("already exists"),
    } });
    expect(await readFile(marker, "utf8")).toBe("keep this data");
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("rejects unsafe folder names and non-directory parents", async () => {
    const parentPath = join(kbHome, "projects");
    await mkdir(parentPath);
    const instance = await setup();

    for (const folderName of ["../escape", ".", "..", "", "nested/name", "nested\\name", "bad:name", "CON.txt", "trailing.", "trailing ", "bad\0name"]) {
      const res = await instance.inject({
        method: "POST",
        url: "/api/v1/projects/create",
        payload: { parentPath, folderName },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
    }
    const badParent = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath: join(kbHome, "missing"), folderName: "valid" },
    });
    expect(badParent.statusCode).toBe(400);
    expect((badParent.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("preserves its new empty folder and gives a recovery path when registration fails", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "rollback");
    await mkdir(parentPath);
    registry.add = async () => { throw new Error("simulated registry failure"); };
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "rollback" },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_RUNTIME_COMMAND_FAILED",
      message: expect.stringContaining(destination),
      hint: expect.stringContaining("Connect existing"),
    } });
    expect(await readdir(destination)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("does not remove an empty replacement directory after a concurrent path swap", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "replacement");
    const original = `${destination}.original`;
    await mkdir(parentPath);
    registry.add = async (path) => {
      await rename(path, original);
      await mkdir(path);
      throw new Error("simulated registry failure");
    };
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "replacement" },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_RUNTIME_COMMAND_FAILED",
      message: expect.stringContaining(destination),
    } });
    expect(await readdir(destination)).toEqual([]);
    expect(await readdir(original)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("keeps directory data when registration fails after another actor writes to it", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "preserve-data");
    const marker = join(destination, "concurrent.txt");
    await mkdir(parentPath);
    registry.add = async (path) => {
      await writeFile(join(path, "concurrent.txt"), "preserve");
      throw new Error("simulated registry failure");
    };
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "preserve-data" },
    });

    expect(res.statusCode).toBe(500);
    expect(await readFile(marker, "utf8")).toBe("preserve");
    expect(res.json()).toMatchObject({ ok: false, error: {
      message: expect.stringContaining(destination),
      hint: expect.stringContaining("Connect existing"),
    } });
  });

  it("preserves the registered project and directory when loading the response fails", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "registered");
    await mkdir(parentPath);
    registry.get = async () => { throw new Error("simulated lookup failure"); };
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "registered" },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_RUNTIME_COMMAND_FAILED",
      message: expect.stringContaining(destination),
      hint: expect.stringContaining("Refresh Projects"),
    } });
    expect(await readdir(destination)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(1);
  });

  it("returns the stale registry entry when its name agrees with the created path", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "stale-entry");
    await mkdir(destination, { recursive: true });
    await registry.add(destination, { name: "stale-entry" });
    await rm(destination, { recursive: true });
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "stale-entry", name: "stale-entry" },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ ok: true, data: {
      path: join(await realpath(parentPath), "stale-entry"),
      name: "stale-entry",
    } });
    expect(await readdir(destination)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(1);
  });

  it("explains when a newly created path is already registered under another name", async () => {
    const parentPath = join(kbHome, "projects");
    const destination = join(parentPath, "registered-name");
    await mkdir(destination, { recursive: true });
    await registry.add(destination, { name: "existing-alias" });
    await rm(destination, { recursive: true });
    const instance = await setup();

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/projects/create",
      payload: { parentPath, folderName: "registered-name", name: "requested-alias" },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: "KB_PROJECT_ALREADY_REGISTERED",
      message: expect.stringContaining("already registered as \"existing-alias\""),
      hint: expect.stringContaining("Connect existing"),
    } });
    expect(await readdir(destination)).toEqual([]);
    expect((await registry.list()).projects).toHaveLength(1);
  });

  // case: S-124.14
  it("POST returns the existing project for a duplicate canonical path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    await mkdir(join(dir, ".kb"));
    await registry.add(dir);
    const instance = await setup();

    const res = await instance.inject({ method: "POST", url: "/api/v1/projects", payload: { path: dir } });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { path: await realpath(dir), alreadyExisted: true } });

    const renamed = await instance.inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { path: dir, name: "another-name" },
    });
    expect(renamed.statusCode).toBe(409);
    expect((renamed.json() as ErrorBody).error.code).toBe("KB_PROJECT_ALREADY_REGISTERED");
  });

  it("DELETE unregisters a project without touching its folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    await mkdir(join(dir, ".kb"));
    const { project } = await registry.add(dir);
    const instance = await setup();

    const res = await instance.inject({ method: "DELETE", url: `/api/v1/projects/${project.id}` });

    expect(res.statusCode).toBe(200);
    expect((res.json() as DataBody<{ id: string }>).data.id).toBe(project.id);
    expect((await registry.list()).projects).toHaveLength(0);
  });

  it("DELETE of an unknown id returns KB_PROJECT_UNKNOWN", async () => {
    const instance = await setup();

    const res = await instance.inject({ method: "DELETE", url: "/api/v1/projects/prj_missing" });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
  });

  // case: S-124.16
  it("renames a registration without changing its identity or runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    const other = await mkdtemp(join(tmpdir(), "kb-proj-"));
    const { project } = await registry.add(dir, { name: "original" });
    await registry.add(other, { name: "taken" });
    const instance = await setup();
    const url = `/api/v1/project-management/${project.id}/rename`;
    for (const name of ["", "taken"]) {
      const response = await instance.inject({ method: "POST", url, payload: { name } });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
    const response = await instance.inject({ method: "POST", url, payload: { name: "renamed" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, data: {
      id: project.id, path: project.path, name: "renamed", runtime: { state: "stopped" },
    } });
    expect((await registry.getById(project.id)).project.name).toBe("renamed");
  });

  // case: S-124.17
  it("starts and restarts only a registered project and returns its runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-"));
    const { project } = await registry.add(dir);
    const startProject = vi.fn().mockResolvedValue(undefined);
    const restartProject = vi.fn().mockResolvedValue(undefined);
    const manager = { status: () => EMPTY_SNAPSHOT, startProject, restartProject } as unknown as ProjectRuntimeManager;
    const instance = await setup(manager);
    for (const action of ["start", "restart"]) {
      const missing = await instance.inject({ method: "POST", url: `/api/v1/project-management/prj_missing/${action}` });
      expect(missing.statusCode).toBe(404);
      const response = await instance.inject({ method: "POST", url: `/api/v1/project-management/${project.id}/${action}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, data: { id: project.id } });
    }
    expect(startProject).toHaveBeenCalledOnce();
    expect(restartProject).toHaveBeenCalledOnce();
    expect(restartProject).toHaveBeenCalledWith({ id: project.id, root: project.path, registrationId: project.registrationId });
  });
});
