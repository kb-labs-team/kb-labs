import { cliBinaryName } from './cli-binary.js';
import { randomUUID } from "node:crypto";
import {
  createJsonPresenter,
  createTextPresenter,
  createContext,
  parseArgs,
  coerceCommandFlags,
  registerSecretFlagValues,
  type ExecutionLimits,
} from "@kb-labs/cli-runtime";
import { missingCliResultWriter, type CliResultWriter } from './result-serializer.js';
import {
  registerBuiltinCommands,
  runWithPlatformComponentContext,
  renderGlobalHelp,
  renderGroupHelp,
  renderManifestCommandHelp,
  renderProductHelp,
  registry,
  getDiscoveryDiagnostics,
  registerBuiltinSystemCommands,
  generateCommandSchema,
  type RegisteredCommand,
} from "@kb-labs/cli-commands";
import type { Presenter } from "@kb-labs/cli-runtime";
import { createOutput } from "@kb-labs/core-sys/output";
import {
  createCliRuntime,
  type RuntimeSetupOptions,
  type MiddlewareConfig,
  type OutputFormatter,
} from "@kb-labs/cli-runtime";
import { handleLimitFlag } from "./limits";
import { getDefaultMiddlewares } from "./middlewares";
import { executePlugin, createSystemCommandContext } from "./plugin-executor";
import { tryResolveGateway, resolveProjectRuntimeGateway, executeViaGateway, pluginCommandUnavailable } from "./gateway-executor";
import { loadEnvFile } from "./env-loader";
import { initializePlatform, loadPlatformConfiguration, resolveProjectConfig } from "./platform-init";
import { shouldShowLimits } from "./helpers/flags";
import { hasNestedCommands } from "./help-routing";
import { isWorkspaceDevelopmentMode, platform as runtimePlatform, resolvePlatformVersion, type PlatformContainer, type PlatformConfig } from "@kb-labs/core-runtime";
import { ErrorEnvelopeError, createContextLogger, createErrorEnvelope, createProcessRootLogContext, isAgentDiagnosticsEnabled, type IServiceTransport } from "@kb-labs/core-platform";
import { isProjectRegistryError, projectErrorEnvelope } from "@kb-labs/core-project-registry";
import { hasUsablePlatformAuth, resolveActiveGateway, resolveActiveGatewayAddress } from "@kb-labs/cli-runtime/gateway";
import { dispatchWithPlatformAuthGate } from "./platform-auth-gate";
import { isPlatformAuthExemptFlag } from "./platform-auth-policy";
import { resolveExplicitProjectId, resolveProjectScope } from "./command-scope";
import { resolveCliProjectOwner } from './project-owner.js';
import { confirmConfiguredProjectGateway, matchesConfiguredGatewayUrl } from './configured-project-gateway.js';
import { canBindResolvedProjectIdToGateway, shouldUseInstalledProjectRuntime } from './project-runtime-routing.js';
import { handleExecutionError } from "./execution-error";
import { runtimeContext } from "@kb-labs/plugin-contracts";
import type { IEntityRegistry } from "@kb-labs/plugin-contracts";

declare global {
  var __KB_PLATFORM_CONFIG__: PlatformConfig | undefined;
  var __KB_RAW_CONFIG__: Record<string, unknown> | undefined;
  var __KB_EFFECTIVE_CONFIG__: Record<string, unknown> | undefined;
}

type ILogger = PlatformContainer["logger"];

type RuntimeInitOptions = RuntimeSetupOptions;
type CliRuntimeInstance = Awaited<ReturnType<typeof createCliRuntime>>;
type CliExecutionContext = CliRuntimeInstance["context"];
type CliCommandEnv = NodeJS.ProcessEnv & { KB_GATEWAY_URL: string };

export async function configuredGatewayUrl(
  cwd = process.cwd(),
  platformRoot?: string,
  env = process.env,
  transport?: Pick<IServiceTransport, 'listenAddress'>,
  explicitGatewayUrl?: string,
) {
  return resolveActiveGateway({ cwd, env, platformRoot, transport, explicitGatewayUrl });
}

export async function configuredGatewayAddress(
  cwd = process.cwd(),
  platformRoot?: string,
  env = process.env,
  transport?: Pick<IServiceTransport, 'listenAddress'>,
  explicitGatewayUrl?: string,
) {
  return resolveActiveGatewayAddress({ cwd, env, platformRoot, transport, explicitGatewayUrl });
}

const OFFICIAL_PRODUCT_PLUGINS = new Set([
  'commit',
  'ops',
  'mind',
  'agents',
  'release',
  'analytics',
  'quality',
  'workflow-studio',
]);

