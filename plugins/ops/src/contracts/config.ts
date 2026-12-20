import { z } from 'zod';

export const SshConfigSchema = z.object({
  host: z.string().min(1).optional(),
  hostEnv: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1).optional(),
  userEnv: z.string().min(1).optional(),
  keyPath: z.string().min(1).optional(),
  keyPathEnv: z.string().min(1).optional(),
  connectTimeoutSec: z.number().int().min(1).max(120).default(10),
  forceCommand: z.boolean().default(false),
  extraArgs: z.array(z.string()).optional(),
});

export const RootlessDockerSchema = z.object({
  user: z.string().min(1),
  expected: z.array(z.string().min(1)).default([]),
});

export const DockerConfigSchema = z.object({
  discover: z.boolean().default(true),
  expected: z.array(z.string().min(1)).default([]),
  rootless: z.array(RootlessDockerSchema).default([]),
});

export const ThresholdsSchema = z.object({
  diskWarnPct: z.number().min(1).max(100).default(80),
  diskCritPct: z.number().min(1).max(100).default(90),
  memWarnPct: z.number().min(1).max(100).default(85),
  memCritPct: z.number().min(1).max(100).default(95),
  inodeWarnPct: z.number().min(1).max(100).default(85),
  backupMaxAgeHours: z.number().positive().default(26),
  tlsWarnDays: z.number().nonnegative().default(14),
  tlsCritDays: z.number().nonnegative().default(5),
});

export const BackupMonitorConfigSchema = z.object({
  systemdService: z.string().min(1),
  resticEnvFile: z.string().min(1).optional(),
  journalLines: z.number().int().min(1).max(200).default(40),
});

export const HostConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  ssh: SshConfigSchema,
  docker: DockerConfigSchema.default({ discover: true, expected: [], rootless: [] }),
  systemd: z.array(z.string().min(1)).default([]),
  volumes: z.array(z.string().min(1)).default([]),
  backup: BackupMonitorConfigSchema.optional(),
  thresholds: ThresholdsSchema.default({
    diskWarnPct: 80,
    diskCritPct: 90,
    memWarnPct: 85,
    memCritPct: 95,
    inodeWarnPct: 85,
    backupMaxAgeHours: 26,
    tlsWarnDays: 14,
    tlsCritDays: 5,
  }),
});

const httpUrlSchema = z.string().url().refine((u) => {
  try {
    const protocol = new URL(u).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}, 'Only http:// and https:// URLs are allowed');

export const BucketConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  endpoint: httpUrlSchema,
  region: z.string().min(1).default('us-east-1'),
  bucket: z.string().min(1),
  accessKeyIdEnv: z.string().min(1),
  secretAccessKeyEnv: z.string().min(1),
  quotaBytes: z.number().positive().optional(),
  warnPct: z.number().min(1).max(100).default(70),
  critPct: z.number().min(1).max(100).default(85),
});

export const EndpointConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  url: httpUrlSchema,
  expectedStatus: z.array(z.number().int().min(100).max(599)).min(1).default([200]),
  timeoutMs: z.number().int().min(500).max(60_000).default(10_000),
  maxLatencyMs: z.number().int().positive().optional(),
  checkTls: z.boolean().default(true),
  tlsWarnDays: z.number().nonnegative().default(14),
  expectedIp: z.string().min(1).optional(),
});

export const ScheduleConfigSchema = z.object({
  fastCron: z.string().min(1).default('*/5 * * * *'),
  slowCron: z.string().min(1).default('*/30 * * * *'),
  retentionDays: z.number().int().min(1).max(365).default(14),
});

export const OpsConfigSchema = z.object({
  hosts: z.array(HostConfigSchema).default([]),
  buckets: z.array(BucketConfigSchema).default([]),
  endpoints: z.array(EndpointConfigSchema).default([]),
  schedule: ScheduleConfigSchema.default({
    fastCron: '*/5 * * * *',
    slowCron: '*/30 * * * *',
    retentionDays: 14,
  }),
});

export type SshConfig = z.infer<typeof SshConfigSchema>;
export type DockerConfig = z.infer<typeof DockerConfigSchema>;
export type ThresholdsConfig = z.infer<typeof ThresholdsSchema>;
export type BackupMonitorConfig = z.infer<typeof BackupMonitorConfigSchema>;
export type HostConfig = z.infer<typeof HostConfigSchema>;
export type BucketConfig = z.infer<typeof BucketConfigSchema>;
export type EndpointConfig = z.infer<typeof EndpointConfigSchema>;
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;
export type OpsConfig = z.infer<typeof OpsConfigSchema>;

export interface CliOverrides {
  hostId?: string;
  sshHost?: string;
  sshUser?: string;
  sshKey?: string;
  sshPort?: number;
}
