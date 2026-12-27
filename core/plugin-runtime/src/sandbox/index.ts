/**
 * Sandbox module
 */

export {
  runInProcess,
  runInSubprocess,
  type RunInProcessOptions,
  type RunInSubprocessOptions,
} from './runner.js';

export { type ExecuteMessage } from './ipc-protocol.js';

export {
  connectToPlatform,
  disconnectFromPlatform,
} from './platform-client.js';

export {
  sanitizeChildEnv,
  assertSafeChildEnvOverrides,
  filterSensitiveHostEnv,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
  PLATFORM_SECRET_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  HOST_SECRET_ENV_KEYS,
  SENSITIVE_HOST_ENV_KEYS,
  SENSITIVE_HOST_ENV_SUFFIXES,
  DANGEROUS_INJECTION_ENV_KEYS,
  DANGEROUS_OVERRIDE_ONLY_ENV_KEYS,
  type AssertSafeChildEnvOverridesOptions,
} from './sanitize-env.js';
