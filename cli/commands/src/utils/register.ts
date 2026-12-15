import { registry } from "../registry/service";
import type { RegisteredCommand } from "../registry/types";
import {
  infoGroup,
  registryGroup,
  docsGroup,
  logsGroup,
  authGroup,
  platformGroup,
  webhookGroup,
  configGroup,
  projectGroup,
  mcpGroup,
  adapterGroup,
  workspaceGroup,
  marketplaceGroup,
  scaffoldGroup,
} from "../commands/system/groups";
import { workflowGroup } from "../commands/system/workflow";
import { activityGroup } from "../commands/system/activity";
import { hello } from "../commands/system/hello";
import { createCompletionCommand, autoUpdateCompletion } from "../commands/system/completion";
import { diag } from "../commands/system/diag";
import { registerManifests, preflightManifests } from "../registry/register";
import { setRegisteredDiscovery } from '../registry/discovery-state.js';
import { setResolvedCatalog } from '../registry/discovery-state.js';
import { openCatalog } from '@kb-labs/core-registry';
import type { DiagnosticEvent, IEntityRegistry } from '@kb-labs/plugin-contracts';
import { getContextCwd } from "@kb-labs/shared-cli-ui";
import type { ILogger } from "@kb-labs/core-platform";
import { platform } from "@kb-labs/core-runtime";

let _registered = false;
let _systemCommandsRegistered = false;
const registeredCommands: unknown[] = [];
let discoveryDiagnostics: DiagnosticEvent[] = [];

export function getDiscoveryDiagnostics(): readonly DiagnosticEvent[] {
  return [...discoveryDiagnostics];
}

export interface RegisterBuiltinCommandsInput {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  logger?: ILogger;
  /**
   * Where the KB Labs platform is installed (holds the platform
   * `.kb/marketplace.lock`). Forwarded to `discoverManifests` so that platform
   * plugins are found regardless of where the CLI is invoked from. When omitted,
   * falls back to `cwd` — this keeps dev-mode behavior unchanged.
   */
  platformRoot?: string;
  resolvePlatformVersion: () => Promise<string>;
  /**
   * The user's project root (directory containing `.kb/kb.config.{json,jsonc}`).
   * Discovery reads the project-scope `<projectRoot>/.kb/marketplace.lock` from
   * here. When omitted, falls back to `cwd`.
   */
  projectRoot?: string;
  catalog?: IEntityRegistry;
}

// eslint-disable-next-line sonarjs/cognitive-complexity
export async function registerBuiltinCommands(
  input: RegisterBuiltinCommandsInput,
) {
  const log = input.logger ?? platform.logger;

  registerBuiltinSystemCommands();
  if (_registered) {
    return;
  }
  _registered = true;
  registry.setLogger(log);
  registry.markPartial(true);
  registeredCommands.length = 0;
  setRegisteredDiscovery(undefined);
  setResolvedCatalog(undefined);

  try {
    const cwd = getContextCwd({ cwd: input.cwd });
    const catalog = input.catalog ?? await openCatalog({
      platformRoot: input.platformRoot ?? cwd,
      projectRoot: input.projectRoot ?? cwd,
    }, { resolvePlatformVersion: input.resolvePlatformVersion });
    setResolvedCatalog(catalog);
    const { discoverManifestsDetailed } = await import('../registry/discover');
    const discovery = await discoverManifestsDetailed(catalog);
    const discovered = discovery.results;
    discoveryDiagnostics = discovery.diagnostics;
    setRegisteredDiscovery(discovery);

    if (discovered.length > 0) {
      log.info(`Discovered ${discovered.length} packages with CLI manifests`);
      const { valid: readyToRegister, skipped: preflightSkipped } = preflightManifests(discovered, log);

      if (preflightSkipped.length > 0) {
        log.warn(`Preflight skipped ${preflightSkipped.length} manifest(s) during validation`);
        for (const skipped of preflightSkipped) {
          log.warn(`  • ${skipped.id} [${skipped.source}] → ${skipped.reason}`);
        }
      }

      if (readyToRegister.length === 0) {
        log.error('All discovered manifests were skipped during preflight validation');
        registry.markPartial(true);
        _registered = false;
        return;
      }

      const result = await registerManifests(readyToRegister, registry, {
        cwd,
        logger: log,
      });
      if (result.registered.length > 0) {
        log.info(`Registered ${result.registered.length} commands from manifests`);
        registeredCommands.push(...result.registered);
      }
      if (result.skipped.length > 0) {
        for (const skipped of result.skipped) {
          log.error(`Skipped manifest ${skipped.id} from ${skipped.source}: ${skipped.reason}`);
        }
      }
      if (result.skipped.length > 0 || preflightSkipped.length > 0) {
        registry.markPartial(true);
      } else {
        registry.markPartial(false);
      }
    } else {
      registry.markPartial(false);
    }
  } catch (err: unknown) {
    log.warn(`Discovery failed: ${err instanceof Error ? err.message : String(err)}`);
    setRegisteredDiscovery(undefined);
    registry.markPartial(true);
    _registered = false;
    return;
  }

  await autoUpdateCompletion(registry).catch(() => { /* best-effort, never fail startup */ });
}

export function registerBuiltinSystemCommands(): void {
  if (_systemCommandsRegistered) { return; }
  _systemCommandsRegistered = true;

  // Register system command groups (migrated commands)
  registry.registerGroup(infoGroup);
  registry.registerGroup(registryGroup);
  registry.registerGroup(docsGroup);
  registry.registerGroup(logsGroup);
  registry.registerGroup(authGroup);
  registry.registerGroup(platformGroup);
  registry.registerGroup(webhookGroup);
  registry.registerGroup(configGroup);
  registry.registerGroup(projectGroup);
  registry.registerGroup(mcpGroup);
  registry.registerGroup(adapterGroup);
  registry.registerGroup(workspaceGroup);
  registry.registerGroup(marketplaceGroup);
  registry.registerGroup(scaffoldGroup);
  registry.registerGroup(workflowGroup);
  registry.registerGroup(activityGroup);
  // The documented `kb hello` route is also available at the root. Keeping it
  // registered statically lets bootstrap read its declared scope before init.
  registry.register(hello);

  // Standalone system commands
  registry.register(createCompletionCommand(registry));
  registry.register(diag);
}

export function checkSelfUpdateNotices(registered: RegisteredCommand[]): void {
  const currentCliVersion = process.env.CLI_VERSION || '0.1.0';
  
  for (const cmd of registered) {
    const required = cmd.manifest.engine?.kbCli;
    if (!required || !currentCliVersion) {continue;}
    
    if (required.startsWith('^')) {
      const requiredVersion = required.replace('^', '').trim();
      const requiredMajor = parseInt(requiredVersion.split('.')[0] || '0');
      const currentMajor = parseInt(currentCliVersion.split('.')[0] || '0');
      
      if (currentMajor < requiredMajor) {
        console.warn(`[kb-cli] Plugin ${cmd.manifest.package || cmd.manifest.group} requires kb-cli ${required}, found ${currentCliVersion}`);
        console.warn(`[kb-cli]   → Upgrade CLI: pnpm -w update @kb-labs/cli`);
      }
    }
  }
}
