import type { RouteResult } from '@kb-labs/cli-commands';

type GlobalFlags = { help?: boolean; version?: boolean };

export function resolveProjectScope(
  route: RouteResult,
  global: GlobalFlags,
  cmdPath: string[],
  flags: Record<string, unknown> = {},
  hasRegisteredProject = false,
): 'platform' | 'required' {
  if (global.version) {
    return 'platform';
  }
  if (global.help && cmdPath.length === 0) {
    return hasRegisteredProject ? 'required' : 'platform';
  }
  if (route.type === 'not-found' || route.type === 'ambiguous') {
    return cmdPath.length > 0 && hasRegisteredProject
      ? 'required'
      : 'platform';
  }
  if (route.type === 'system-cmd') {
    const requestedScope = declaredScope(route.cmd.flags, flags);
    if (requestedScope) {return requestedScope === 'platform' ? 'platform' : 'required';}
    const scope = typeof route.cmd.scope === 'function'
      ? route.cmd.scope(route.rest, flags)
      : route.cmd.scope;
    return scope === 'platform' ? 'platform' : 'required';
  }
  if (route.type === 'command') {
    const requestedScope = declaredScope(route.command.manifest.flags, flags);
    if (requestedScope) {return requestedScope === 'platform' ? 'platform' : 'required';}
  }
  return 'required';
}

export function resolveExplicitProjectId(
  route: RouteResult,
  flags: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = {},
): string | undefined {
  if (route.type !== 'system-cmd') {
    return undefined;
  }
  const flagDefs = route.cmd.flags;
  if (!findFlagDefinition(flagDefs, 'project-id')) {
    return undefined;
  }
  const rawFlag = flags['project-id'];
  if (typeof rawFlag === 'string' && rawFlag.trim().length > 0) {
    return rawFlag.trim();
  }
  if (hasPlatformProjectScopeFlag(flagDefs) && flags.scope === 'project') {
    const envProjectId = env.KB_PROJECT_ID?.trim();
    if (envProjectId) {
      return envProjectId;
    }
  }
  return undefined;
}

function findFlagDefinition(
  definitions: FlagDefinitionCollection | undefined,
  name: string,
): { name?: string; choices?: readonly string[] } | undefined {
  return isFlagDefinitionArray(definitions)
    ? definitions.find((flag) => flag.name === name)
    : definitions?.[name];
}

function hasPlatformProjectScopeFlag(
  definitions: FlagDefinitionCollection | undefined,
): boolean {
  const definition = findFlagDefinition(definitions, 'scope');
  return Boolean(definition?.choices?.includes('platform') && definition?.choices?.includes('project'));
}

function declaredScope(
  definitions: FlagDefinitionCollection | undefined,
  flags: Record<string, unknown>,
): 'platform' | 'project' | undefined {
  if (!hasPlatformProjectScopeFlag(definitions)) {return undefined;}
  return flags.scope === 'platform' || flags.scope === 'project' ? flags.scope : undefined;
}

type FlagDefinitionCollection =
  | readonly { name?: string; choices?: readonly string[] }[]
  | Record<string, { choices?: readonly string[] }>;

function isFlagDefinitionArray(
  definitions: FlagDefinitionCollection | undefined,
): definitions is readonly { name?: string; choices?: readonly string[] }[] {
  return Array.isArray(definitions);
}
