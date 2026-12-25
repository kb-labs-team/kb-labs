import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { createErrorEnvelope, ErrorEnvelopeError, type EnvironmentExecutionPolicy } from '@kb-labs/core-platform';
import path from 'node:path';
import { selectPermittedEnvironment } from '@kb-labs/plugin-runtime';

export type ContainerExecutionSpec = EnvironmentExecutionPolicy;

export interface ContainerExecutionInputs {
  environment: Readonly<Record<string, string | undefined>>;
}

function hasGlobMeta(segment: string): boolean {
  return segment.includes('*') || segment.includes('?');
}

function staticMountPrefix(pattern: string): string {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.includes('\0')) {
    throw new Error(`Disallowed container mount pattern: ${String(pattern)}`);
  }
  const normalized = pattern.replaceAll('\\', '/');
  const rawSegments = normalized.split('/');
  if (rawSegments.includes('..')) {
    throw new Error(`Disallowed container mount traversal: ${pattern}`);
  }

  const trimmed = normalized.replace(/\/+$/, '');
  if (
    trimmed === '.'
    || trimmed === '**'
    || trimmed === '**/*'
    || trimmed === './**'
    || trimmed === './**/*'
  ) {
    return '.';
  }
  if (
    trimmed === '/workspace'
    || trimmed === '/workspace/**'
    || trimmed === '/workspace/**/*'
  ) {
    return '/workspace';
  }

  const isAbsolute = normalized.startsWith('/');
  if (isAbsolute && !normalized.startsWith('/workspace/')) {
    throw new Error(`Disallowed container mount outside /workspace: ${pattern}`);
  }

  const subSegments = isAbsolute
    ? normalized.slice('/workspace/'.length).split('/')
    : rawSegments;
  const canonicalSegments = subSegments.filter((segment) => segment.length > 0 && segment !== '.');
  if (canonicalSegments.length > 0 && hasGlobMeta(canonicalSegments[0]!)) {
    throw new Error(`Disallowed unrepresentable root wildcard container mount: ${pattern}`);
  }
  const globIndex = canonicalSegments.findIndex(hasGlobMeta);
  const prefixSegments = globIndex < 0 ? canonicalSegments : canonicalSegments.slice(0, globIndex);

  if (isAbsolute) {
    const candidate = prefixSegments.length === 0
      ? '/workspace'
      : path.posix.normalize(`/workspace/${prefixSegments.join('/')}`);
    if (candidate !== '/workspace' && !candidate.startsWith('/workspace/')) {
      throw new Error(`Disallowed container mount outside /workspace: ${pattern}`);
    }
    return candidate;
  }

  const rawPrefix = prefixSegments.join('/');
  const candidate = rawPrefix.length === 0 ? '.' : path.posix.normalize(rawPrefix);

  if (candidate === '..' || candidate.startsWith('../') || candidate.split('/').includes('..')) {
    throw new Error(`Disallowed container mount traversal: ${pattern}`);
  }
  return candidate;
}

function hasExplicitGrant(prefixes: ReadonlySet<string>, subpath: string): boolean {
  const abs = `/workspace/${subpath}`;
  for (const prefix of prefixes) {
    if (prefix === subpath || prefix === abs) {
      return true;
    }
  }
  return false;
}

function normalizeRelativePrefix(prefix: string): string {
  if (prefix === '/workspace') {
    return '.';
  }
  if (prefix.startsWith('/workspace/')) {
    return prefix.slice('/workspace/'.length);
  }
  return prefix;
}

function grantsGitSubtree(writablePrefixes: ReadonlySet<string>): boolean {
  for (const prefix of writablePrefixes) {
    const rel = normalizeRelativePrefix(prefix);
    if (rel === '.git' || rel.startsWith('.git/')) {
      return true;
    }
  }
  return false;
}

function computeProtectedPaths(writablePrefixes: ReadonlySet<string>): string[] {
  if (!writablePrefixes.has('.') && !writablePrefixes.has('/workspace')) {
    return grantsGitSubtree(writablePrefixes) ? ['.git/config', '.git/hooks'] : [];
  }
  const protectedPaths: string[] = [];
  if (!hasExplicitGrant(writablePrefixes, '.git')) {
    protectedPaths.push('.git');
  }
  protectedPaths.push('.git/config', '.git/hooks');
  if (!hasExplicitGrant(writablePrefixes, '.kb')) {
    protectedPaths.push('.kb');
  }
  return protectedPaths;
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
  const protectedPaths = computeProtectedPaths(writablePrefixes);

  return {
    mounts: [...paths].sort().map((mountPath) => ({
      path: mountPath,
      access: writablePrefixes.has(mountPath) ? 'read-write' : 'read-only',
    })),
    environment: selectPermittedEnvironment(permissions, inputs.environment),
    ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
  };
}
