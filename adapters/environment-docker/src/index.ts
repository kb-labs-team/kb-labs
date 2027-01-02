/**
 * @module @kb-labs/adapters-environment-docker
 * Docker CLI adapter implementing IEnvironmentProvider.
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { resolve, dirname, basename, relative, isAbsolute, sep, posix as posixPath } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { EnvironmentProvisioningError, EnvironmentTeardownError } from '@kb-labs/sdk/adapters';
import type {
  IEnvironmentProvider,
  CreateEnvironmentRequest,
  ReserveEnvironmentRequest,
  ReservedEnvironment,
  StartEnvironmentRequest,
  EnvironmentDescriptor,
  EnvironmentStatusResult,
  EnvironmentLease,
  EnvironmentProviderCapabilities,
  EnvironmentStatus,
  EnvironmentExecutionStream,
} from '@kb-labs/sdk/adapters';

export { manifest } from './manifest.js';

const execFileAsync = promisify(execFile);
const CONTAINER_TEARDOWN_TIMEOUT_MS = 5_000;
const CONTAINER_TEARDOWN_POLL_MS = 100;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_DIAGNOSTICS_BYTES = 64 * 1024;

const BLOCKED_DOCKER_ENV_EXACT = new Set([
  // Platform secrets
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_INTERNAL_SECRET',
  'KB_PLATFORM_SOCKET_TOKEN',
  'KB_PLATFORM_SOCKET_PATH',
  'KB_AUTH_SECRET',
  'KB_PROJECT_RUNTIME_TOKEN',
  'KB_RUNTIME_TOKEN',
  'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
  // Dynamic-loader / shell / Node injection variables
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
]);

function isBlockedDockerEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    BLOCKED_DOCKER_ENV_EXACT.has(upper) ||
    upper.startsWith('SOPS_AGE_KEY') ||
    upper.endsWith('_INTERNAL_SECRET')
  );
}

const SENSITIVE_HOST_MOUNT_ROOTS = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/var/run',
  '/private/var/run',
  '/run',
] as const;

const SENSITIVE_PATH_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.docker',
  '.colima',
  '.orbstack',
  '.aws',
  '.kube',
  '.env',
  '.npmrc',
  '.netrc',
  '.git-credentials',
]);

interface WorkspaceContext {
  cwd?: string;
}

export type DockerExec = (args: string[]) => Promise<string>;

interface AttachedContainer {
  containerId: string;
  process: ChildProcessWithoutNullStreams;
  readable: PassThrough;
  diagnostics: PassThrough;
  completion: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  ready: Promise<void>;
}

class DockerRunExitedBeforeCreation extends Error {
  constructor(
    readonly code: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly diagnostics: string,
  ) {
    super(`Docker run exited before creating a container (code ${code ?? 'null'}, signal ${signal ?? 'none'})`);
  }
}

/**
 * Docker provider configuration.
 */
export interface DockerEnvironmentAdapterConfig {
  dockerBinary?: string;
  defaultImage?: string;
  autoRemove?: boolean;
  defaultTtlMs?: number;
  mountWorkspace?: boolean;
  workspaceMountPath?: string;
  workspace?: WorkspaceContext;
  /**
   * Optional command executor override (primarily for tests).
   * Receives argv for docker binary and must resolve stdout.
   */
  execDocker?: DockerExec;
  /**
   * Command to run inside the container to start the runtime server.
   * E.g. ['node', '/app/dist/cli.cjs']
   */
  runtimeCommand?: string[];
  /**
   * Extra host mappings passed as --add-host flags.
   * E.g. ['host.docker.internal:host-gateway'] for Linux dev environments
   * where host.docker.internal is not automatically available.
   */
  extraHosts?: string[];
  /** Optional container memory limit (default: '512m'). */
  memoryLimit?: string;
  /** Optional container memory+swap limit (default: matches memoryLimit). */
  memorySwapLimit?: string;
  /** Optional container CPU limit (default: '1'). */
  cpuLimit?: string;
  /** Optional container PID limit (default: 256). */
  pidsLimit?: number;
  /** Optional /tmp tmpfs mount spec (default: '/tmp:rw,noexec,nosuid,nodev,size=64m'). */
  tmpfsSpec?: string;
  /** Optional ulimit nofile spec (default: 'nofile=1024:1024'). */
  ulimitNofile?: string;
  /** Optional container user/group spec (default: '10001:10001'). */
  user?: string;
  /** Optional startup readiness timeout in milliseconds (default: 30000). */
  startupTimeoutMs?: number;
}

/**
 * Docker CLI implementation of IEnvironmentProvider.
 */
export class DockerEnvironmentAdapter implements IEnvironmentProvider {
  private readonly dockerBinary: string;
  private readonly defaultImage: string;
  private readonly autoRemove: boolean;
  private readonly defaultTtlMs: number;
  private readonly mountWorkspace: boolean;
  private readonly workspaceMountPath: string;
  private readonly workspaceCwd?: string;
  private readonly dockerExec: DockerExec;
  private readonly runtimeCommand?: string[];
  private readonly extraHosts: string[];
  private readonly startupTimeoutMs: number;

