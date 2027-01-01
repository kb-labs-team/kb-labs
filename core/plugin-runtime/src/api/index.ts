/**
 * Plugin API implementations
 */

import type {
  PluginAPI,
  CleanupFn,
  CacheAdapter,
  PermissionSpec,
  EnvironmentCreateRequest,
  EnvironmentInfo,
  EnvironmentStatusInfo,
  EnvironmentLeaseInfo,
  WorkspaceMaterializeRequest,
  WorkspaceInfo,
  WorkspaceAttachRequest,
  WorkspaceAttachmentInfo,
  WorkspaceStatusInfo,
  SnapshotCaptureRequest,
  SnapshotInfo,
  SnapshotRestoreRequest,
  SnapshotRestoreInfo,
  SnapshotStatusInfo,
  SnapshotGarbageCollectRequest,
  SnapshotGarbageCollectInfo,
} from '@kb-labs/plugin-contracts';
import type { BillingContext, IWorkflowEngine } from '@kb-labs/core-platform';
import type { IProcessExecutor, ProcessExecutionIdentity } from '@kb-labs/core-platform/adapters';

import { createLifecycleAPI } from './lifecycle.js';
import { createStateAPI } from './state.js';
import type { ExecutionScope } from '../platform/execution-scope.js';
import { createArtifactsAPI } from './artifacts.js';
import { createShellAPI } from './shell.js';
import {
  createEventsAPI,
  createNoopEventsAPI,
  type DomainEventPublisherFn,
  type EventEmitterFn,
} from './events.js';
import { createInvokeAPI, createNoopInvokeAPI, type PluginInvokerFn } from './invoke.js';
import { createWorkflowsAPI, createNoopWorkflowsAPI } from './workflows.js';
import { createJobsAPI, createNoopJobsAPI } from './jobs.js';
import { createCronAPI, createNoopCronAPI } from './cron.js';
import { createEnvironmentAPI, createNoopEnvironmentAPI } from './environment.js';
import { createWorkspaceAPI, createNoopWorkspaceAPI } from './workspace.js';
import { createSnapshotAPI, createNoopSnapshotAPI } from './snapshot.js';
import { emitTargetExecutionAudit } from './target-audit.js';

// Re-export individual APIs
export { createLifecycleAPI, executeCleanup } from './lifecycle.js';
export { createStateAPI } from './state.js';
export type { CreateStateAPIOptions, ScopedStateAPI, StateScopeOptions } from './state.js';
export { createArtifactsAPI } from './artifacts.js';
export { createShellAPI } from './shell.js';
export {
  createEventsAPI,
  createNoopEventsAPI,
  EVENT_PUBLISHER_UNAVAILABLE_CODE,
  EventPublisherUnavailableError,
} from './events.js';
export { createInvokeAPI, createNoopInvokeAPI, readBillingContextFromInvokeOptions } from './invoke.js';
export { createWorkflowsAPI, createNoopWorkflowsAPI } from './workflows.js';
export { createJobsAPI, createNoopJobsAPI } from './jobs.js';
export { createCronAPI, createNoopCronAPI } from './cron.js';
export { createEnvironmentAPI, createNoopEnvironmentAPI } from './environment.js';
export { createWorkspaceAPI, createNoopWorkspaceAPI } from './workspace.js';
export { createSnapshotAPI, createNoopSnapshotAPI } from './snapshot.js';
export { emitTargetExecutionAudit } from './target-audit.js';
export type {
  CreateEventsAPIOptions,
  DomainEventPublisherFn,
  EventEmitterFn,
} from './events.js';
export type { PluginInvokerFn, InvokeOptionsWithBilling } from './invoke.js';