export function createUnknownCommandError(
  input: string,
  suggestions: string[] = [],
  discoveryDiagnostics = getDiscoveryDiagnostics(),
) {
  const discoveryFailures = discoveryDiagnostics
    .filter(event => event.severity === 'error' && event.context?.pluginId)
    .map(event => ({ pluginId: event.context!.pluginId!, code: event.code, remediation: event.remediation }));
  const failedPlugins = [...new Map(discoveryFailures.map(item => [`${item.pluginId}:${item.code}`, item])).values()];
  const remediation = [...new Set(failedPlugins.flatMap(item => item.remediation ? [item.remediation] : []))];
  const nextStep = remediation.length > 0
    ? remediation.join(' ')
    : 'Run "kb marketplace doctor --scope platform".';
  const firstSegment = input.trim().split(/\s+/)[0]?.toLowerCase();
  const installHint = firstSegment && OFFICIAL_PRODUCT_PLUGINS.has(firstSegment)
    ? `Install the official plugin with "${cliBinaryName} marketplace install @kb-labs/${firstSegment}".`
    : undefined;
  const baseHint = failedPlugins.length > 0
    ? `Enabled plugin ${failedPlugins.map(item => `${item.pluginId} (${item.code})`).join(', ')} failed to load. ${nextStep} Then retry; run "${cliBinaryName} --help" to review commands.`
    : suggestions.length > 0
      ? `Did you mean: ${suggestions.map(s => `${cliBinaryName} ${s}`).join(', ')}? Run "${cliBinaryName} --help" to list available commands.`
      : undefined;
  const hint = [baseHint, installHint].filter((part): part is string => Boolean(part)).join(' ') || undefined;
  return createErrorEnvelope("KB_RUNTIME_UNKNOWN_COMMAND", {
    templateValues: { binary: cliBinaryName },
    message: `Unknown command: ${input}`,
    ...(hint ? { hint } : {}),
    details: {
      command: input,
      ...(suggestions.length > 0 ? { suggestions: suggestions.join(", ") } : {}),
      ...(failedPlugins.length > 0 ? {
        pluginDiagnostics: failedPlugins.map(item => `${item.pluginId}:${item.code}`).join(', '),
      } : {}),
    },
  });
}
export interface CliRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  version?: string;
  cwd?: string;
  moduleUrl?: string;
  registerBuiltinCommands?: (input: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    platformRoot?: string;
    projectRoot?: string;
    resolvePlatformVersion: () => Promise<string>;
    catalog?: IEntityRegistry;
  }) => Promise<void> | void;
  parseArgs?: typeof parseArgs;
  registry?: typeof registry;
  createJsonPresenter?: () => ReturnType<typeof createJsonPresenter>;
  createTextPresenter?: (isQuiet?: boolean) => ReturnType<typeof createTextPresenter>;
  resultWriter?: CliResultWriter;
  createRuntime?: (options: RuntimeInitOptions) => Promise<CliRuntimeInstance>;
  createRuntimeContext?: (
    options: RuntimeInitOptions,
  ) => Promise<CliExecutionContext>;
  runtimeExecutionLimits?: ExecutionLimits;
  runtimeMiddlewares?: MiddlewareConfig[];
  runtimeFormatters?: OutputFormatter[];
}

// eslint-disable-next-line sonarjs/cognitive-complexity
export async function executeCli(
  argv: string[],
  options: CliRuntimeOptions = {},
): Promise<number | void> {
  return runWithPlatformComponentContext(() => executeCliInContext(argv, options));
}

