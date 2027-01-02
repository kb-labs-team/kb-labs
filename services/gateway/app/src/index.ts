/**
 * @module @kb-labs/gateway-app
 * Gateway library entry. Importing this module has no side effects; the
 * `gateway-app` executable lives in `bin.ts`.
 */

export {
  bootstrap,
  setup,
  startGateway,
  resolveGatewayConfigRoot,
  isLoopbackHost,
  type GatewayEmbedOptions,
} from "./bootstrap.js";
export type { HostRoutes } from "./host-routes.js";
export { loadGatewayConfig } from "./config.js";
export {
  createServer,
  resolvePublicUrl,
  type GatewayPlatformAdminOptions,
  type UserAuthServerDeps,
} from "./server.js";
export type { PlatformAdminCapabilities, PlatformAdminMeta } from "./platform/admin-routes.js";
export {
  PROJECT_ROUTE_PREFIX,
  ProjectRoutingError,
  registerProjectRoutes,
  type ProjectRouting,
  type ProjectRoutingStatus,
  type ProjectRuntimeSummary,
  type ProjectUpstream,
} from "./project-routing.js";