  // reserved environments pending start(): environmentId → reservation metadata
  private readonly reserved = new Map<string, { runId: string; ttlMs: number; createdAt: Date }>();
  // active environments: environmentId → Docker containerId (for getStatus/destroy lookup)
  private readonly active = new Map<string, AttachedContainer>();

  constructor(private readonly config: DockerEnvironmentAdapterConfig = {}) {
    this.dockerBinary = config.dockerBinary ?? 'docker';
    this.defaultImage = config.defaultImage ?? 'node:20-alpine';
    this.autoRemove = config.autoRemove ?? true;
    this.defaultTtlMs = config.defaultTtlMs ?? 60 * 60 * 1000;
    this.mountWorkspace = config.mountWorkspace ?? true;
    this.workspaceMountPath = config.workspaceMountPath ?? '/workspace';
    this.workspaceCwd = config.workspace?.cwd;
    this.dockerExec = config.execDocker ?? this.defaultExecDocker.bind(this);
    this.runtimeCommand = config.runtimeCommand;
    this.extraHosts = (config.extraHosts ?? []).map((host) => {
      if (!host || host.startsWith('-') || /[\0\r\n]/.test(host)) {
        throw new Error(`Disallowed Docker extraHosts entry: ${host}`);
      }
      return host;
    });
    this.startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  }

  private pruneExpiredReservations(now = Date.now()): void {
    for (const [id, reservation] of this.reserved) {
      if (reservation.createdAt.getTime() + reservation.ttlMs <= now) {
        this.reserved.delete(id);
      }
    }
  }

  /**
   * Phase 1: Reserve an environmentId without starting the container.
   * The adapter generates a stable runtimeHostId used as environmentId.
   * When gateway config is present, this id will be used for JWT and RUNTIME_HOST_ID.
   */
  async reserve(request: ReserveEnvironmentRequest): Promise<ReservedEnvironment> {
    this.pruneExpiredReservations();
    const runId = request.runId ?? randomUUID();
    const environmentId = `runtime-${runId}`;
    const ttlMs = request.ttlMs ?? this.defaultTtlMs;

    this.reserved.set(environmentId, { runId, ttlMs, createdAt: new Date() });

    return { environmentId };
  }

