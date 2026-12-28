/**
 * Re-exported from @kb-labs/plugin-execution for backward compatibility.
 *
 * The pure fetch-based implementation lives in @kb-labs/plugin-execution so
 * @kb-labs/core-runtime does not depend on @kb-labs/gateway-core.
 */

export {
  GatewayDispatchTransport,
  type GatewayDispatchTransportOptions,
  type RetryOn503Options,
} from '@kb-labs/plugin-execution';
