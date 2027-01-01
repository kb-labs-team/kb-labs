/**
 * Runtime shims for sandboxed plugin execution
 */

import type { BillingContext, QuotaGovernanceEngine } from '@kb-labs/core-platform';
import type { RuntimeAPI, PermissionSpec } from '@kb-labs/plugin-contracts';
import type { QuotaExecutionHandle } from '../platform/quota-binding.js';
import { createFSShim } from './fs-shim.js';
import { createFetchShim } from './fetch-shim.js';
import { createEnvShim } from './env-shim.js';

export { createFSShim, type CreateFSShimOptions } from './fs-shim.js';
export { createFetchShim } from './fetch-shim.js';
export { createEnvShim } from './env-shim.js';

export interface CreateRuntimeAPIOptions {
  pluginId: string;
  permissions: PermissionSpec;
  cwd: string;
  outdir?: string;
  environment?: Record<string, string | undefined>;
  strictFilesystemPermissions?: boolean;
  maxSingleWriteBytes?: bigint;
  runWriteBytes?: bigint;
  quotaExecutionHandle?: QuotaExecutionHandle;
  billing?: BillingContext;
  quotaEngine?: QuotaGovernanceEngine;
}

/**
 * Create the complete RuntimeAPI with all shims
 */
export function createRuntimeAPI(options: CreateRuntimeAPIOptions): RuntimeAPI {
  const {
    permissions,
    cwd,
    outdir,
    environment,
    strictFilesystemPermissions,
    pluginId,
    maxSingleWriteBytes,
    runWriteBytes,
    quotaExecutionHandle,
    billing,
    quotaEngine,
  } = options;

  return {
    fs: createFSShim({
      permissions,
      cwd,
      outdir,
      pluginId,
      strictPermissions: strictFilesystemPermissions,
      maxSingleWriteBytes,
      runWriteBytes,
      quotaExecutionHandle,
      billing,
      quotaEngine,
    }),
    fetch: createFetchShim({ permissions, pluginId }),
    env: createEnvShim({ permissions, environment }),
  };
}
