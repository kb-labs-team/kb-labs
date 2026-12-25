/**
 * @module @kb-labs/core-contracts/hardware-passport
 *
 * Canonical execution-node hardware passport contracts shared across
 * Gateway, Host Agent, and Studio (`S-421.1`, `ADR-0064`).
 */

export type NodeRuntimeEngine =
  | 'docker'
  | 'sysbox'
  | 'firecracker'
  | 'kata'
  | 'process';

export interface NodeGpuPassport {
  vendor: string;
  model: string;
  vramMb?: number;
  count: number;
}

export interface NodeHardwarePassport {
  cpuCores: number;
  memoryMb: number;
  diskGb: number;
  gpu?: NodeGpuPassport;
  runtimes: NodeRuntimeEngine[];
  arch?: string;
  os?: string;
}