  /**
   * Phase 2: Start the container for a previously reserved environmentId.
   * Keeps Docker's attached stdio streams available for execution control and platform RPC.
   */
  async start(environmentId: string, request: StartEnvironmentRequest): Promise<EnvironmentDescriptor> {
    this.pruneExpiredReservations();
    const reservation = this.reserved.get(environmentId);
    if (!reservation) {
      throw new Error(`No reservation found for environmentId: ${environmentId}. Call reserve() first.`);
    }
    this.reserved.delete(environmentId);

    const { runId, ttlMs } = reservation;
    const image = request.image ?? this.defaultImage;
    this.assertSafePositionalArg(image, 'image');
    const containerName = this.buildContainerName(runId);
    const args = ['run', '-i'];
    if (this.autoRemove) {
      args.push('--rm');
    }

    args.push('--name', containerName);
    args.push('--label', `kb.run_id=${this.sanitizeLabelValue(runId)}`);
    args.push('--label', `kb.environment_id=${this.sanitizeLabelValue(environmentId)}`);

    args.push('--network=none');
    this.appendHardenedRuntimeFlags(args);

    for (const host of this.extraHosts) {
      args.push('--add-host', host);
    }

    for (const [key, value] of Object.entries(request.executionPolicy.environment)) {
      if (isBlockedDockerEnvKey(key)) {
        continue;
      }
      args.push('-e', `${key}=${value}`);
    }
    const workspacePath = request.workspacePath;
    const isRootMount = (mountPath: string): boolean =>
      mountPath === '.' || mountPath === './' || mountPath === this.workspaceMountPath;
    const rootMounts = request.executionPolicy.mounts.filter((mount) => isRootMount(mount.path));
    const subMounts = request.executionPolicy.mounts.filter((mount) => !isRootMount(mount.path));

    const targetAccess = new Map<string, 'read-only' | 'read-write'>();
    const recordMountTarget = (target: string, access: 'read-only' | 'read-write'): void => {
      const existing = targetAccess.get(target);
      if (existing && existing !== access) {
        throw new Error(`Conflicting container mount access for target: ${target}`);
      }
      targetAccess.set(target, access);
    };

    const resolveMountTarget = (mountPath: string): { source: string; normalizedTarget: string } => {
      if (mountPath.includes('\0') || mountPath.includes(',')) {
        throw new Error(`Disallowed host bind-mount path: ${mountPath}`);
      }
      const isContainerWorkspacePath =
        mountPath === this.workspaceMountPath ||
        mountPath.startsWith(`${this.workspaceMountPath}/`);
      const relativeSubpath = isContainerWorkspacePath
        ? mountPath.slice(this.workspaceMountPath.length).replace(/^\/+/, '')
        : mountPath;
      const rawSource = !isContainerWorkspacePath && mountPath.startsWith('/')
        ? mountPath
        : resolve(workspacePath, relativeSubpath || '.');
      this.assertSafeHostMount(rawSource, mountPath, workspacePath);
      const source = this.canonicalizeHostPath(rawSource);
      const normalizedTarget = (isContainerWorkspacePath || mountPath.startsWith('/')
        ? posixPath.normalize(mountPath)
        : posixPath.normalize(posixPath.join(this.workspaceMountPath, mountPath))).replace(/\/+$/, '') || '/';
      if (
        normalizedTarget.includes('\0') ||
        normalizedTarget.includes(',') ||
        (normalizedTarget !== this.workspaceMountPath &&
          !normalizedTarget.startsWith(`${this.workspaceMountPath}/`))
      ) {
        throw new Error(`Disallowed container mount target path: ${mountPath}`);
      }
      return { source, normalizedTarget };
    };

    const emittedRootTargets = new Set<string>();
    const appendMount = (mountPath: string, access: 'read-only' | 'read-write'): void => {
      const { source, normalizedTarget } = resolveMountTarget(mountPath);
      recordMountTarget(normalizedTarget, access);
      if (emittedRootTargets.has(normalizedTarget)) {
        return;
      }
      emittedRootTargets.add(normalizedTarget);
      args.push('--mount', `type=bind,source=${source},target=${normalizedTarget}${access === 'read-only' ? ',readonly' : ''}`);
    };

    for (const mount of rootMounts) {
      appendMount(mount.path, mount.access);
    }

    const preparedSubMounts = subMounts.map((mount) => ({
      mount,
      ...resolveMountTarget(mount.path),
    }));

    const hasWritableRoot = rootMounts.some((mount) => mount.access === 'read-write');
    const gitTarget = posixPath.normalize(posixPath.join(this.workspaceMountPath, '.git')).replace(/\/+$/, '');
    const hasWritableGitSubMount = preparedSubMounts.some(
      ({ mount, normalizedTarget }) =>
        mount.access === 'read-write'
        && (normalizedTarget === gitTarget || normalizedTarget.startsWith(`${gitTarget}/`)),
    );
    const mountedReadOnlyTargets = new Set<string>();
    let gitEntryKind: 'none' | 'file' | 'directory' | 'other' = 'none';

    if (hasWritableRoot || hasWritableGitSubMount) {
      const rawGitPath = resolve(workspacePath, '.git');
      try {
        const gitStat = lstatSync(rawGitPath);
        if (gitStat.isFile()) {
          gitEntryKind = 'file';
          if (hasWritableGitSubMount) {
            throw new Error(`Conflicting container mount access for target: ${gitTarget}`);
          }
          this.assertSafeHostMount(rawGitPath, '.git', workspacePath);
          const canonicalGitPath = this.canonicalizeHostPath(rawGitPath);
          recordMountTarget(gitTarget, 'read-only');
          mountedReadOnlyTargets.add(gitTarget);
          args.push('--mount', `type=bind,source=${canonicalGitPath},target=${gitTarget},readonly`);
        } else if (gitStat.isDirectory()) {
          gitEntryKind = 'directory';
        } else {
          gitEntryKind = 'other';
        }
      } catch (error) {
        if (
          typeof error === 'object'
          && error !== null
          && 'code' in error
          && error.code === 'ENOENT'
        ) {
          if (hasWritableGitSubMount) {
            throw new Error(
              'Disallowed container mount: protected path .git is absent inside writable workspace root',
            );
          }
        } else {
          throw error;
        }
      }
    }

    const protectedPaths = request.executionPolicy.protectedPaths ?? [];
    const gitDirMountedReadOnly =
      targetAccess.get(gitTarget) === 'read-only'
      || protectedPaths.some((p) => p.replaceAll('\\', '/').replace(/\/+$/, '') === '.git')
      || preparedSubMounts.some(
        ({ mount, normalizedTarget }) => normalizedTarget === gitTarget && mount.access === 'read-only',
      );

    // Emit all non-root mounts (subMounts and protectedPaths) ordered by target depth
    // ascending so parent mounts (e.g. writable /workspace/.git or readonly /workspace/.kb)
    // always precede narrower child overlays (e.g. /workspace/.git/hooks,readonly or /workspace/.kb/commit).
    const pendingMounts: Array<{
      source: string;
      target: string;
      access: 'read-only' | 'read-write';
      depth: number;
      priority: number;
      order: number;
    }> = [];
    let nextMountOrder = 0;

    for (const { mount, source, normalizedTarget } of preparedSubMounts) {
      recordMountTarget(normalizedTarget, mount.access);
      pendingMounts.push({
        source,
        target: normalizedTarget,
        access: mount.access,
        depth: normalizedTarget.split('/').length,
        priority: 1,
        order: nextMountOrder++,
      });
    }

    for (const protectedSubpath of protectedPaths) {
      const normalizedSub = protectedSubpath.replaceAll('\\', '/');
      if (
        !normalizedSub ||
        normalizedSub.includes('\0') ||
        normalizedSub.includes(',') ||
        normalizedSub.startsWith('/') ||
        normalizedSub.split('/').includes('..')
      ) {
        throw new Error(`Disallowed host bind-mount path: ${protectedSubpath}`);
      }
      const protectedTarget = posixPath.normalize(posixPath.join(this.workspaceMountPath, normalizedSub)).replace(/\/+$/, '');
      if (
        protectedTarget.includes('\0') ||
        protectedTarget.includes(',') ||
        !protectedTarget.startsWith(`${this.workspaceMountPath}/`)
      ) {
        throw new Error(`Disallowed container mount target path: ${protectedSubpath}`);
      }
      recordMountTarget(protectedTarget, 'read-only');
      if (mountedReadOnlyTargets.has(protectedTarget)) {
        continue;
      }
      if (gitEntryKind === 'file' && protectedTarget.startsWith(`${gitTarget}/`)) {
        continue;
      }
      const rawProtectedSource = resolve(workspacePath, normalizedSub);
      const protectedSource = this.resolveProtectedHostSource(rawProtectedSource, protectedSubpath, workspacePath);
      if (!protectedSource) {
        const trimmedSub = normalizedSub.replace(/\/+$/, '');
        if (hasWritableRoot && (trimmedSub === '.git' || trimmedSub === '.kb')) {
          throw new Error(
            `Disallowed container mount: protected path ${normalizedSub} is absent inside writable workspace root`,
          );
        }
        if (
          (hasWritableRoot || hasWritableGitSubMount)
          && gitEntryKind === 'directory'
          && !gitDirMountedReadOnly
          && (trimmedSub === '.git/config' || trimmedSub === '.git/hooks')
        ) {
          throw new Error(
            `Disallowed container mount: protected path ${normalizedSub} is absent inside writable git directory`,
          );
        }
        continue;
      }
      mountedReadOnlyTargets.add(protectedTarget);
      pendingMounts.push({
        source: protectedSource,
        target: protectedTarget,
        access: 'read-only',
        depth: protectedTarget.split('/').length,
        priority: 0,
        order: nextMountOrder++,
      });
    }

    const canonicalWorkspace = this.canonicalizeHostPath(workspacePath);
    const protectedHostPaths = new Set<string>();
    protectedHostPaths.add(this.canonicalizeHostPath(resolve(workspacePath, '.git')));
    protectedHostPaths.add(this.canonicalizeHostPath(resolve(canonicalWorkspace, '.git')));
    for (const protectedSubpath of protectedPaths) {
      const trimmedSub = protectedSubpath.replaceAll('\\', '/').replace(/\/+$/, '');
      protectedHostPaths.add(this.canonicalizeHostPath(resolve(workspacePath, trimmedSub)));
      protectedHostPaths.add(this.canonicalizeHostPath(resolve(canonicalWorkspace, trimmedSub)));
    }

    const isSameOrInside = (candidate: string, parent: string): boolean => {
      const rel = relative(parent, candidate);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };

    for (const { mount, source, normalizedTarget } of preparedSubMounts) {
      if (mount.access !== 'read-write') {
        continue;
      }
      const expectedSubRel = posixPath.relative(this.workspaceMountPath, normalizedTarget);
      const expectedHostPath = resolve(canonicalWorkspace, expectedSubRel);
      const redirected = source !== expectedHostPath;
      const isDirectGitDirMount = !redirected && normalizedTarget === gitTarget;
      for (const protectedHostPath of protectedHostPaths) {
        const isAncestorOfProtected = isSameOrInside(protectedHostPath, source);
        const overlapsProtected = isAncestorOfProtected || isSameOrInside(source, protectedHostPath);
        if (redirected && overlapsProtected) {
          throw new Error(
            `Disallowed container mount: writable mount ${mount.path} aliases protected path`,
          );
        }
        if (normalizedTarget !== this.workspaceMountPath && !isDirectGitDirMount && isAncestorOfProtected) {
          throw new Error(
            `Disallowed container mount: writable mount ${mount.path} aliases protected path`,
          );
        }
      }
    }

    pendingMounts.sort((a, b) => a.depth - b.depth || a.priority - b.priority || a.order - b.order);
    const emittedTargets = new Set<string>();
    for (const entry of pendingMounts) {
      if (emittedTargets.has(entry.target)) {
        continue;
      }
      emittedTargets.add(entry.target);
      args.push(
        '--mount',
        `type=bind,source=${entry.source},target=${entry.target}${entry.access === 'read-only' ? ',readonly' : ''}`,
      );
    }

    const ALLOWED_SYSTEM_MOUNT_TARGETS = new Set(['/kb-runtime', '/kb-plugin', '/kb-platform']);
    for (const sysMount of request.systemMounts ?? []) {
      if (
        !sysMount.source ||
        sysMount.source.includes('\0') ||
        sysMount.source.includes(',') ||
        !sysMount.target ||
        sysMount.target.includes('\0') ||
        sysMount.target.includes(',')
      ) {
        throw new Error(`Disallowed system bind-mount: ${sysMount.target}`);
      }
      const normalizedTarget = posixPath.normalize(sysMount.target).replace(/\/+$/, '') || '/';
      if (!ALLOWED_SYSTEM_MOUNT_TARGETS.has(normalizedTarget)) {
        throw new Error(`Disallowed system bind-mount target: ${sysMount.target}`);
      }
      if (emittedTargets.has(normalizedTarget) || targetAccess.has(normalizedTarget)) {
        throw new Error(`Duplicate container mount target: ${normalizedTarget}`);
      }
      this.assertSafeHostMount(sysMount.source, sysMount.source);
      const canonicalSource = realpathSync(sysMount.source);
      const stat = lstatSync(canonicalSource);
      if (!stat.isDirectory()) {
        throw new Error(`System bind-mount source must be an existing directory: ${sysMount.source}`);
      }
      emittedTargets.add(normalizedTarget);
      args.push(
        '--mount',
        `type=bind,source=${canonicalSource},target=${normalizedTarget},readonly`,
      );
    }
    if (request.executionPolicy.mounts.some((mount) => mount.path === '.' || mount.path === './')) {
      args.push('-w', this.workspaceMountPath);
    }

    args.push('--', image);

    const command = this.runtimeCommand;
    if (command && command.length > 0) {
      args.push(...command);
    }

    try {
      await this.execDocker(['info']);
    } catch (error) {
      throw new EnvironmentProvisioningError('daemon-unreachable', image, error);
    }

    try {
      await this.execDocker(['image', 'inspect', image]);
    } catch (inspectError) {
      try {
        await this.execDocker(['pull', image]);
      } catch (error) {
        throw new EnvironmentProvisioningError(
          'image-unavailable',
          image,
          new AggregateError([inspectError, error], `Unable to inspect or pull container image ${image}`),
        );
      }
    }

    let attached: AttachedContainer;
    try {
      attached = await this.spawnContainer(args, containerName);
    } catch (error) {
      throw await this.classifyRunFailure(image, error);
    }

    const { containerId } = attached;
    // Register immediately after the Docker client starts. If readiness fails
    // or the caller aborts startup, the provisioning owner can still tear it down.
    this.active.set(environmentId, attached);

    try {
      await attached.ready;
    } catch (error) {
      try {
        await this.destroy(environmentId);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Container failed before becoming ready and teardown also failed');
      }
      throw await this.classifyRunFailure(image, error);
    }

    const now = new Date();
    const lease = this.buildLease(now, ttlMs, runId);

    return {
      environmentId,
      provider: 'docker-cli',
      status: 'ready',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      lease,
      metadata: {
        image,
        containerName,
        containerId,
      },
    };
  }