async function executeCliInContext(
  argv: string[],
  options: CliRuntimeOptions = {},
): Promise<number | void> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const parse = options.parseArgs ?? parseArgs;
  const resultWriter = options.resultWriter ?? missingCliResultWriter;
  const { cmdPath, rest, global, flagsObj } = parse(argv);
  const correlationId = randomUUID();
  const processLogContext = createProcessRootLogContext({
    applicationId: 'kb',
    serviceId: 'kb',
    instanceId: `${process.pid}`,
    layer: 'cli',
  });
  const registryStore = options.registry ?? registry;
  // The registry is a process singleton in normal CLI use and in embedded
  // callers. Reset invocation state before any route resolution so an earlier
  // executeCli call cannot leak a component selection into this one.
  registryStore.setPlatformComponents(undefined);
  registerBuiltinSystemCommands();
  const jsonPresenterFactory = options.createJsonPresenter ?? (() => createJsonPresenter(resultWriter));
  const textPresenterFactory = options.createTextPresenter ?? ((isQuiet = false) => createTextPresenter(resultWriter, isQuiet));

  // Logger destinations are selected while platform adapters are created.
  // Establish the CLI boundary before initialization for programmatic callers too.
  process.env.KB_LOG_STREAM = "stderr";
  if (global.json) { process.env.KB_OUTPUT_MODE = "json"; }

  let configResolution:
    | { ok: true; value: Awaited<ReturnType<typeof loadPlatformConfiguration>> }
    | { ok: false; error: unknown };
  try {
    const config = global.help || global.version
      ? await loadPlatformConfiguration(cwd, options.moduleUrl, 'platform', { persistCatalogSnapshot: false })
      : await loadPlatformConfiguration(cwd, options.moduleUrl, 'platform');
    configResolution = { ok: true, value: config };
  } catch (error) {
    configResolution = { ok: false, error };
  }
  const loadedConfigBeforeGates = configResolution.ok ? configResolution.value : undefined;
  if (loadedConfigBeforeGates) {
    const rawPlatform = loadedConfigBeforeGates.rawPlatformConfig?.platform;
    const components = rawPlatform !== null && typeof rawPlatform === 'object' && !Array.isArray(rawPlatform)
      ? (rawPlatform as Record<string, unknown>).components
      : undefined;
    try {
      registryStore.setPlatformComponents(components);
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
  }
  if (loadedConfigBeforeGates) {
    globalThis.__KB_RAW_CONFIG__ = loadedConfigBeforeGates.rawConfig;
    globalThis.__KB_EFFECTIVE_CONFIG__ = loadedConfigBeforeGates.effectiveConfig ?? loadedConfigBeforeGates.rawConfig;
  }
  const authRoute = registryStore.resolve(cmdPath);
  const authCommandKind = authRoute.type === "system-cmd" ? "system" : "plugin";
  const authCommandPath = authRoute.type === "system-cmd"
    ? authRoute.cmd.category ? `${authRoute.cmd.category} ${authRoute.cmd.name}` : authRoute.cmd.name
    : cmdPath.join(" ");
  const accessMode = loadedConfigBeforeGates ? resolveCliAccessMode() : 'unknown';
  if (isAgentDiagnosticsEnabled()) {
    runtimePlatform.logger.warn("CLI resolved invocation context", {
      ...processLogContext,
      component: "cli-bootstrap",
      operation: "cli.resolve-context",
      requestId: correlationId,
      event: "cli.bootstrap.context.resolved",
      commandPath: authCommandPath,
      accessMode: accessMode ?? "unknown",
      platformConfigSource: loadedConfigBeforeGates?.sources.platformDefaults ?? "unresolved",
      projectResolution: {
        cwd,
        explicitProjectRoot: process.env.KB_PROJECT_ROOT ?? null,
        scope: typeof flagsObj.scope === 'string' ? flagsObj.scope : null,
      },
      correlationId,
    });
  }
  if (!configResolution.ok) {
    return reportInitializationError(configResolution.error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
  }
  // Pin the launcher-resolved root before resolving project config and gates.
  process.env.KB_PLATFORM_ROOT = configResolution.value.platformRoot;
  let loadedConfig = configResolution.value;
  const protection = registryStore.protectionFor(authRoute);
  const authExempt = !protection.requiresSession
    || isPlatformAuthExemptFlag("help") && global.help === true
    || isPlatformAuthExemptFlag("version") && global.version === true;
  // An untrusted workflow override cannot receive a project ID. Reject it
  // before the auth gate tries credentials for that unrelated Gateway.
  if (cmdPath[0] === 'workflow' && global.gatewayUrl && !global.help && !global.version
    && resolveProjectScope(authRoute, global, cmdPath, flagsObj, Boolean(loadedConfigBeforeGates?.sources.roots.project)) === 'required') {
    try {
      const configured = await configuredGatewayAddress(cwd, loadedConfig.platformRoot, env);
      if (!matchesConfiguredGatewayUrl(configured.gatewayUrl, global.gatewayUrl)) {
        const message = 'Workflow needs an explicit trusted project context. No project ID was sent to the selected Gateway.';
        const hint = 'Use the configured local or verified installed Gateway without the override, then retry.';
        return reportInitializationError(new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED', { message, hint })),
          global, jsonPresenterFactory, textPresenterFactory, correlationId);
      }
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
  }
  let gatewayTarget: Awaited<ReturnType<typeof configuredGatewayUrl>> | undefined;
  if (accessMode !== 'local' && !authExempt) {
    try {
      gatewayTarget = await configuredGatewayUrl(
        cwd, loadedConfig.platformRoot, env, undefined,
        global.gatewayUrl,
      );
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
  }
  const authCheck: Awaited<ReturnType<typeof hasUsablePlatformAuth>> = accessMode === 'secured' && !authExempt
    ? await hasUsablePlatformAuth(gatewayTarget)
    : { authenticated: accessMode === 'local' || authExempt };
  const authResult = global.version && isPlatformAuthExemptFlag("version")
    ? { value: true }
    : await dispatchWithPlatformAuthGate({
      accessMode,
      commandPath: authCommandPath,
      commandKind: authCommandKind,
      requiresSession: protection.requiresSession,
      hasAuth: authCheck.authenticated,
      ...(authCheck.error ? { authError: authCheck.error } : {}),
      gatewayUrl: gatewayTarget?.gatewayUrl,
      help: global.help,
    }, async () => true);
  if ("error" in authResult) {
    const presenter = global.json ? jsonPresenterFactory() : textPresenterFactory(global.quiet);
    return reportGateResult(authResult, global.json, presenter, correlationId);
  }

  const projectScope = resolveProjectScope(
    authRoute,
    global,
    cmdPath,
    flagsObj,
    Boolean(loadedConfigBeforeGates?.sources.roots.project),
  );
  let verifiedInstalledProjectRoute = shouldUseInstalledProjectRuntime({
    accessMode,
    projectScope,
    installationId: gatewayTarget?.installationId,
    explicitGatewayUrl: global.gatewayUrl,
  });
  let registeredProjectId: string | undefined;
  let projectConfigCwd = cwd;
  if (projectScope === "required") {
    try {
      const explicitProjectId = resolveExplicitProjectId(authRoute, flagsObj, env);
      const owner = await resolveCliProjectOwner(cwd, env, { explicitProjectId });
      registeredProjectId = owner.projectId;
      if (explicitProjectId) {
        projectConfigCwd = owner.projectRoot;
      }
      if ((accessMode === 'secured' || accessMode === 'local') && global.gatewayUrl && registeredProjectId) {
        const configured = await configuredGatewayAddress(projectConfigCwd, loadedConfig.platformRoot, env);
        if (matchesConfiguredGatewayUrl(configured.gatewayUrl, global.gatewayUrl)) {
          const target = await configuredGatewayUrl(projectConfigCwd, loadedConfig.platformRoot, env);
          verifiedInstalledProjectRoute = await confirmConfiguredProjectGateway({
            target, explicitGatewayUrl: global.gatewayUrl, projectId: registeredProjectId, env,
          });
        }
      }
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
  }
  if (projectScope === "required") {
    try {
      loadedConfig = await resolveProjectConfig(projectConfigCwd, options.moduleUrl, {
        projectId: registeredProjectId,
        env,
        ...(global.help || global.version ? { persistCatalogSnapshot: false } : {}),
      });
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
  }

  const isGlobalHelp = global.help && isPlatformAuthExemptFlag('help') && cmdPath.length === 0;
  const isGlobalVersion = global.version && isPlatformAuthExemptFlag('version');
  let initialized: Awaited<ReturnType<typeof initializePlatform>>;
  try {
    initialized = await initializePlatform(loadedConfig, {
      skipAdapterInitialization: Boolean(isGlobalHelp || isGlobalVersion),
      resultWriter,
    });
  } catch (error) {
    return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
  }

  const { platform, platformConfig, rawConfig, effectiveConfig, platformRoot, projectRoot } = initialized;

  let commandGatewayAddress: Awaited<ReturnType<typeof configuredGatewayAddress>>;
  try {
    commandGatewayAddress = await configuredGatewayAddress(
      projectConfigCwd,
      platformRoot,
      env,
      platform.getAdapter<IServiceTransport>('serviceTransport'),
      global.gatewayUrl,
    );
  } catch (error) {
    return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
  }
  // The resolved address is an invocation-local carrier for service-aware
  // built-ins and plugin handlers. It must not become the CLI process's
  // execution-transport switch through process.env.
  const commandEnv: CliCommandEnv = { ...env, KB_GATEWAY_URL: commandGatewayAddress.gatewayUrl };
  const canBindLocalProjectContext = accessMode === 'local' && canBindResolvedProjectIdToGateway({
    gatewayUrl: commandGatewayAddress.gatewayUrl,
    explicitGatewayUrl: global.gatewayUrl,
    verifiedInstalledProjectRoute,
  });
  const projectIdForSystemContext = verifiedInstalledProjectRoute || canBindLocalProjectContext
    ? registeredProjectId
    : undefined;

  globalThis.__KB_PLATFORM_CONFIG__ = platformConfig;
  globalThis.__KB_RAW_CONFIG__ = rawConfig;
  globalThis.__KB_EFFECTIVE_CONFIG__ = effectiveConfig ?? rawConfig;

  if (rawConfig) {
    process.env.KB_RAW_CONFIG_JSON = JSON.stringify(rawConfig);
  }

  const versionSurface = global.version === true && isPlatformAuthExemptFlag('version');
  let platformVersion: Promise<string> | undefined;
  const getPlatformVersion = () => platformVersion ??= resolvePlatformVersion(platformRoot ?? cwd, initialized);
  const runtimeFactory =
    options.createRuntime ??
    (async (runtimeOptions: RuntimeInitOptions) => {
      const providedContext = options.createRuntimeContext
        ? await options.createRuntimeContext(runtimeOptions)
        : undefined;
      return createCliRuntime({ ...runtimeOptions, context: providedContext });
    });

  applyLogLevel(global.debug, global.logLevel, env.KB_LOG_LEVEL);

  const registrationLogger = createContextLogger(platform.logger, {
    applicationId: "kb",
    serviceId: "kb",
    instanceId: `${process.pid}`,
    layer: "cli",
  }).forComponent("cli-command");

  const registerCommands =
    options.registerBuiltinCommands ?? registerBuiltinCommands;
  await registerCommands({
    cwd,
    env: commandEnv,
    logger: registrationLogger,
    platformRoot,
    projectRoot,
    resolvePlatformVersion: getPlatformVersion,
    catalog: initialized.catalog,
  });

  // ── Handle --version early ─────────────────────────────────────────────────
  const versionRoute = registryStore.resolve(cmdPath);
  const versionFlags = versionRoute.type === 'command'
    ? versionRoute.command.manifest.flags ?? []
    : versionRoute.type === 'system-cmd' ? versionRoute.cmd.flags ?? [] : [];
  const commandDeclaresVersion = versionFlags.some(flag => flag.name === 'version');
  if (versionSurface || (flagsObj.version === true && !commandDeclaresVersion)) {
    const presenter = global.json ? jsonPresenterFactory() : textPresenterFactory(global.quiet);
    try {
      const version = await getPlatformVersion();
      if (global.json) {
        presenter.json({ ok: true, version });
      } else {
        presenter.write(version);
      }
    } catch (error) {
      return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
    }
    return 0;
  }

  // ── Handle --help with no command → global help ────────────────────────────
  if (global.help && isPlatformAuthExemptFlag('help') && cmdPath.length === 0) {
    const presenter = global.json ? jsonPresenterFactory() : textPresenterFactory(global.quiet);
    if (global.json) {
      presenter.json({
        ok: false,
        error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
          message: "Help is only available in text mode.",
          hint: "Run \"kb --help\" without --json to list commands.",
        }),
      });
    } else {
      presenter.write(renderGlobalHelp(registryStore));
    }
    return global.json ? 2 : 0;
  }

  // ── Handle __complete (shell tab completion) ───────────────────────────────
  if (cmdPath[0] === "__complete") {
    const completionTokens = cmdPath.slice(1);
    const completions = registryStore.complete(completionTokens);
    for (const c of completions) {
      resultWriter(c);
    }
    return 0;
  }

  const isSubcommandHelp = global.help === true && isPlatformAuthExemptFlag('help');
  if (!isSubcommandHelp) {
    if (platformRoot) {
      loadEnvFile(platformRoot);
    }
    if (projectRoot && projectRoot !== platformRoot) {
      loadEnvFile(projectRoot);
    }
  }

  const runtimeCommandEnv: CliCommandEnv = { ...env, KB_GATEWAY_URL: commandGatewayAddress.gatewayUrl };

  const routeResult = versionRoute;
  const commandFlags = versionFlags;
  registerSecretFlagValues(commandFlags, flagsObj);
  const secretFlagValues = new Set<string>();
  for (const flag of commandFlags) {
    if (flag.secret !== true) { continue; }
    const val = flagsObj[flag.name];
    if (typeof val === 'string' && val.length > 0) {
      secretFlagValues.add(val);
    } else if (Array.isArray(val)) {
      for (const entry of val) {
        if (typeof entry === 'string' && entry.length > 0) {
          secretFlagValues.add(entry);
        }
      }
    }
  }

  const cliLogger = createCliLogger(
    platform,
    cwd,
    redactCliArgvForLogs(argv, secretFlagValues),
    cmdPath,
    global,
  );

  const presenter = global.json
    ? jsonPresenterFactory()
    : textPresenterFactory(global.quiet);

  const output = createOutput({
    verbosity: global.quiet ? "quiet" : global.debug ? "debug" : "normal",
    json: global.json,
    format: global.debug ? "human" : "human",
    category: "cli",
  });

  const logger = cliLogger.child({
    category: "bootstrap",
    meta: { service: "runtime-bootstrap" },
  });

  logger.debug("[bootstrap] rawConfig", {
    state: rawConfig ? "EXISTS" : "UNDEFINED",
  });
  if (rawConfig) {
    logger.debug("[bootstrap] rawConfig keys", {
      keys: Object.keys(rawConfig),
    });
  }

  const runtimeMiddlewares =
    options.runtimeMiddlewares ?? getDefaultMiddlewares();

  const cliContext = await createContext({
    presenter,
    logger,
    output,
    env: runtimeCommandEnv,
    cwd,
    profileId: global.profile,
    verbosity: global.quiet ? "quiet" : global.verbose ? "verbose" : "normal",
    jsonMode: global.json || false,
  });

  const runtimeInitOptions: RuntimeInitOptions = {
    presenter,
    output,
    env: runtimeCommandEnv,
    cwd,
    context: cliContext,
    executionLimits: options.runtimeExecutionLimits,
    middlewares: runtimeMiddlewares,
    formatters: options.runtimeFormatters,
  };

  // ── Handle limit flags ─────────────────────────────────────────────────────
  if (shouldShowLimits(flagsObj)) {
    return handleLimitFlag({
      cmdPath,
      presenter,
      registry: registryStore,
      asJson: Boolean(global.json),
    });
  }

  const missingValue = commandFlags.find(flag => flag.required && flag.type !== 'boolean'
    && Object.hasOwn(flagsObj, flag.name) && (flagsObj[flag.name] === true || flagsObj[flag.name] === ''));
  if (missingValue && !global.help) {
    const envelope = createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: `Required flag --${missingValue.name} needs a value.`,
      hint: `Run "kb ${cmdPath.join(' ')} --help" to see the required flags.`,
    });
    if (global.json) {presenter.json({ ok: false, error: envelope });}
    else {presenter.error(`${envelope.message} [${envelope.code}]\nHint: ${envelope.hint}`);}
    return 2;
  }

  switch (routeResult.type) {
    case "not-found": {
      const input = routeResult.input.join(" ") || "(none)";
      const diagCmd = `kb diag --command "${input}"`;
      const unknownCommand = createUnknownCommandError(input, routeResult.suggestions);
      const diagHint = unknownCommand.hint !== 'Check the command name or run "kb --help" to list available commands.'
        ? `\n${unknownCommand.hint}`
        : `\nTip: run  ${diagCmd}  to diagnose`;
      if (routeResult.suggestions.length > 0) {
        const sugs = routeResult.suggestions.map((s) => `  kb ${s}`).join("\n");
        if (global.json) {
          presenter.json({ ok: false, error: unknownCommand });
        } else {
          presenter.error(
            `Unknown command: ${input}\nDid you mean:\n${sugs}${diagHint}`,
          );
        }
      } else {
        if (global.json) {
          presenter.json({ ok: false, error: unknownCommand });
        } else {
          presenter.error(`Unknown command: ${input}${diagHint}`);
        }
      }
      return 2;
    }

    case "ambiguous": {
      const candidates = routeResult.candidates
        .map((c) => `  kb ${c}`)
        .join("\n");
      if (global.json) {
        presenter.json({
          ok: false,
          error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
            message: "The command name is ambiguous.",
            hint: `Choose one of: ${routeResult.candidates.map((candidate) => `kb ${candidate}`).join(", ")}`,
            details: { candidates: routeResult.candidates.join(", ") },
          }),
        });
      } else {
        presenter.error(`Ambiguous command. Did you mean:\n${candidates}`);
      }
      return 2;
    }

    case "group": {
      const { segments, describe, childKeys } = routeResult;
      if (global.json) {
        presenter.json({
          ok: true,
          group: { path: segments.join(" "), describe, children: childKeys },
        });
        return 0;
      }
      // Try to get detailed commands for the group
      const groupCommands = registryStore.listCommandsUnder(segments);
      if (groupCommands.length > 0) {
        presenter.write(renderProductHelp(segments.join(" "), groupCommands));
      } else {
        presenter.write(renderGroupHelp({ segments, describe, childKeys }));
      }
      return 0;
    }

    case "system-group": {
      const group = routeResult.group;
      if (global.json) {
        presenter.json({
          ok: true,
          group: {
            name: group.name,
            describe: group.describe,
            commands: group.commands.map((c) => ({
              name: c.name,
              describe: c.describe,
            })),
          },
        });
        return 0;
      }
      presenter.write(
        renderGroupHelp({
          segments: [group.name],
          describe: group.describe,
          childKeys: group.commands.map((c) => c.name),
        }),
      );
      return 0;
    }

    case "system-cmd": {
      const cmd = routeResult.cmd;
      const actualRest = routeResult.rest;

      if (global.help && isPlatformAuthExemptFlag('help')) {
        const lines = [`${cmd.name}: ${cmd.describe}`];
        if (cmd.longDescription) {
          lines.push("", cmd.longDescription);
        }
        if (cmd.flags && cmd.flags.length > 0) {
          lines.push("", "Flags:");
          for (const f of cmd.flags) {
            lines.push(`  --${f.name}  ${f.description ?? ""}`);
          }
        }
        if (global.json) {
          presenter.json({ ok: true, help: lines.join("\n") });
        } else {
          presenter.write(lines.join("\n"));
        }
        return 0;
      }

      try {
        const runtime = await runtimeFactory(runtimeInitOptions);
        const v3Context = createSystemCommandContext(
          cliContext,
          platform,
          runtimeCommandEnv,
          getPlatformVersion,
          resultWriter,
          projectIdForSystemContext,
        );
        const { gatewayUrl: _gatewayUrl, ...commandGlobalFlags } = global;
        const commandFlags: Record<string, unknown> = { ...commandGlobalFlags, ...flagsObj };
        if (global.gatewayUrl && cmd.flags?.some((flag) => flag.name === 'gateway-url')) {
          commandFlags['gateway-url'] = global.gatewayUrl;
        }
        return runtime.middleware.execute(cliContext, async () => {
          return runtimeContext.run(v3Context.runtime, async () => {
            const code = await cmd.run(v3Context, actualRest, commandFlags);
            return typeof code === "number" ? code : 0;
          });
        });
      } catch (error: unknown) {
        return handleExecutionError(error, presenter);
      }
    }

    case "command": {
      const manifestCmd = routeResult.command;
      const actualRest = routeResult.rest;

      if (flagsObj["schema"] && manifestCmd.manifest.operationType) {
        const schema = generateCommandSchema(manifestCmd.manifest);
        if (global.json) {
          presenter.json({ ok: true, schema });
        } else {
          resultWriter(schema, true);
        }
        return 0;
      }

      if (global.help && isPlatformAuthExemptFlag('help')) {
        if (global.json) {
          presenter.json({
            ok: true,
            command: manifestCmd.manifest.segments.join(" "),
            manifest: {
              describe: manifestCmd.manifest.describe,
              longDescription: manifestCmd.manifest.longDescription,
              flags: manifestCmd.manifest.flags,
              examples: manifestCmd.manifest.examples,
              aliases: manifestCmd.manifest.aliases,
            },
          });
        } else {
          const commandSegments = manifestCmd.manifest.segments;
          const commandsUnderPath = registryStore.listCommandsUnder([
            ...commandSegments,
          ]);

          if (hasNestedCommands(commandSegments, commandsUnderPath)) {
            presenter.write(
              renderProductHelp(commandSegments.join(" "), commandsUnderPath),
            );
          } else {
            presenter.write(renderManifestCommandHelp(manifestCmd));
          }
        }
        return 0;
      }

      if (
        !isWorkspaceDevelopmentMode(loadedConfig)
        && resolveProjectScope(
          routeResult,
          global,
          cmdPath,
          flagsObj,
          Boolean(loadedConfigBeforeGates?.sources.roots.project),
        ) === 'required'
        && !registeredProjectId
      ) {
        try {
          await resolveCliProjectOwner(cwd, env);
        } catch (error) {
          return reportInitializationError(error, global, jsonPresenterFactory, textPresenterFactory, correlationId);
        }
      }

      try {
        return await dispatchPlugin({
          manifestCmd,
          ...(registeredProjectId ? { projectId: registeredProjectId } : {}),
          ...(canBindLocalProjectContext ? { boundProjectId: registeredProjectId } : {}),
          ...(verifiedInstalledProjectRoute ? { installedGatewayUrl: gatewayTarget?.gatewayUrl } : {}),
          actualRest,
          env: runtimeCommandEnv,
          global,
          flagsObj,
          cliContext,
          platform,
          platformRoot,
          presenter,
          resultWriter,
          runWithMiddleware: async (run) => {
            const runtime = await runtimeFactory(runtimeInitOptions);
            return runtime.middleware.execute(cliContext, run);
          },
        });
      } catch (error: unknown) {
        return handleExecutionError(error, presenter);
      }
    }
  }
}

