/**
 * @kb-labs/cli-commands
 * Public surface: types, registry, TrieBackedRegistry, registerBuiltinCommands.
 * This package does not handle parsing argv/logging/exit.
 */
export * from "./registry/types";
export {
  registry,
  createRegistry,
  TrieBackedRegistry,
  runWithPlatformComponentContext,
} from "./registry/service";
export type {
  SystemCommand,
  SystemGroup,
  RouteResult,
  RegistryDiagnostics,
} from "./registry/trie-router";
export { registerBuiltinCommands, registerBuiltinSystemCommands } from "./utils/register";
export { getDiscoveryDiagnostics } from "./utils/register";
export {
  renderHelp,
  renderGroupHelp,
  renderGlobalHelp,
  renderProductHelp,
  renderPluginsHelp,
  renderManifestCommandHelp,
} from "./presentation";
export { generateExamples, type ExampleCase } from "./utils/generate-examples";
export { TimingTracker } from "@kb-labs/shared-cli-ui";
export { discoverManifests } from "./registry/discover";
export { workflowGroup } from "./commands/system/workflow";
export { hello } from "./commands/system/hello";
export { health } from "./commands/system/health";
export { version } from "./commands/system/version";
export { createCompletionCommand } from "./commands/system/completion";

// Logs commands (agent-first log viewing and analysis)
export { projectAdd, projectList, projectShow, projectRemove } from "./commands/system/project";
export { adapterBind } from "./commands/system/marketplace";
export { logsDiagnose, logsContext, logsSummarize, logsQuery, logsSearch, logsGet, logsStats } from "./commands/system/logs";

export { generateCommandSchema } from "./presentation/schema-generator";
