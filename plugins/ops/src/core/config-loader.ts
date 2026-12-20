import { useConfig, useEnv } from '@kb-labs/sdk';
import {
  OpsConfigSchema,
  type BucketConfig,
  type CliOverrides,
  type HostConfig,
  type OpsConfig,
} from '../contracts/config.js';
import { OpsError } from '../contracts/errors.js';

const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_IDENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_@.:-]{0,127}$/;
const SAFE_SINCE_RE = /^([0-9]+[smhd]|[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z?)?)$/;

export function assertSafeContainerName(name: string): string {
  if (!CONTAINER_NAME_RE.test(name)) {
    throw new OpsError(
      'OPS_INVALID_INPUT',
      `Invalid container name: "${name}".`,
      'Container names may contain only letters, digits, "_", ".", and "-".',
    );
  }
  return name;
}

export function assertSafeIdentifier(value: string, field: string): string {
  if (!SAFE_IDENT_RE.test(value)) {
    throw new OpsError(
      'OPS_INVALID_INPUT',
      `Invalid ${field}: "${value}".`,
      `The ${field} value must contain only safe identifier characters without shell metacharacters.`,
    );
  }
  return value;
}

export function assertSafeSince(value: string): string {
  if (!SAFE_SINCE_RE.test(value)) {
    throw new OpsError(
      'OPS_INVALID_INPUT',
      `Invalid --since value: "${value}".`,
      'Use a relative duration such as 30m, 6h, 2d or an ISO-8601 date/timestamp.',
    );
  }
  return value;
}

