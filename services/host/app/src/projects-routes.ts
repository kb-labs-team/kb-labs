/**
 * @module @kb-labs/host-app/projects-routes
 *
 * Host-owned `/api/v1/projects` API (stage 6, first slice): the same
 * add/list/show/remove operations as `kb project *`, over HTTP, so Studio can
 * drive the registry without a terminal. Mounted on the gateway as
 * {@link HostRoutes} (`@kb-labs/gateway-app`), after the gateway's global auth
 * hooks — this module adds no authentication of its own.
 *
 * Trust note: any request the gateway already authenticates (a machine Bearer
 * token, or — when `host.auth` is on — a user session) may add any filesystem
 * path readable by the host process to the registry. That is the same trust
 * boundary `kb project add` has always had (a local shell can register any
 * path); this endpoint does not add a path allow-list on top of it, and it
 * must not be treated as safe to expose beyond the existing host.auth model.
 *
 * Response shape mirrors the REST API's envelope (`{ ok: true, data }` /
 * `{ ok: false, error }`) so Studio's existing HTTP client and error mapper
 * handle it unchanged; `error` is the unified envelope (ADR-0049).
 */

import type { FastifyInstance } from "fastify";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
  ProjectEntry,
  ProjectRuntimeInfo,
  ProjectRuntimeState,
  ProjectSummary,
} from "@kb-labs/core-contracts";
import {
  addProject,
  isProjectRegistryError,
  listProjects,
  projectErrorEnvelope,
  showProject,
} from "@kb-labs/core-project-registry";
import { createErrorEnvelope } from "@kb-labs/core-platform";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import type { HostRoutes } from "@kb-labs/gateway-app";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { pickNativeFolder } from "./native-folder-picker.js";
import type { ProjectRuntimeManager } from "./project-runtime/manager.js";
import { ProjectRuntimeError } from "./project-runtime/errors.js";

export interface ProjectsRoutesOptions {
  registry: IProjectRegistry;
  manager: ProjectRuntimeManager;
  /** Injectable for tests; production opens a native chooser on the Host machine. */
  pickFolder?: () => Promise<string | null>;
}

/** `stopped` for a registered project the manager has no entry for. */
function runtimeInfoFor(
  manager: ProjectRuntimeManager,
  projectId: string,
): ProjectRuntimeInfo {
  const runtime = manager
    .status()
    .runtimes.find((candidate) => candidate.projectId === projectId);
  if (!runtime) {
    return { state: "stopped", restarts: 0, keptRunningSchedules: 0 };
  }
  return {
    state: runtime.state as ProjectRuntimeState,
    lastUsedAt: runtime.lastUsedAt,
    restarts: runtime.restarts,
    keptRunningSchedules: runtime.keptRunningSchedules,
  };
}

function toEntry(
  manager: ProjectRuntimeManager,
  summary: ProjectSummary,
): ProjectEntry {
  return { ...summary, runtime: runtimeInfoFor(manager, summary.id) };
}

interface AddProjectBody {
  path?: unknown;
  name?: unknown;
}

interface CreateProjectBody {
  parentPath?: unknown;
  folderName?: unknown;
  name?: unknown;
}

const PROJECT_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isSafeFolderName(value: string): boolean {
  return value.length > 0 &&
    value !== "." && value !== ".." &&
    Buffer.byteLength(value, "utf8") <= 255 &&
    !/[\\/\u0000-\u001f\u007f-\u009f<>:"|?*]/u.test(value) &&
    !/[ .]$/u.test(value) &&
    !WINDOWS_RESERVED_NAME.test(value);
}

function invalidCreateInput(field: string, message: string) {
  return createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
    message,
    hint: "Correct the project fields and retry.",
    details: { field },
  });
}

function destinationExists() {
  return createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
    message: "The project destination already exists.",
    hint: "Choose a new folder name or connect the existing folder instead.",
    details: { field: "folderName" },
  });
}