  /**
   * Single-phase create (legacy / simple use cases without gateway).
   */
  async create(request: CreateEnvironmentRequest): Promise<EnvironmentDescriptor> {
    const image = request.image ?? this.defaultImage;
    this.assertSafePositionalArg(image, 'image');
    const ttlMs = request.ttlMs ?? this.defaultTtlMs;
    const runId = request.runId ?? 'run';

    const containerName = this.buildContainerName(runId);
    const args = ['run', '-d'];

    if (this.autoRemove) {
      args.push('--rm');
    }

    args.push('--name', containerName);
    args.push('--label', `kb.run_id=${this.sanitizeLabelValue(runId)}`);
    if (request.templateId) {
      args.push('--label', `kb.template_id=${this.sanitizeLabelValue(request.templateId)}`);
    }

    args.push('--network=none');
    this.appendHardenedRuntimeFlags(args);

    for (const host of this.extraHosts) {
      args.push('--add-host', host);
    }

    for (const [key, value] of Object.entries(request.env ?? {})) {
      if (isBlockedDockerEnvKey(key)) {
        continue;
      }
      args.push('-e', `${key}=${value}`);
    }

    const workspacePath = request.workspacePath ?? this.workspaceCwd;
    if (workspacePath && this.mountWorkspace) {
      this.assertSafeHostMount(workspacePath, workspacePath);
      if (workspacePath.includes(':') && !/^[A-Za-z]:[\\/]/.test(workspacePath)) {
        throw new Error(`Disallowed host bind-mount path: ${workspacePath}`);
      }
      args.push('-v', `${workspacePath}:${this.workspaceMountPath}`);
      args.push('-w', this.workspaceMountPath);
    }

    args.push('--', image);

    if (request.command && request.command.length > 0) {
      args.push(...request.command);
    } else if (this.runtimeCommand && this.runtimeCommand.length > 0) {
      args.push(...this.runtimeCommand);
    }

    const containerId = (await this.execDocker(args)).trim();

    const now = new Date();
    const lease = this.buildLease(now, ttlMs, runId);

    return {
      environmentId: containerId,
      provider: 'docker-cli',
      status: 'ready',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      lease,
      metadata: {
        image,
        containerName,
        templateId: request.templateId,
      },
    };
  }