interface DispatchPluginParams {
  manifestCmd: RegisteredCommand;
  projectId?: string;
  boundProjectId?: string;
  installedGatewayUrl?: string;
  actualRest: string[];
  env: CliCommandEnv;
  global: ReturnType<typeof parseArgs>["global"];
  flagsObj: ReturnType<typeof parseArgs>["flagsObj"];
  cliContext: CliExecutionContext;
  platform: PlatformContainer;
  platformRoot?: string;
  presenter: Presenter;
  resultWriter: CliResultWriter;
  runWithMiddleware: (run: () => Promise<number>) => Promise<number>;
}

async function dispatchPlugin(p: DispatchPluginParams): Promise<number> {
  const commandPath = p.manifestCmd.manifest.segments.join(" ");
  const commandId = p.manifestCmd.manifest.segments.join(":");

  const rawConfig = globalThis.__KB_RAW_CONFIG__;
  const executionMode = (
    rawConfig?.execution as Record<string, unknown> | undefined
  )?.mode;
  const accessMode = resolveCliAccessMode();
  const { gatewayUrl: _gatewayUrl, ...commandGlobalFlags } = p.global;
  const commandFlags: Record<string, unknown> = { ...commandGlobalFlags, ...p.flagsObj };
  const declaredCommandFlags = p.manifestCmd.manifest.v3Manifest?.cli?.commands?.find(
    (command) => command.path === commandPath,
  )?.flags ?? [];
  const typedCommandFlags = coerceCommandFlags(commandFlags, declaredCommandFlags);
  if (p.global.gatewayUrl) {
    for (const flag of p.manifestCmd.manifest.flags ?? []) {
      if (flag.name === 'gateway-url' || flag.name === 'gatewayUrl') {
        commandFlags[flag.name] = p.global.gatewayUrl;
      }
    }
  }

  if (p.manifestCmd.manifest.unavailablePlugin) {
    const envelope = createErrorEnvelope('KB_PLUGIN_NOT_FOUND', {
      details: { plugin: p.manifestCmd.packageName ?? p.manifestCmd.manifest.group },
      message: `${p.manifestCmd.packageName ?? p.manifestCmd.manifest.group} is locked in this workspace but its manifest has not been built.`,
      hint: 'Run `pnpm build`, then retry the command.',
    });
    if (p.presenter.isJSON) {
      p.presenter.json({ ok: false, error: envelope });
    } else {
      p.presenter.error(`${envelope.message} [${envelope.code}]\nHint: ${envelope.hint}`);
    }
    return 2;
  }

  return p.runWithMiddleware(async () => {
    if (p.projectId && p.installedGatewayUrl) {
      const gatewayClient = resolveProjectRuntimeGateway(p.installedGatewayUrl);
      return executeViaGateway(gatewayClient, {
        commandId,
        projectId: p.projectId,
        useProjectRuntime: true,
        cwd: p.cliContext.cwd,
        argv: p.actualRest,
        flags: typedCommandFlags,
        manifestCmd: p.manifestCmd,
        resultWriter: p.resultWriter,
      });
    }

    if (executionMode !== "in-process" && accessMode !== 'local') {
      const gatewayClient = await tryResolveGateway(p.env.KB_GATEWAY_URL);
      if (gatewayClient) {
        return executeViaGateway(gatewayClient, {
          commandId,
          ...(p.projectId ? { projectId: p.projectId } : {}),
          useProjectRuntime: false,
          cwd: p.cliContext.cwd,
          argv: p.actualRest,
          flags: typedCommandFlags,
          manifestCmd: p.manifestCmd,
          resultWriter: p.resultWriter,
        });
      }
    }

    const pluginExitCode = await executePlugin({
      context: p.cliContext,
      env: p.env,
      commandId,
      argv: p.actualRest,
      flags: typedCommandFlags,
      manifestCmd: p.manifestCmd,
      platform: p.platform,
      platformRoot: p.platformRoot,
      ...(p.boundProjectId ? { projectId: p.boundProjectId } : {}),
      ...(accessMode === 'local' ? { tenantId: 'local' } : {}),
      resultWriter: p.resultWriter,
    });

    if (pluginExitCode !== undefined) {
      return pluginExitCode;
    }

    throw pluginCommandUnavailable(commandPath);
  });
}

