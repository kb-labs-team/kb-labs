/**
 * @module @kb-labs/host-app/project-runtime/routing
 *
 * The host's implementation of the gateway's {@link ProjectRouting} hook:
 * project id -> registry check -> runtime lease -> upstream address and the
 * headers that prove to the runtime that the request comes from the host.
 */

import { createErrorEnvelope, type IContextLogger } from "@kb-labs/core-platform";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import {
  isProjectRegistryError,
  projectErrorEnvelope,
  resolveProjectExecutionContext,
} from "@kb-labs/core-project-registry";
import {
  ProjectRoutingError,
  type ProjectRouting,
  type ProjectRoutingStatus,
  type ProjectUpstream,
} from "@kb-labs/gateway-app";
import {
  RUNTIME_PROJECT_HEADER,
  RUNTIME_TOKEN_HEADER,
} from "@kb-labs/project-runtime-app/protocol";
import { ProjectRuntimeError } from "./errors.js";
import type { ProjectRuntimeManager } from "./manager.js";

export interface ProjectRoutingOptions {
  registry: Pick<IProjectRegistry, "getById">;
  manager: ProjectRuntimeManager;
  logger: IContextLogger;
}

function unknownProject(projectId: string, cause: string): ProjectRoutingError {
  return new ProjectRoutingError(
    createErrorEnvelope("KB_PROJECT_UNKNOWN", {
      details: { path: projectId },
      cause,
    }),
  );
}

export function createProjectRouting(
  options: ProjectRoutingOptions,
): ProjectRouting {
  const { registry, manager, logger } = options;

  return {
    async acquire(projectId: string): Promise<ProjectUpstream> {
      let context: Awaited<ReturnType<typeof resolveProjectExecutionContext>>;
      try {
        context = await resolveProjectExecutionContext(registry, projectId);
      } catch (error) {
        if (isProjectRegistryError(error)) {
          if (error.code === "KB_PROJECT_UNKNOWN") {
            throw unknownProject(projectId, error.message);
          }
          logger.error("Project registry unavailable", undefined, { code: error.code });
          throw new ProjectRoutingError(projectErrorEnvelope(error));
        }
        throw error;
      }

      try {
        const lease = await manager.acquire({
          id: context.projectId,
          root: context.projectRoot,
          ...(context.registrationId !== undefined ? { registrationId: context.registrationId } : {}),
        });
        return {
          host: lease.address.host,
          port: lease.address.port,
          headers: {
            [RUNTIME_TOKEN_HEADER]: lease.token,
            [RUNTIME_PROJECT_HEADER]: lease.projectId,
          },
          ...(lease.signal ? { signal: lease.signal } : {}),
          release: lease.release,
        };
      } catch (error) {
        if (error instanceof ProjectRuntimeError) {
          throw new ProjectRoutingError(error.envelope);
        }
        if (isProjectRegistryError(error)) {
          throw new ProjectRoutingError(projectErrorEnvelope(error));
        }
        throw error;
      }
    },

    async acquireIfReady(projectId: string) {
      let context: Awaited<ReturnType<typeof resolveProjectExecutionContext>>;
      try {
        context = await resolveProjectExecutionContext(registry, projectId);
      } catch (error) {
        if (isProjectRegistryError(error)) {
          if (error.code === "KB_PROJECT_UNKNOWN") {
            throw unknownProject(projectId, error.message);
          }
          logger.error("Project registry unavailable", undefined, { code: error.code });
          throw new ProjectRoutingError(projectErrorEnvelope(error));
        }
        throw error;
      }

      let passive: Awaited<ReturnType<ProjectRuntimeManager["acquireIfReady"]>>;
      try {
        passive = await manager.acquireIfReady({
          id: context.projectId,
          root: context.projectRoot,
          ...(context.registrationId !== undefined ? { registrationId: context.registrationId } : {}),
        });
      } catch (error) {
        if (error instanceof ProjectRuntimeError) {
          throw new ProjectRoutingError(error.envelope);
        }
        if (isProjectRegistryError(error)) {
          throw new ProjectRoutingError(projectErrorEnvelope(error));
        }
        throw error;
      }
      if (passive.status !== "ready") {
        return passive;
      }
      const { lease } = passive;
      return {
        status: "ready" as const,
        upstream: {
          host: lease.address.host,
          port: lease.address.port,
          headers: {
            [RUNTIME_TOKEN_HEADER]: lease.token,
            [RUNTIME_PROJECT_HEADER]: lease.projectId,
          },
          ...(lease.signal ? { signal: lease.signal } : {}),
          release: lease.release,
        },
      };
    },

    status(): ProjectRoutingStatus {
      const snapshot = manager.status();
      return {
        limit: snapshot.limit,
        active: snapshot.active,
        // Public endpoints show state only: no pids, ports, paths or causes.
        runtimes: snapshot.runtimes.map((runtime) => ({
          projectId: runtime.projectId,
          state: runtime.state,
          lastUsedAt: runtime.lastUsedAt,
          inflight: runtime.inflight,
          restarts: runtime.restarts,
          keptRunningSchedules: runtime.keptRunningSchedules,
        })),
      };
    },
  };
}