export async function loadOpsConfig(): Promise<OpsConfig> {
  const direct = await useConfig<unknown>('ops');
  let raw = direct;
  if (raw === undefined || raw === null) {
    const pluginsSection = await useConfig<Record<string, unknown>>('plugins');
    if (pluginsSection && typeof pluginsSection === 'object' && 'ops' in pluginsSection) {
      raw = pluginsSection['ops'];
    }
  }
  if (raw === undefined || raw === null) {
    throw new OpsError(
      'OPS_CONFIG_MISSING',
      'No "ops" configuration section found in kb.config.jsonc.',
      'Add a "plugins.ops" block with hosts, buckets, and/or endpoints referencing environment variables for secrets.',
    );
  }
  const parsed = OpsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`);
    throw new OpsError(
      'OPS_CONFIG_INVALID',
      `Invalid "ops" configuration: ${issues.join('; ')}`,
      'Fix the reported fields in the "ops" section of kb.config.jsonc.',
      { issues },
    );
  }
  return parsed.data;
}

export interface ResolvedSshConnection {
  host: string;
  user?: string;
  keyPath?: string;
  port: number;
  connectTimeoutSec: number;
  forceCommand: boolean;
  extraArgs: string[];
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) { return undefined; }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertSafeSshTargetPart(value: string, field: string): string {
  if (value.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(value)) {
    throw new OpsError(
      'OPS_INVALID_INPUT',
      `Invalid ${field} value: "${value}".`,
      `The ${field} value must not start with "-" or contain whitespace/control characters.`,
    );
  }
  return value;
}

export function resolveHostSsh(hostCfg: HostConfig, overrides?: CliOverrides): ResolvedSshConnection {
  const hostFromEnv = hostCfg.ssh.hostEnv ? nonEmpty(useEnv(hostCfg.ssh.hostEnv)) : undefined;
  const hostRaw = nonEmpty(overrides?.sshHost) ?? hostFromEnv ?? nonEmpty(hostCfg.ssh.host);
  if (!hostRaw) {
    const envName = hostCfg.ssh.hostEnv ?? 'ssh.host';
    throw new OpsError(
      'OPS_ENV_MISSING',
      `Host "${hostCfg.id}" is missing SSH address (${envName}).`,
      `Set ${envName} in your environment or pass --ssh-host for a one-off call.`,
    );
  }
  const host = assertSafeSshTargetPart(hostRaw, 'sshHost');

  const userFromEnv = hostCfg.ssh.userEnv ? nonEmpty(useEnv(hostCfg.ssh.userEnv)) : undefined;
  const userRaw = nonEmpty(overrides?.sshUser) ?? userFromEnv ?? nonEmpty(hostCfg.ssh.user);
  const user = userRaw ? assertSafeSshTargetPart(userRaw, 'sshUser') : undefined;

  const keyFromEnv = hostCfg.ssh.keyPathEnv ? nonEmpty(useEnv(hostCfg.ssh.keyPathEnv)) : undefined;
  const keyPath = nonEmpty(overrides?.sshKey) ?? keyFromEnv ?? nonEmpty(hostCfg.ssh.keyPath);

  const port = overrides?.sshPort ?? hostCfg.ssh.port;
  return {
    host,
    ...(user ? { user } : {}),
    ...(keyPath ? { keyPath } : {}),
    port,
    connectTimeoutSec: hostCfg.ssh.connectTimeoutSec,
    forceCommand: hostCfg.ssh.forceCommand,
    extraArgs: hostCfg.ssh.extraArgs ?? [],
  };
}

export interface ResolvedBucketCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export function resolveBucketCredentials(bucketCfg: BucketConfig): ResolvedBucketCredentials {
  const accessKeyId = useEnv(bucketCfg.accessKeyIdEnv);
  const secretAccessKey = useEnv(bucketCfg.secretAccessKeyEnv);
  const missing: string[] = [];
  if (!accessKeyId) { missing.push(bucketCfg.accessKeyIdEnv); }
  if (!secretAccessKey) { missing.push(bucketCfg.secretAccessKeyEnv); }
  if (missing.length > 0) {
    throw new OpsError(
      'OPS_ENV_MISSING',
      `Bucket "${bucketCfg.id}" is missing required environment variable(s): ${missing.join(', ')}.`,
      `Export ${missing.join(' and ')} in your environment before collecting S3 metrics.`,
    );
  }
  return { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! };
}

export function selectHosts(cfg: OpsConfig, hostId?: string): HostConfig[] {
  if (!hostId) { return cfg.hosts; }
  const found = cfg.hosts.find((h) => h.id === hostId);
  if (!found) {
    throw new OpsError(
      'OPS_HOST_NOT_FOUND',
      `Host "${hostId}" is not configured.`,
      `Configured hosts: ${cfg.hosts.map((h) => h.id).join(', ') || '(none)'}.`,
    );
  }
  return [found];
}

export function selectBuckets(cfg: OpsConfig, bucketId?: string): BucketConfig[] {
  if (!bucketId) { return cfg.buckets; }
  const found = cfg.buckets.find((b) => b.id === bucketId);
  if (!found) {
    throw new OpsError(
      'OPS_BUCKET_NOT_FOUND',
      `Bucket "${bucketId}" is not configured.`,
      `Configured buckets: ${cfg.buckets.map((b) => b.id).join(', ') || '(none)'}.`,
    );
  }
  return [found];
}

export function redactOpsConfig(cfg: OpsConfig) {
  return {
    hosts: cfg.hosts.map((h) => ({
      id: h.id,
      label: h.label,
      ssh: {
        ...(h.ssh.hostEnv ? { hostEnv: h.ssh.hostEnv } : {}),
        ...(h.ssh.userEnv ? { userEnv: h.ssh.userEnv } : {}),
        ...(h.ssh.keyPathEnv ? { keyPathEnv: h.ssh.keyPathEnv } : {}),
        port: h.ssh.port,
        forceCommand: h.ssh.forceCommand,
        hasLiteralHost: Boolean(h.ssh.host),
      },
      docker: h.docker,
      systemd: h.systemd,
      volumes: h.volumes,
      backup: h.backup,
      thresholds: h.thresholds,
    })),
    buckets: cfg.buckets.map((b) => ({
      id: b.id,
      label: b.label,
      endpoint: b.endpoint,
      region: b.region,
      bucket: b.bucket,
      accessKeyIdEnv: b.accessKeyIdEnv,
      secretAccessKeyEnv: b.secretAccessKeyEnv,
      quotaBytes: b.quotaBytes,
      warnPct: b.warnPct,
      critPct: b.critPct,
    })),
    endpoints: cfg.endpoints,
    schedule: cfg.schedule,
  };
}