export interface CreatePluginAPIOptions {
  pluginId: string;
  handlerId?: string;
  tenantId?: string;
  projectId?: string;
  userId?: string;
  scope?: ExecutionScope;
  billing?: BillingContext;
  alreadyScopedCache?: boolean;
  cwd: string;
  outdir: string;
  permissions: PermissionSpec;
  processExecutor?: IProcessExecutor;
  processIdentity?: ProcessExecutionIdentity;
  signal?: AbortSignal;
  cache: CacheAdapter;
  eventEmitter?: EventEmitterFn;
  domainEventPublisher?: DomainEventPublisherFn;
  pluginInvoker?: PluginInvokerFn;
  workflowEngine?: IWorkflowEngine;
  /**
   * Workflow Service base URL for Jobs/Cron HTTP APIs
   * @example "http://localhost:3000"
   */
  workflowServiceUrl?: string;
  /**
   * Environment manager facade for long-lived environment lifecycle operations.
   */
  environmentManager?: {
    createEnvironment(request: EnvironmentCreateRequest): Promise<EnvironmentInfo>;
    getEnvironmentStatus(environmentId: string): Promise<EnvironmentStatusInfo>;
    destroyEnvironment(environmentId: string, reason?: string): Promise<void>;
    renewEnvironmentLease(environmentId: string, ttlMs: number): Promise<EnvironmentLeaseInfo>;
  };
  /**
   * Workspace manager facade for workspace lifecycle operations.
   */
  workspaceManager?: {
    materializeWorkspace(request: WorkspaceMaterializeRequest): Promise<WorkspaceInfo>;
    attachWorkspace(request: WorkspaceAttachRequest): Promise<WorkspaceAttachmentInfo>;
    releaseWorkspace(workspaceId: string, environmentId?: string): Promise<void>;
    getWorkspaceStatus(workspaceId: string): Promise<WorkspaceStatusInfo>;
  };
  /**
   * Snapshot manager facade for snapshot lifecycle operations.
   */
  snapshotManager?: {
    captureSnapshot(request: SnapshotCaptureRequest): Promise<SnapshotInfo>;
    restoreSnapshot(request: SnapshotRestoreRequest): Promise<SnapshotRestoreInfo>;
    getSnapshotStatus(snapshotId: string): Promise<SnapshotStatusInfo>;
    deleteSnapshot(snapshotId: string): Promise<void>;
    garbageCollectSnapshots(request?: SnapshotGarbageCollectRequest): Promise<SnapshotGarbageCollectInfo>;
  };
  analytics?: {
    track(event: string, properties?: Record<string, unknown>): Promise<void>;
  };
  eventBus?: {
    publish<T>(topic: string, event: T): Promise<void>;
  };
  logger?: {
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
  cleanupStack: Array<CleanupFn>;
  waitUntilPromises?: Array<Promise<unknown>>;
}

/**
 * Create the complete PluginAPI
 */
export function createPluginAPI(options: CreatePluginAPIOptions): PluginAPI {
  const {
    pluginId,
    handlerId,
    tenantId,
    projectId,
    userId,
    scope,
    billing,
    alreadyScopedCache,
    cwd,
    outdir,
    permissions,
    processExecutor,
    processIdentity,
    signal,
    cache,
    eventEmitter,
    domainEventPublisher,
    pluginInvoker,
    workflowEngine,
    workflowServiceUrl,
    environmentManager,
    workspaceManager,
    snapshotManager,
    analytics,
    eventBus,
    logger,
    cleanupStack,
    waitUntilPromises,
  } = options;

  return {
    lifecycle: createLifecycleAPI(cleanupStack, waitUntilPromises),
    state: createStateAPI({ pluginId, tenantId, projectId, userId, scope, alreadyScopedCache, cache }),
    artifacts: createArtifactsAPI({ outdir }),
    shell: createShellAPI({ permissions, pluginId, cwd, processExecutor, processIdentity, signal }),
    events: eventEmitter || domainEventPublisher
      ? createEventsAPI({
          pluginId,
          emitter: eventEmitter ?? (async () => {}),
          domainPublisher: domainEventPublisher,
        })
      : createNoopEventsAPI(),
    invoke: pluginInvoker
      ? createInvokeAPI({
          permissions,
          pluginId,
          invoker: pluginInvoker,
          billing,
          auditTargetExecution: async ({ method, target, targetPluginId }) => {
            await emitTargetExecutionAudit(
              {
                analytics,
                eventBus,
                logger,
              },
              {
                method,
                sourcePluginId: pluginId,
                sourceHandlerId: handlerId,
                tenantId,
                target,
                targetPluginId,
              }
            );
          },
        })
      : createNoopInvokeAPI(pluginId),
    workflows: workflowEngine
      ? createWorkflowsAPI({
          tenantId,
          engine: workflowEngine,
          permissions,
          auditTargetExecution: async ({ method, target, workflowId }) => {
            await emitTargetExecutionAudit(
              {
                analytics,
                eventBus,
                logger,
              },
              {
                method,
                sourcePluginId: pluginId,
                sourceHandlerId: handlerId,
                tenantId,
                target,
                workflowId,
              }
            );
          },
        })
      : createNoopWorkflowsAPI(),
    jobs: workflowServiceUrl
      ? createJobsAPI({ tenantId, workflowServiceUrl, permissions })
      : createNoopJobsAPI(),
    cron: workflowServiceUrl
      ? createCronAPI({ tenantId, workflowServiceUrl, permissions })
      : createNoopCronAPI(),
    environment: environmentManager
      ? createEnvironmentAPI({ permissions, manager: environmentManager })
      : createNoopEnvironmentAPI(),
    workspace: workspaceManager
      ? createWorkspaceAPI({ permissions, manager: workspaceManager })
      : createNoopWorkspaceAPI(),
    snapshot: snapshotManager
      ? createSnapshotAPI({ permissions, manager: snapshotManager })
      : createNoopSnapshotAPI(),
  };
}
