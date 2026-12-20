import type { ExecOptions, ExecResult } from '@kb-labs/sdk';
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

  let raw: Partial<HostSnapshot>;
  try {
    raw = JSON.parse(res.stdout) as Partial<HostSnapshot>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeErrorSnapshot(hostCfg, checkedAt, durationMs, `Invalid JSON from remote collector: ${msg}`);
  }

  const rawContainers = Array.isArray(raw.containers) ? raw.containers : [];
  const sanitizedContainers = rawContainers.map((c) => ({
    ...c,
    healthLogs: Array.isArray(c.healthLogs)
      ? c.healthLogs.map((log) => ({ ...log, output: redactLogSecrets(log.output) }))
      : [],
  }));
  const containers = synthesizeMissingContainers(sanitizedContainers, hostCfg);
  const sanitizedBackup = raw.backup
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
    collectedAt: checkedAt,
    sourceStatus: {
      source: 'ssh',
      targetId: hostCfg.id,
      status: 'ok',
      checkedAt,
      durationMs,
    },
    hostname: raw.hostname,
    uptimeSec: raw.uptimeSec,
    cpu: raw.cpu ?? { cores: 0, load1: 0, load5: 0, load15: 0 },
    memory: raw.memory ?? { totalBytes: 0, availableBytes: 0, usedBytes: 0, usedPct: 0 },
    disk: raw.disk ?? { mount: '/', totalBytes: 0, usedBytes: 0, usedPct: 0 },
    rebootRequired: raw.rebootRequired,
    containers,
    dockerDf: raw.dockerDf,
    volumes: Array.isArray(raw.volumes) ? raw.volumes : [],
    topProcesses: Array.isArray(raw.topProcesses) ? raw.topProcesses : [],
    systemd: Array.isArray(raw.systemd) ? raw.systemd : [],
    backup: sanitizedBackup,
    certs: Array.isArray(raw.certs) ? raw.certs : [],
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
      'Disable forceCommand or extend the server ForceCommand wrapper to support log retrieval.',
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
