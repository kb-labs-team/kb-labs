#!/usr/bin/env node
/**
 * @module @kb-labs/marketplace-app
 * Marketplace service entry point.
 */

import { bootstrap } from "./bootstrap.js";
import { createMarketplaceService } from "./bootstrap.js";
import { runAdapterBootstrapCommand } from "./adapter-bootstrap.js";
import { NoOpLogger } from "@kb-labs/core-platform/noop";

if (process.argv[2] === 'bootstrap-adapters') {
  runAdapterBootstrapCommand({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    stdin: process.stdin,
    stdout: process.stdout,
    createService: platformRoot => createMarketplaceService(platformRoot, new NoOpLogger(), { useExtensionStore: false }),
  }).then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
} else {
  bootstrap(process.cwd()).catch(() => {
    // runService() already emitted the canonical platform/service failure event.
    // Setting exitCode lets its logger flush without duplicating an unstructured stack.
    process.exitCode = 1;
  });
}
