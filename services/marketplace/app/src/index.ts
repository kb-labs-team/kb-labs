/**
 * @module @kb-labs/marketplace-app
 * Marketplace service library entry. Importing this module has no side
 * effects; the `marketplace-app` executable lives in `bin.ts`.
 */

export { bootstrap, setup } from "./bootstrap.js";
export { createMarketplaceService } from "./bootstrap.js";
export { runAdapterBootstrapCommand } from "./adapter-bootstrap.js";