function resolveCliAccessMode(): unknown {
  const config = globalThis.__KB_EFFECTIVE_CONFIG__ ?? globalThis.__KB_RAW_CONFIG__;
  const gatewayConfig = config?.gateway as Record<string, unknown> | undefined;
  const accessConfig = gatewayConfig?.access as Record<string, unknown> | undefined;
  return accessConfig?.mode;
}

function reportGateResult<T>(
  gated: { error: import('@kb-labs/core-platform').ErrorEnvelope } | { value: T },
  json: boolean | undefined,
  presenter: Presenter,
  correlationId: string,
): T | number {
  if ('error' in gated) {
    const error = { ...gated.error, correlationId };
    if (json && typeof presenter.json === 'function') {
      presenter.json({ ok: false, error });
    } else {
      presenter.error(`${error.code}: ${error.message} ${error.hint}`);
    }
    return 1;
  }
  return gated.value;
}

function reportInitializationError(
  error: unknown,
  global: ReturnType<typeof parseArgs>["global"],
  jsonPresenterFactory: () => ReturnType<typeof createJsonPresenter>,
  textPresenterFactory: (isQuiet?: boolean) => ReturnType<typeof createTextPresenter>,
  correlationId: string,
): number {
  const presenter = global.json ? jsonPresenterFactory() : textPresenterFactory(global.quiet);
  const envelope = isProjectRegistryError(error) ? projectErrorEnvelope(error) : undefined;
  return handleExecutionError(error, presenter, { correlationId, envelope });
}