  async getStatus(environmentId: string): Promise<EnvironmentStatusResult> {
    const now = new Date().toISOString();
    // Resolve logical environmentId → actual Docker container ID (from start())
    const dockerRef = this.active.get(environmentId)?.containerId ?? environmentId;
    this.assertSafePositionalArg(dockerRef, 'container reference');

    try {
      const state = (await this.execDocker([
        'inspect',
        '-f',
        '{{.State.Status}}',
        '--',
        dockerRef,
      ])).trim();

      return {
        environmentId,
        status: this.mapDockerStateToStatus(state),
        updatedAt: now,
        reason: state,
      };
    } catch (error) {
      if (this.isMissingContainerError(error)) {
        return {
          environmentId,
          status: 'terminated',
          updatedAt: now,
          reason: 'container_not_found',
        };
      }
      throw error;
    }
  }

  async destroy(environmentId: string): Promise<void> {
    // Clean up any pending reservation
    this.reserved.delete(environmentId);
    // Resolve logical environmentId → actual Docker container ID (from start())
    const active = this.active.get(environmentId);
    const dockerRef = active?.containerId ?? environmentId;
    this.assertSafePositionalArg(dockerRef, 'container reference');

    // First let a cooperative runtime observe EOF, then ask the daemon to
    // force-remove the container. Docker --rm can race this request, so the
    // teardown result is the daemon-observed postcondition, not rm's exit code.
    if (active && active.process.exitCode === null && active.process.signalCode === null) {
      active.process.stdin.end();
    }

    let daemonFailure: unknown;
    try {
      await this.execDocker(['rm', '-f', '--', dockerRef]);
    } catch (error) {
      daemonFailure = error;
    }
    const deadline = Date.now() + CONTAINER_TEARDOWN_TIMEOUT_MS;
    const presenceFilter = active
      ? ['--filter', `label=kb.environment_id=${this.sanitizeLabelValue(environmentId)}`]
      : ['--filter', `id=${this.sanitizeLabelValue(dockerRef)}`];
    let present = true;
    while (Date.now() < deadline) {
      try {
        const containerIds = (await this.execDocker(['ps', '-a', '-q', ...presenceFilter])).trim();
        present = containerIds.length > 0;
        if (!present) { break; }
      } catch (error) {
        daemonFailure = error;
      }
      await new Promise<void>((resolvePoll) => { setTimeout(resolvePoll, CONTAINER_TEARDOWN_POLL_MS); });
    }

    if (present) {
      if (active && active.process.exitCode === null && active.process.signalCode === null) {
        active.process.kill('SIGKILL');
        await active.completion;
      }
      const cause = daemonFailure ?? new Error(`Docker daemon still reports container ${dockerRef}`);
      throw new EnvironmentTeardownError(dockerRef, cause);
    }

    if (active) { await active.completion; }
    this.active.delete(environmentId);
  }