function createdDirectoryRecovery(projectPath: string, registered: boolean) {
  return createErrorEnvelope("KB_RUNTIME_COMMAND_FAILED", {
    templateValues: { binary: "kb-host" },
    message: registered
      ? `The project directory ${JSON.stringify(projectPath)} was created and registered, but Studio could not load its entry.`
      : `The project directory ${JSON.stringify(projectPath)} was created, but registration did not finish.`,
    hint: registered
      ? "Refresh Projects; the project may already be listed. Do not retry Create with this folder."
      : "The directory was preserved. Use Connect existing with this path to finish registration, or inspect it before retrying.",
  });
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isMissingOrInvalidParentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(error.code));
}

/**
 * Builds the `/api/v1/projects` Fastify plugin. The gateway mounts it as
 * {@link HostRoutes} via `GatewayEmbedOptions.hostRoutes`.
 */
export function createProjectsRoutes(
  options: ProjectsRoutesOptions,
): HostRoutes {
  const { registry, manager } = options;
  const pickFolder = options.pickFolder ?? pickNativeFolder;

  return async function projectsRoutes(app: FastifyInstance) {
    app.post("/api/v1/projects/pick-folder", async (_request, reply) => {
      try {
        return sendData(reply, { path: await pickFolder() });
      } catch {
        return sendEnvelope(reply, createErrorEnvelope("KB_HOST_FOLDER_PICKER_UNAVAILABLE"));
      }
    });

    app.get("/api/v1/projects", async (_request, reply) => {
      const { projects } = await listProjects(registry);
      return sendData(reply, projects.map((summary) => toEntry(manager, summary)));
    });

    app.get<{ Params: { id: string } }>(
      "/api/v1/projects/:id",
      async (request, reply) => {
        try {
          const summary = await showProject(registry, request.params.id);
          return sendData(reply, toEntry(manager, summary));
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Body: AddProjectBody }>(
      "/api/v1/projects",
      async (request, reply) => {
        const { path, name } = request.body ?? {};
        if (typeof path !== "string" || path.trim() === "") {
          return sendEnvelope(reply, invalidBody("path", "must be a non-empty string"));
        }
        if (name !== undefined && typeof name !== "string") {
          return sendEnvelope(reply, invalidBody("name", "must be a string"));
        }
        try {
          const outcome = await addProject(registry, { path, name });
          // `status === "planned"` cannot happen: this route never passes `dryRun`.
          const summary = await showProject(registry, outcome.project.id);
          return sendData(reply, { ...toEntry(manager, summary), alreadyExisted: outcome.alreadyExisted }, outcome.alreadyExisted ? 200 : 201);
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Params: { id: string }; Body: { name?: unknown } }>(
      "/api/v1/project-management/:id/rename",
      async (request, reply) => {
        const { name } = request.body ?? {};
        if (typeof name !== "string") {
          return sendEnvelope(reply, invalidBody("name", "must be a string"));
        }
        try {
          await registry.getById(request.params.id);
          await registry.rename(request.params.id, name);
          const summary = await showProject(registry, request.params.id);
          return sendData(reply, toEntry(manager, summary));
        } catch (error) {
          if (isProjectRegistryError(error)) {
            return sendEnvelope(reply, projectErrorEnvelope(error));
          }
          throw error;
        }
      },
    );

    for (const action of ["start", "restart"] as const) {
      app.post<{ Params: { id: string } }>(
        `/api/v1/project-management/:id/${action}`,
        async (request, reply) => {
          try {
            const { project } = await registry.getById(request.params.id);
            const runtimeProject = {
              id: project.id, root: project.path,
              ...(project.registrationId !== undefined ? { registrationId: project.registrationId } : {}),
            };
            if (action === "start") {
              await manager.startProject(runtimeProject);
            } else {
              await manager.restartProject(runtimeProject);
            }
            const summary = await showProject(registry, project.id);
            return sendData(reply, toEntry(manager, summary));
          } catch (error) {
            if (isProjectRegistryError(error)) {
              return sendEnvelope(reply, projectErrorEnvelope(error));
            }
            if (error instanceof ProjectRuntimeError) {
              return sendEnvelope(reply, error.envelope);
            }
            throw error;
          }
        },
      );
    }

    app.post<{ Body: CreateProjectBody }>(
      "/api/v1/projects/create",
      async (request, reply) => {
        const { parentPath, folderName, name } = request.body ?? {};
        if (typeof parentPath !== "string" || parentPath.trim() === "" || !isAbsolute(parentPath)) {
          return sendEnvelope(reply, invalidCreateInput("parentPath", "The parent path must be an absolute path."));
        }
        if (typeof folderName !== "string" || !isSafeFolderName(folderName)) {
          return sendEnvelope(reply, invalidCreateInput(
            "folderName",
            "The folder name must be one valid path component without separators, control characters, reserved device names, or a trailing dot or space (maximum 255 UTF-8 bytes).",
          ));
        }
        if (name !== undefined && (typeof name !== "string" || !PROJECT_ALIAS_PATTERN.test(name))) {
          return sendEnvelope(reply, invalidCreateInput(
            "name",
            "The project name must be a 1–64 character alias starting with a letter or number and containing only letters, numbers, dot, underscore or hyphen.",
          ));
        }

        let canonicalParent: string;
        try {
          canonicalParent = await realpath(parentPath);
          const parentStat = await stat(canonicalParent);
          if (!parentStat.isDirectory()) {
            return sendEnvelope(reply, invalidCreateInput("parentPath", "The parent path must be an existing directory."));
          }
          await access(canonicalParent, fsConstants.W_OK | fsConstants.X_OK);
        } catch (error) {
          if (isMissingOrInvalidParentError(error)) {
            return sendEnvelope(reply, invalidCreateInput(
              "parentPath",
              "The parent path must be an existing directory writable by the Host.",
            ));
          }
          throw error;
        }

        const projectPath = join(canonicalParent, folderName);
        try {
          // Non-recursive mkdir is the exclusive create: never reuses or overwrites a path.
          await mkdir(projectPath, { mode: 0o755 });
        } catch (error) {
          if (isAlreadyExistsError(error)) {
            return sendEnvelope(reply, destinationExists());
          }
          if (isMissingOrInvalidParentError(error)) {
            return sendEnvelope(reply, invalidCreateInput(
              "parentPath",
              "The parent path must be an existing directory writable by the Host.",
            ));
          }
          throw error;
        }

        let outcome;
        try {
          outcome = await addProject(registry, { path: projectPath, name: name as string | undefined });
        } catch (error) {
          if (isProjectRegistryError(error)) {
            if (error.code === "KB_PROJECT_ALREADY_REGISTERED") {
              try {
                const existing = await showProject(registry, projectPath);
                return sendEnvelope(reply, createErrorEnvelope("KB_PROJECT_ALREADY_REGISTERED", {
                  details: { path: projectPath },
                  message: `The created directory ${JSON.stringify(projectPath)} is already registered as ${JSON.stringify(existing.name)}.`,
                  hint: "The directory was preserved. Use Connect existing with its current project name, or choose another folder.",
                }));
              } catch {
                // Continue below with the original typed error and an explicit recovery path.
              }
            }
            const envelope = projectErrorEnvelope(error);
            return sendEnvelope(reply, {
              ...envelope,
              message: `${envelope.message} The newly created directory ${JSON.stringify(projectPath)} remains on disk.`,
              hint: `${envelope.hint} Use Connect existing with this path to finish setup, or inspect it before retrying.`,
            });
          }
          return sendEnvelope(reply, createdDirectoryRecovery(projectPath, false));
        }

        try {
          const summary = await showProject(registry, outcome.project.id);
          return sendData(reply, toEntry(manager, summary), 201);
        } catch {
          // Registration has committed; preserve both the path and its record for a safe retry.
          return sendEnvelope(reply, createdDirectoryRecovery(projectPath, true));
        }
      },
    );

    app.delete<{ Params: { id: string } }>(
      "/api/v1/projects/:id",
      async (request, reply) => {
        try {
          const removed = await registry.remove(request.params.id);
          return sendData(reply, { id: removed.id });
        } catch (error) {
          if (isProjectRegistryError(error)) {
            return sendEnvelope(reply, projectErrorEnvelope(error));
          }
          throw error;
        }
      },
    );
  };
}
