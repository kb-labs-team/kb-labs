/**
 * Local zero-dependency wire contracts mirroring `@kb-labs/gateway-contracts`
 * host-log schemas so `@kb-labs/host-agent-app` stays free of a gateway-contracts dep.
 */

export type HostLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type LogExportPolicy = 'local-only' | 'remote-allowed';

export type HostLifecycleEventCode =
  | 'host-agent.starting'
  | 'host-agent.token_ready'
  | 'host-agent.connected'
  | 'host-agent.hardware_passport'
  | 'host-agent.disconnected'
  | 'host-agent.draining'
  | 'host-agent.lease_claimed'
  | 'host-agent.lease_renew_failed'
  | 'host-agent.lease_fenced'
  | 'host-agent.lease_complete_failed'
  | 'host-agent.runtime_health'
  | 'host-agent.stopping'
  | 'host-agent.stopped';

export interface HostLifecycleParams {
  httpStatus?: number;
  reasonCode?: string;
  droppedCount?: number;
  queueSize?: number;
  queueBytes?: number;
  cpuCores?: number;
  ramMb?: number;
  diskGb?: number;
  hasGpu?: boolean;
  runtimeEngine?: 'docker' | 'podman' | 'containerd' | 'none' | 'unknown';
  epoch?: number;
  attemptCount?: number;
  connected?: boolean;
  reconnecting?: boolean;
  uptimeMs?: number;
}

export type ExecutionLogAttemptProof =
  | {
      mode: 'lease';
      executionId: string;
      leaseId: string;
      epoch: number;
    }
  | {
      mode: 'ws-dispatch';
      executionId: string;
      dispatchAttemptId: string;
    };

export interface HostLifecycleLogEntry {
  kind: 'lifecycle';
  clientEventId: string;
  timestamp: number;
  level: HostLogLevel;
  eventCode: HostLifecycleEventCode;
  params?: HostLifecycleParams;
}

export interface HostExecutionLogEntry {
  kind: 'execution';
  clientEventId: string;
  timestamp: number;
  level: HostLogLevel;
  message: string;
  attempt: ExecutionLogAttemptProof;
  component?: string;
  operation?: string;
  stream?: 'stdout' | 'stderr';
  reasonCode?: string;
  workspaceMode?: 'sticky' | 'clean-ref' | 'none';
  workspaceRevision?: string;
  executionIsolation?: 'container' | 'subprocess' | 'in-process';
  pluginMeta?: Record<string, unknown>;
}

export type HostLogIngestEntry = HostLifecycleLogEntry | HostExecutionLogEntry;

export const HOST_LOG_INGEST_MAX_BODY_BYTES = 256 * 1024;
export const HOST_LOG_INGEST_MAX_RECORD_BYTES = 16 * 1024;