  async dispose(): Promise<void> {
    this.reserved.clear();
    const environmentIds = [...this.active.keys()];
    await Promise.allSettled(environmentIds.map((id) => this.destroy(id)));
  }

  getExecutionStream(environmentId: string): EnvironmentExecutionStream {
    const active = this.active.get(environmentId);
    if (!active) {
      throw new Error(`No attached execution stream exists for environment ${environmentId}`);
    }
    return {
      readable: active.readable,
      writable: active.process.stdin,
      diagnostics: active.diagnostics,
      completion: active.completion,
    };
  }

  async renewLease(environmentId: string, ttlMs: number): Promise<EnvironmentLease> {
    const now = new Date();
    return this.buildLease(now, ttlMs, environmentId);
  }

  getCapabilities(): EnvironmentProviderCapabilities {
    return {
      supportsLeaseRenewal: true,
      supportsExecProbe: false,
      supportsLogs: false,
      supportsSnapshots: false,
      custom: {
        provider: 'docker-cli',
        supportsTwoPhaseProvisioning: true,
      },
    };
  }

  private async execDocker(args: string[]): Promise<string> {
    return this.dockerExec(args);
  }

  private async classifyRunFailure(image: string, error: unknown): Promise<EnvironmentProvisioningError> {
    if (!(error instanceof DockerRunExitedBeforeCreation)) {
      return new EnvironmentProvisioningError('daemon-error', image, error);
    }
    try {
      await this.execDocker(['info']);
    } catch (daemonError) {
      return new EnvironmentProvisioningError(
        'daemon-unreachable',
        image,
        new AggregateError([error, daemonError], error.diagnostics || error.message),
      );
    }
    try {
      await this.execDocker(['image', 'inspect', image]);
    } catch (inspectError) {
      try {
        await this.execDocker(['pull', image]);
      } catch (pullError) {
        return new EnvironmentProvisioningError(
          'image-unavailable',
          image,
          new AggregateError([error, inspectError, pullError], error.diagnostics || error.message),
        );
      }
    }
    return new EnvironmentProvisioningError('daemon-error', image, error);
  }