type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "silent";
const VALID_LOG_LEVELS: LogLevel[] = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "silent",
];

function resolveLogLevel(
  debug: unknown,
  logLevelFlag: unknown,
  envLevel: string | undefined,
): LogLevel {
  if (debug) {
    return "debug";
  }
  const raw = String(logLevelFlag ?? envLevel ?? "silent").toLowerCase();
  return VALID_LOG_LEVELS.includes(raw as LogLevel)
    ? (raw as LogLevel)
    : "silent";
}

function applyLogLevel(
  debug: unknown,
  logLevelFlag: unknown,
  envLevel: string | undefined,
): void {
  const logLevel = resolveLogLevel(debug, logLevelFlag, envLevel);
  if (!process.env.LOG_LEVEL && !process.env.KB_LOG_LEVEL) {
    process.env.KB_LOG_LEVEL = logLevel;
  }
  if (debug) {
    process.env.DEBUG_SANDBOX = "1";
  }
}

const SENSITIVE_CLI_FLAGS = new Set([
  '-k',
  '--token',
  '--api-token',
  '--password',
  '--secret',
  '--api-key',
  '--key',
  '--client-secret',
  '--access-token',
  '--refresh-token',
  '--auth-token',
  '--bearer',
  '--session-token',
  '--pat',
  '--private-key',
  '--signing-key',
  '--webhook-secret',
  '--passphrase',
  '--authorization',
  '--auth',
  '--cookie',
]);

