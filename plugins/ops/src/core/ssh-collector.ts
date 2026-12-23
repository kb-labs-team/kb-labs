import type { ExecOptions, ExecResult } from '@kb-labs/sdk';
import { z } from 'zod';
import type { CliOverrides, HostConfig } from '../contracts/config.js';
import { OpsError } from '../contracts/errors.js';
import type { ContainerInfo, HostSnapshot, SourceStatus } from '../contracts/models.js';
import {
  assertSafeContainerName,
  assertSafeIdentifier,
  assertSafeSince,
  resolveHostSsh,
} from './config-loader.js';
import { buildRemoteCollectorCommand, type RemoteCollectorOptions } from './remote-script.js';

export type ShellExecFn = (command: string, args?: string[], options?: ExecOptions) => Promise<ExecResult>;

export interface SshCollectorDeps {
  shellExec: ShellExecFn;
}

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { re: /(Authorization:\s*(?:Bearer|Basic)\s+)[^\s"']+/gi, replacement: '$1[REDACTED]' },
  { re: /(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, replacement: '$1[REDACTED]' },
  { re: /((?:https?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp):\/\/[^:/\s@]+:)[^@\s/]+(@)/gi, replacement: '$1[REDACTED]$2' },
  { re: /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|aws_secret_access_key)["']?\s*[=:]\s*["']?)[^\s"',;}]+/gi, replacement: '$1[REDACTED]' },
];

export function redactLogSecrets(text: string): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

