import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { createErrorEnvelope, ErrorEnvelopeError, type EnvironmentExecutionPolicy } from '@kb-labs/core-platform';
import path from 'node:path';
import { selectPermittedEnvironment } from '@kb-labs/plugin-runtime';

export type ContainerExecutionSpec = EnvironmentExecutionPolicy;

export interface ContainerExecutionInputs {
  environment: Readonly<Record<string, string | undefined>>;
}

function staticMountPrefix(pattern: string): string {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.includes('\0')) {
    throw new Error(`Disallowed container mount pattern: ${String(pattern)}`);
  }
  const normalized = pattern.replaceAll('\\', '/');
  const segments = normalized.split('/');
  const globSegment = segments.findIndex((segment) => segment.includes('*') || segment.includes('?'));
  const prefixSegments = globSegment < 0 ? segments : segments.slice(0, globSegment);
  const rawPrefix = prefixSegments.join('/');
  const candidate = rawPrefix.length === 0
    ? (normalized.startsWith('/') ? '/' : '.')
    : path.posix.normalize(rawPrefix);

  if (candidate.startsWith('/')) {
    if (candidate !== '/workspace' && !candidate.startsWith('/workspace/')) {
      throw new Error(`Disallowed container mount outside /workspace: ${pattern}`);
    }
    return candidate;
  }

  if (candidate === '..' || candidate.startsWith('../') || candidate.split('/').includes('..')) {
    throw new Error(`Disallowed container mount traversal: ${pattern}`);
  }
  return candidate;
}

export function assertContainerNetworkPermissionsSupported(permissions: PermissionSpec): void {
  const network = permissions.network;
  if (!(network?.fetch?.length || network?.tcp?.connect?.length || network?.ws?.connect?.length)) {
    return;
  }

  throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_CONTAINER_NETWORK_UNSUPPORTED'));
}

/** Project the manifest grants into the data consumed by an environment adapter. */
export function createContainerExecutionSpec(
  permissions: PermissionSpec,
  inputs: ContainerExecutionInputs,
): ContainerExecutionSpec {
  const read = new Set(permissions.fs?.read ?? []);
  const write = new Set(permissions.fs?.write ?? []);
  const paths = new Set([...read, ...write].map(staticMountPrefix));
  const writablePrefixes = new Set([...write].map(staticMountPrefix));

  return {
    mounts: [...paths].sort().map((path) => ({
      path,
      access: writablePrefixes.has(path) ? 'read-write' : 'read-only',
    })),
    environment: selectPermittedEnvironment(permissions, inputs.environment),
  };
}