function redactArgValue(value: string, secretValues?: ReadonlySet<string>): string {
  let result = value;
  if (secretValues && secretValues.size > 0) {
    const ordered = [...secretValues]
      .filter((secret) => secret.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const secret of ordered) {
      if (result.includes(secret)) {
        result = result.replaceAll(secret, '[REDACTED]');
      }
    }
  }
  result = result.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  result = result.replace(/\bkbl_[A-Za-z0-9._-]+/g, '[REDACTED]');
  result = result.replace(/\bkbrt_[A-Za-z0-9._-]+/g, '[REDACTED]');
  return result;
}

export function redactCliArgvForLogs(
  argv: string[],
  secretValues?: ReadonlySet<string>,
): string[] {
  const redacted: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const eqIndex = arg.indexOf('=');
    if (arg.startsWith('-') && eqIndex !== -1) {
      const flagName = arg.slice(0, eqIndex);
      const flagValue = arg.slice(eqIndex + 1);
      if (SENSITIVE_CLI_FLAGS.has(flagName.toLowerCase())) {
        redacted.push(`${flagName}=[REDACTED]`);
      } else {
        redacted.push(`${flagName}=${redactArgValue(flagValue, secretValues)}`);
      }
      continue;
    }
    if (SENSITIVE_CLI_FLAGS.has(arg.toLowerCase())) {
      redacted.push(arg);
      if (i + 1 < argv.length) {
        redacted.push('[REDACTED]');
        i += 1;
      }
      continue;
    }
    redacted.push(redactArgValue(arg, secretValues));
  }
  return redacted;
}

function createCliLogger(
  platform: PlatformContainer,
  cwd: string,
  argv: string[],
  cmdPath: string[],
  global: { json?: unknown; quiet?: unknown; debug?: unknown },
): ILogger {
  const requestId = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const logger = createContextLogger(platform.logger, {
    applicationId: "kb",
    serviceId: "kb",
    instanceId: `${process.pid}`,
    layer: "cli",
  })
    .forComponent("cli-command")
    .forOperation("cli.invocation", {
      requestId,
      traceId: `trace-${crypto.randomUUID()}`,
      spanId: `span-${crypto.randomUUID()}`,
    })
    .with({ cwd, invocationId: `inv-${crypto.randomUUID()}`, argv });
  logger.info("CLI invocation started", {
    commandPath: cmdPath.join(" "),
    argsCount: argv.length,
    jsonMode: Boolean(global.json),
    quietMode: Boolean(global.quiet),
    debugMode: Boolean(global.debug),
  });
  return logger;
}