function buildSshArgs(
  conn: ReturnType<typeof resolveHostSsh>,
  remoteCommand?: string,
): string[] {
  const target = conn.user ? `${conn.user}@${conn.host}` : conn.host;
  const args = [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${conn.connectTimeoutSec}`,
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    '-p', String(conn.port),
    ...conn.extraArgs,
  ];
  if (conn.keyPath) {
    args.push('-i', conn.keyPath);
  }
  args.push('--', target);
  if (remoteCommand) {
    args.push(remoteCommand);
  }
  return args;
}

function synthesizeMissingContainers(
  containers: ContainerInfo[],
  hostCfg: HostConfig,
): ContainerInfo[] {
  const existingKeys = new Set(
    containers.map((c) => `${c.runtime}:${c.ownerUser ?? ''}:${c.name}`),
  );
  const out = [...containers];

  for (const name of hostCfg.docker.expected) {
    const key = `root::${name}`;
    if (!existingKeys.has(key)) {
      out.push({
        name,
        runtime: 'root',
        state: 'missing',
        status: 'Container not found on host',
        health: 'none',
        healthLogs: [],
        restartCount: 0,
        oomKilled: false,
        exitCode: -1,
        image: '',
      });
    }
  }

  for (const rl of hostCfg.docker.rootless) {
    for (const name of rl.expected) {
      const key = `rootless:${rl.user}:${name}`;
      if (!existingKeys.has(key)) {
        out.push({
          name,
          runtime: 'rootless',
          ownerUser: rl.user,
          state: 'missing',
          status: `Container not found for rootless user ${rl.user}`,
          health: 'none',
          healthLogs: [],
          restartCount: 0,
          oomKilled: false,
          exitCode: -1,
          image: '',
        });
      }
    }
  }

  return out;
}

function makeErrorSnapshot(hostCfg: HostConfig, checkedAt: string, durationMs: number, error: string): HostSnapshot {
  const sourceStatus: SourceStatus = {
    source: 'ssh',
    targetId: hostCfg.id,
    status: 'error',
    checkedAt,
    durationMs,
    error: redactLogSecrets(error),
  };
  return {
    id: `snap_${hostCfg.id}_${checkedAt}`,
    hostId: hostCfg.id,
    label: hostCfg.label,
    collectedAt: checkedAt,
    sourceStatus,
    cpu: { cores: 0, load1: 0, load5: 0, load15: 0 },
    memory: { totalBytes: 0, availableBytes: 0, usedBytes: 0, usedPct: 0 },
    disk: { mount: '/', totalBytes: 0, usedBytes: 0, usedPct: 0 },
    containers: [],
    volumes: [],
    systemd: [],
  };
}

export interface CollectHostOptions {
  includeRestic?: boolean;
  overrides?: CliOverrides;
  now?: Date;
}

export async function collectHostSnapshot(
  deps: SshCollectorDeps,
  hostCfg: HostConfig,
  opts: CollectHostOptions = {},
): Promise<HostSnapshot> {
  const startMs = Date.now();
  const checkedAt = (opts.now ?? new Date()).toISOString();

  let conn: ReturnType<typeof resolveHostSsh>;
  try {
    conn = resolveHostSsh(hostCfg, opts.overrides);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeErrorSnapshot(hostCfg, checkedAt, Date.now() - startMs, msg);
  }

  for (const rl of hostCfg.docker.rootless) {
    assertSafeIdentifier(rl.user, 'rootless.user');
  }
  for (const unit of hostCfg.systemd) {
    assertSafeIdentifier(unit, 'systemd unit');
  }
  if (hostCfg.backup) {
    assertSafeIdentifier(hostCfg.backup.systemdService, 'backup.systemdService');
  }

  const remoteOpts: RemoteCollectorOptions = {
    discover: hostCfg.docker.discover,
    expected: hostCfg.docker.expected,
    rootless: hostCfg.docker.rootless.map((r) => ({ user: r.user, expected: r.expected })),
    systemd: hostCfg.systemd,
    volumes: hostCfg.volumes,
    ...(hostCfg.backup ? { backup: hostCfg.backup } : {}),
    includeRestic: Boolean(opts.includeRestic),
  };

  const remoteCmd = conn.forceCommand ? undefined : buildRemoteCollectorCommand(remoteOpts);
  const sshArgs = buildSshArgs(conn, remoteCmd);
  const timeoutMs = (conn.connectTimeoutSec + 45) * 1000;

  let res: ExecResult;
  try {
    res = await deps.shellExec('ssh', sshArgs, { timeout: timeoutMs });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeErrorSnapshot(hostCfg, checkedAt, Date.now() - startMs, msg);
  }

  const durationMs = Date.now() - startMs;
  if (!res.ok || res.code !== 0) {
    const detail = (res.stderr || res.stdout || `ssh exited with code ${res.code}`).trim();
    return makeErrorSnapshot(hostCfg, checkedAt, durationMs, detail);
  }

  let raw: Partial<HostSnapshot> & { collectionErrors?: unknown };
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return makeErrorSnapshot(hostCfg, checkedAt, durationMs, 'Invalid remote snapshot');
    }
    raw = parsed as typeof raw;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeErrorSnapshot(hostCfg, checkedAt, durationMs, `Invalid JSON from remote collector: ${msg}`);
  }

  const issues: string[] = [];
  let collectedAt = checkedAt;
  // Older on-demand collectors do not provide a collection timestamp.
  if (raw.collectedAt !== undefined || conn.forceCommand) {
    const timestamp = typeof raw.collectedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(raw.collectedAt) ? Date.parse(raw.collectedAt) : NaN;
    if (!Number.isFinite(timestamp) || timestamp > Date.parse(checkedAt)) {
      issues.push('Invalid collection timestamp');
    } else {
      collectedAt = raw.collectedAt!;
      if (Date.parse(checkedAt) - timestamp > 300_000) {
        issues.push('Snapshot is stale');
      }
    }
  }
  if (raw.collectionErrors !== undefined) {
    if (!Array.isArray(raw.collectionErrors) || !raw.collectionErrors.every((e) => typeof e === 'string')) {
      issues.push('Invalid collectionErrors');
    } else if (raw.collectionErrors.length) {
      issues.push('Collection errors: ' + raw.collectionErrors.map((e) => e.replace(/[^a-zA-Z0-9_.-]/g, '?').slice(0, 80)).join(', '));
    }
  }
  const number = z.number().finite().nonnegative();
  const metrics = {
    cpu: z.object({ cores: number, load1: number, load5: number, load15: number }).passthrough(),
    memory: z.object({ totalBytes: number, availableBytes: number, usedBytes: number, usedPct: number }).passthrough(),
    disk: z.object({ mount: z.string(), totalBytes: number, usedBytes: number, usedPct: number }).passthrough(),
  };
  if (!metrics.cpu.safeParse(raw.cpu).success) { issues.push('Invalid cpu'); raw.cpu = undefined; }
  if (!metrics.memory.safeParse(raw.memory).success) { issues.push('Invalid memory'); raw.memory = undefined; }
  if (!metrics.disk.safeParse(raw.disk).success) { issues.push('Invalid disk'); raw.disk = undefined; }
  for (const key of ['containers', 'volumes', 'systemd'] as const) {
    if (!Array.isArray(raw[key])) { issues.push('Invalid ' + key); }
  }
  const containerSchema = z.object({
    name: z.string(), runtime: z.enum(['root', 'rootless']), state: z.string(),
    status: z.string(), health: z.enum(['healthy', 'unhealthy', 'starting', 'none']),
    restartCount: number, oomKilled: z.boolean(), exitCode: z.number(), image: z.string(),
    healthLogs: z.array(z.object({ exitCode: z.number(), output: z.string() }).passthrough()).optional(),
  }).passthrough();
  const rawContainers = (Array.isArray(raw.containers) ? raw.containers : []).filter((c) => {
    const valid = containerSchema.safeParse(c).success;
    if (!valid) { issues.push('Invalid container'); }
    return valid;
  });
  const sanitizedContainers = rawContainers.map((c) => ({
    ...c,
    healthLogs: Array.isArray(c.healthLogs)
      ? c.healthLogs.map((log) => ({ ...log, output: redactLogSecrets(log.output) }))
      : [],
  }));
  const containerCollectionFailed = issues.some((issue) =>
    issue === 'Invalid containers' || issue === 'Invalid container' ||
    (/^Collection errors:/.test(issue) && /docker|container/i.test(issue)));
  const containers = containerCollectionFailed
    ? sanitizedContainers
    : synthesizeMissingContainers(sanitizedContainers, hostCfg);
  const volumeSchema = z.object({ path: z.string(), bytes: number });
  const systemdSchema = z.object({ unit: z.string(), activeState: z.string(), subState: z.string() });
  const validVolumes = (Array.isArray(raw.volumes) ? raw.volumes : []).filter((v) => {
    const valid = volumeSchema.safeParse(v).success;
    if (!valid) { issues.push('Invalid volume'); }
    return valid;
  });
  const validSystemd = (Array.isArray(raw.systemd) ? raw.systemd : []).filter((v) => {
    const valid = systemdSchema.safeParse(v).success;
    if (!valid) { issues.push('Invalid systemd unit'); }
    return valid;
  });
  const certSchema = z.object({
    name: z.string(), notAfter: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    daysRemaining: z.number().finite(),
  });
  const processSchema = z.object({ name: z.string(), cpuPct: number, memPct: number });
  const dockerDfSchema = z.object({
    imagesBytes: number, containersBytes: number, volumesBytes: number,
    buildCacheBytes: number, reclaimableBytes: number,
  });
  const validCerts = (Array.isArray(raw.certs) ? raw.certs : []).filter((value) => {
    const valid = certSchema.safeParse(value).success;
    if (!valid) { issues.push('Invalid certs'); }
    return valid;
  });
  if (raw.certs != null && !Array.isArray(raw.certs)) { issues.push('Invalid certs'); }
  const validProcesses = (Array.isArray(raw.topProcesses) ? raw.topProcesses : []).filter((value) => {
    const valid = processSchema.safeParse(value).success;
    if (!valid) { issues.push('Invalid topProcesses'); }
    return valid;
  });
  if (raw.topProcesses != null && !Array.isArray(raw.topProcesses)) { issues.push('Invalid topProcesses'); }
  const validDockerDf = raw.dockerDf != null && dockerDfSchema.safeParse(raw.dockerDf).success
    ? raw.dockerDf : undefined;
  if (raw.dockerDf != null && !validDockerDf) { issues.push('Invalid dockerDf'); }
  const backupValid = raw.backup == null || (
    raw.backup !== null && typeof raw.backup === 'object' &&
    Array.isArray(raw.backup.journalTail) && raw.backup.journalTail.every((line) => typeof line === 'string') &&
    Array.isArray(raw.backup.resticSnapshots)
  );
  if (!backupValid) { issues.push('Invalid backup'); }
  const sanitizedBackup = raw.backup && backupValid
    ? {
        ...raw.backup,
        journalTail: Array.isArray(raw.backup.journalTail)
          ? raw.backup.journalTail.map((line) => redactLogSecrets(line))
          : [],
      }
    : undefined;

  return {
    id: `snap_${hostCfg.id}_${checkedAt}`,
    hostId: hostCfg.id,
    label: hostCfg.label,
    collectedAt,
    sourceStatus: {
      source: 'ssh',
      targetId: hostCfg.id,
      status: issues.length ? 'error' : 'ok',
      checkedAt,
      durationMs,
      ...(issues.length ? { error: issues.join('; ') } : {}),
    },
    ...(issues.length && !issues.some((issue) => /timestamp|stale/.test(issue)) ? { collectionPartial: true } : {}),
    hostname: raw.hostname,
    uptimeSec: raw.uptimeSec,
    cpu: raw.cpu ?? { cores: 0, load1: 0, load5: 0, load15: 0 },
    memory: raw.memory ?? { totalBytes: 0, availableBytes: 0, usedBytes: 0, usedPct: 0 },
    disk: raw.disk ?? { mount: '/', totalBytes: 0, usedBytes: 0, usedPct: 0 },
    rebootRequired: raw.rebootRequired,
    containers,
    dockerDf: validDockerDf,
    volumes: validVolumes,
    topProcesses: validProcesses,
    systemd: validSystemd,
    backup: sanitizedBackup,
    certs: validCerts,
  };
}

export interface FetchLogsOptions {
  container: string;
  rootlessUser?: string;
  tail?: number;
  since?: string;
  grep?: string;
  overrides?: CliOverrides;
}

export interface ContainerLogsResult {
  hostId: string;
  container: string;
  tail: number;
  since?: string;
  grep?: string;
  lines: string[];
  raw: string;
  truncated: boolean;
}

export async function fetchContainerLogs(
  deps: SshCollectorDeps,
  hostCfg: HostConfig,
  opts: FetchLogsOptions,
): Promise<ContainerLogsResult> {
  const container = assertSafeContainerName(opts.container);
  const tail = Math.max(1, Math.min(Math.floor(opts.tail ?? 100), 1000));
  const since = opts.since ? assertSafeSince(opts.since) : undefined;
  const rootlessUser = opts.rootlessUser ? assertSafeIdentifier(opts.rootlessUser, 'rootlessUser') : undefined;

  const conn = resolveHostSsh(hostCfg, opts.overrides);
  if (conn.forceCommand) {
    throw new OpsError(
      'OPS_SSH_FAILED',
      `Host "${hostCfg.id}" uses forceCommand mode and cannot execute arbitrary docker logs queries.`,
      'Use a separate authorized logging service. This account can only read the fixed snapshot.',
    );
  }

  const dockerArgs = ['logs', '--timestamps', '--tail', String(tail)];
  if (since) {
    dockerArgs.push('--since', since);
  }
  dockerArgs.push(container);

  const remoteCmd = rootlessUser
    ? `runuser -u ${rootlessUser} -- env XDG_RUNTIME_DIR=/run/user/$(id -u ${rootlessUser}) docker ${dockerArgs.join(' ')} 2>&1`
    : `docker ${dockerArgs.join(' ')} 2>&1`;

  const sshArgs = buildSshArgs(conn, remoteCmd);
  const res = await deps.shellExec('ssh', sshArgs, { timeout: (conn.connectTimeoutSec + 20) * 1000 });
  if (!res.ok || res.code !== 0) {
    throw new OpsError(
      'OPS_SSH_FAILED',
      `Failed to fetch logs for container "${container}" on "${hostCfg.id}": ${redactLogSecrets((res.stderr || res.stdout).trim())}`,
      'Check SSH connectivity, container name, and Docker permissions.',
    );
  }

  const redacted = redactLogSecrets(res.stdout);
  let lines = redacted.split(/\r?\n/).filter((l) => l.length > 0);
  if (opts.grep) {
    const needle = opts.grep.toLowerCase();
    lines = lines.filter((line) => line.toLowerCase().includes(needle));
  }
  const maxLines = 500;
  const truncated = lines.length > maxLines;
  const finalLines = truncated ? lines.slice(-maxLines) : lines;

  return {
    hostId: hostCfg.id,
    container,
    tail,
    ...(since ? { since } : {}),
    ...(opts.grep ? { grep: opts.grep } : {}),
    lines: finalLines,
    raw: finalLines.join('\n'),
    truncated,
  };
}
