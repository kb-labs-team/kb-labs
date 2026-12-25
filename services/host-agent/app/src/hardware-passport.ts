/**
 * Hardware passport collection for `kb-node` (`host-agent`) registration and
 * `/hosts/connect` hello handshakes (`S-421.1`).
 */

import { statfsSync } from 'node:fs';
import { arch as osArch, cpus as osCpus, platform as osPlatform, totalmem as osTotalmem } from 'node:os';
import {
  NodeHardwarePassportSchema,
  type NodeGpuPassport,
  type NodeHardwarePassport,
  type NodeRuntimeEngine,
} from '@kb-labs/host-agent-contracts';

const BYTES_PER_MIB = 1024 * 1024;
const BYTES_PER_GIB = 1024 * 1024 * 1024;
const DEFAULT_RUNTIMES: readonly NodeRuntimeEngine[] = ['docker'];

export interface StatFsLike {
  readonly blocks: number;
  readonly bsize: number;
  readonly bavail?: number;
}

export interface CollectHardwarePassportOptions {
  /** Filesystem path inspected for total disk capacity (defaults to `/`). */
  readonly diskPath?: string;
  /** Optional GPU descriptor advertised by the node. */
  readonly gpu?: NodeGpuPassport;
  /** Container/VM runtime engines supported by the node (defaults to `['docker']`). */
  readonly runtimes?: readonly NodeRuntimeEngine[];
  /** Explicit override for CPU core count. */
  readonly cpuCores?: number;
  /** Explicit override for total memory in MiB. */
  readonly memoryMb?: number;
  /** Explicit override for total disk capacity in GiB. */
  readonly diskGb?: number;
  /** Explicit override for CPU architecture. */
  readonly arch?: string;
  /** Explicit override for operating system identifier. */
  readonly os?: string;
  /** Optional `statfs` implementation override (primarily for testing). */
  readonly statfs?: (path: string) => StatFsLike;
}

function computeDiskGb(diskPath: string, statfs: (path: string) => StatFsLike): number {
  try {
    const info = statfs(diskPath);
    if (!Number.isFinite(info.blocks) || !Number.isFinite(info.bsize) || info.blocks <= 0 || info.bsize <= 0) {
      return 1;
    }
    const totalBytes = info.blocks * info.bsize;
    return Math.max(1, Math.round(totalBytes / BYTES_PER_GIB));
  } catch {
    return 1;
  }
}

/**
 * Inspect host hardware and return a validated `NodeHardwarePassport`.
 */
export function collectNodeHardwarePassport(
  overrides?: CollectHardwarePassportOptions,
): NodeHardwarePassport {
  const cpuCores = overrides?.cpuCores ?? Math.max(1, osCpus().length);
  const memoryMb = overrides?.memoryMb ?? Math.max(1, Math.round(osTotalmem() / BYTES_PER_MIB));
  const diskGb =
    overrides?.diskGb ??
    computeDiskGb(overrides?.diskPath ?? '/', overrides?.statfs ?? statfsSync);
  const runtimes = overrides?.runtimes ? [...overrides.runtimes] : [...DEFAULT_RUNTIMES];
  const arch = overrides?.arch ?? osArch();
  const os = overrides?.os ?? osPlatform();

  return NodeHardwarePassportSchema.parse({
    cpuCores,
    memoryMb,
    diskGb,
    ...(overrides?.gpu !== undefined ? { gpu: overrides.gpu } : {}),
    runtimes,
    arch,
    os,
  });
}