  private async spawnContainer(args: string[], containerId: string): Promise<AttachedContainer> {
    const child = spawn(this.dockerBinary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    let diagnostics = '';
    let diagnosticsBytes = 0;
    const captureDiagnostics = (chunk: Buffer) => {
      if (diagnosticsBytes >= MAX_DIAGNOSTICS_BYTES) {
        return;
      }
      const remaining = MAX_DIAGNOSTICS_BYTES - diagnosticsBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      diagnostics += slice.toString('utf8');
      diagnosticsBytes += slice.length;
    };
    child.stderr.on('data', captureDiagnostics);
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once('spawn', () => resolveSpawn());
      child.once('error', (err) => {
        child.stderr.off('data', captureDiagnostics);
        rejectSpawn(err);
      });
    });
    const readable = new PassThrough();
    const diagnosticStream = new PassThrough();
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanupReadyListeners = () => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      child.stdout.off('data', onReady);
      child.off('exit', onExit);
      child.stderr.off('data', captureDiagnostics);
    };
    const onReady = () => {
      cleanupReadyListeners();
      if (diagnostics.length > 0) { diagnosticStream.write(diagnostics); }
      child.stderr.pipe(diagnosticStream);
      resolveReady();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanupReadyListeners();
      if (diagnostics.length > 0) { diagnosticStream.write(diagnostics); }
      diagnosticStream.end();
      rejectReady(new DockerRunExitedBeforeCreation(code, signal, diagnostics));
    };
    if (this.startupTimeoutMs > 0) {
      startupTimer = setTimeout(() => {
        cleanupReadyListeners();
        if (diagnostics.length > 0) { diagnosticStream.write(diagnostics); }
        diagnosticStream.end();
        rejectReady(new Error(`Docker container startup timed out after ${this.startupTimeoutMs}ms`));
      }, this.startupTimeoutMs);
    }
    child.stdout.once('data', onReady);
    child.once('exit', onExit);
    child.stdout.pipe(readable);
    return { containerId, process: child, readable, diagnostics: diagnosticStream, completion, ready };
  }

  private redactDockerArgs(args: string[]): string[] {
    const redacted: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      redacted.push(arg);
      if ((arg === '-e' || arg === '--env') && i + 1 < args.length) {
        const next = args[i + 1]!;
        const eqIdx = next.indexOf('=');
        redacted.push(eqIdx >= 0 ? `${next.slice(0, eqIdx)}=[REDACTED]` : next);
        i += 1;
      }
    }
    return redacted;
  }

  private async defaultExecDocker(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.dockerBinary, args, {
        encoding: 'utf8',
        timeout: DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER,
      });
      return stdout;
    } catch (error) {
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
          ? error.stderr.trim()
          : '';
      const rawMessage = error instanceof Error ? error.message : String(error);
      const details = stderr || rawMessage.replace(/^Command failed:[^\n]*/i, 'Command failed: [REDACTED]');
      throw new Error(`Docker command failed: ${this.dockerBinary} ${this.redactDockerArgs(args).join(' ')} :: ${details}`);
    }
  }

  private sanitizeLabelValue(value: string): string {
    return value.replace(/[\r\n\0]/g, '');
  }

  private assertSafePositionalArg(value: string, label: string): void {
    if (!value || value.startsWith('-') || value.includes('\0')) {
      throw new Error(`Disallowed Docker ${label}: ${value}`);
    }
  }

  private appendHardenedRuntimeFlags(args: string[]): void {
    const memory = this.config.memoryLimit ?? '512m';
    const memorySwap = this.config.memorySwapLimit ?? memory;
    const cpus = this.config.cpuLimit ?? '1';
    const pids = this.config.pidsLimit ?? 256;
    const tmpfs = this.config.tmpfsSpec ?? '/tmp:rw,noexec,nosuid,nodev,size=64m';
    const ulimit = this.config.ulimitNofile ?? 'nofile=1024:1024';
    const user = this.config.user ?? '10001:10001';

    const flags = [
      '--read-only',
      `--tmpfs=${tmpfs}`,
      `--memory=${memory}`,
      `--memory-swap=${memorySwap}`,
      `--cpus=${cpus}`,
      `--ulimit=${ulimit}`,
      `--pids-limit=${pids}`,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      `--user=${user}`,
    ];

    for (const flag of flags) {
      const prefix = `${flag.split('=')[0]}=`;
      if (!args.some((arg) => arg === flag || arg.startsWith(prefix))) {
        args.push(flag);
      }
    }
    if (!args.some((arg) => arg === '--network=none' || arg.startsWith('--network='))) {
      args.push('--network=none');
    }
  }

  private canonicalizeHostPath(candidate: string): string {
    let current = resolve(candidate);
    const tail: string[] = [];
    while (true) {
      try {
        const real = realpathSync(current);
        return tail.length > 0 ? resolve(real, ...tail.reverse()) : real;
      } catch {
        const parent = dirname(current);
        if (parent === current) {
          return resolve(candidate);
        }
        tail.push(basename(current));
        current = parent;
      }
    }
  }

  private resolveProtectedHostSource(
    rawProtectedSource: string,
    protectedSubpath: string,
    workspaceRoot: string,
  ): string | undefined {
    this.assertSafeHostMount(rawProtectedSource, protectedSubpath, workspaceRoot);
    let current = rawProtectedSource;
    const visited = new Set<string>();
    for (let hop = 0; hop < 40; hop += 1) {
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if (
          typeof error === 'object'
          && error !== null
          && 'code' in error
          && error.code === 'ENOENT'
        ) {
          if (hop === 0) {
            return undefined;
          }
          // Broken symlink target: fail closed.
          throw new Error(`Disallowed host bind-mount path: ${protectedSubpath}`);
        }
        throw error;
      }
      if (!stat.isSymbolicLink()) {
        return this.canonicalizeHostPath(current);
      }
      if (visited.has(current)) {
        throw new Error(`Disallowed host bind-mount path: ${protectedSubpath}`);
      }
      visited.add(current);
      const linkTarget = readlinkSync(current);
      const next = resolve(dirname(current), linkTarget);
      this.assertSafeHostMount(next, protectedSubpath, workspaceRoot);
      current = next;
    }
    throw new Error(`Disallowed host bind-mount path: ${protectedSubpath}`);
  }

  private assertSafeHostMount(resolvedSource: string, rawMountPath?: string, workspaceRoot?: string): void {
    if (!resolvedSource || resolvedSource.includes('\0') || resolvedSource.includes(',')) {
      throw new Error(`Disallowed host bind-mount path: ${rawMountPath ?? resolvedSource}`);
    }
    if (rawMountPath && (rawMountPath.startsWith('~') || rawMountPath.includes('\0'))) {
      const expanded = rawMountPath === '~'
        ? homedir()
        : rawMountPath.startsWith('~/')
          ? resolve(homedir(), rawMountPath.slice(2))
          : rawMountPath;
      if (this.isSensitiveHostPath(expanded)) {
        throw new Error(`Disallowed host bind-mount path: ${rawMountPath}`);
      }
    }
    const normalized = this.canonicalizeHostPath(resolvedSource);
    if (this.isSensitiveHostPath(normalized)) {
      throw new Error(`Disallowed host bind-mount path: ${rawMountPath ?? resolvedSource}`);
    }
    if (workspaceRoot) {
      const canonicalWorkspace = this.canonicalizeHostPath(workspaceRoot);
      const rel = relative(canonicalWorkspace, normalized);
      if (rel.startsWith('..') || rel.startsWith('/')) {
        throw new Error(`Disallowed host bind-mount path: ${rawMountPath ?? resolvedSource}`);
      }
    }
  }

  private isSensitiveHostPath(candidate: string): boolean {
    const normalized = posixPath.normalize(candidate).replace(/\/+$/, '') || '/';
    if (normalized === '/' || normalized.toLowerCase().endsWith('/docker.sock')) {
      return true;
    }
    const homeNormalized = posixPath.normalize(homedir()).replace(/\/+$/, '');
    if (homeNormalized && (normalized === homeNormalized || homeNormalized.startsWith(`${normalized}/`))) {
      return true;
    }
    const lowerNormalized = normalized.toLowerCase();
    for (const root of SENSITIVE_HOST_MOUNT_ROOTS) {
      const lowerRoot = root.toLowerCase();
      if (
        lowerNormalized === lowerRoot ||
        lowerNormalized.startsWith(`${lowerRoot}/`) ||
        lowerRoot.startsWith(`${lowerNormalized}/`)
      ) {
        return true;
      }
    }
    const segments = lowerNormalized.split('/');
    return segments.some((segment) => SENSITIVE_PATH_SEGMENTS.has(segment) || segment.startsWith('.env.'));
  }

  private buildLease(now: Date, ttlMs: number, owner?: string): EnvironmentLease {
    return {
      leaseId: randomUUID(),
      acquiredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      owner,
    };
  }

  private buildContainerName(runId: string): string {
    const normalizedRunId = runId.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 32);
    const entropy = randomUUID().slice(0, 8);
    return `kb-env-${normalizedRunId}-${Date.now().toString(36)}-${entropy}`;
  }

  private mapDockerStateToStatus(state: string): EnvironmentStatus {
    switch (state) {
      case 'running':
        return 'ready';
      case 'created':
      case 'restarting':
      case 'paused':
        return 'provisioning';
      case 'exited':
      case 'dead':
        return 'terminated';
      default:
        return 'degraded';
    }
  }

  private isMissingContainerError(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    return (
      message.includes('no such container') ||
      message.includes('no such object') ||
      message.includes('container not found')
    );
  }
}

/**
 * Create Docker environment adapter.
 */
export function createAdapter(config?: DockerEnvironmentAdapterConfig): DockerEnvironmentAdapter {
  return new DockerEnvironmentAdapter(config);
}

export default createAdapter;
