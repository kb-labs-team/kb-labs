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
  PLATFORM_SECRET_ENV_KEYS,
  DANGEROUS_INJECTION_ENV_KEYS,
  DANGEROUS_OVERRIDE_ONLY_ENV_KEYS,
  type AssertSafeChildEnvOverridesOptions,
} from './sanitize-env.js';
