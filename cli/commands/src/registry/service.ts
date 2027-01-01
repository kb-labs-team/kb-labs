/**
 * @kb-labs/cli-commands/registry/service
 * TrieBackedRegistry — path-based CLI command registry (ADR-0015, ADR-0018)
 *
 * Replaces InMemoryRegistry + all legacy flat-map methods.
 * System commands (in-process) always take priority over plugin commands.
 * Plugin namespace ownership: 1 manifest = 1 namespace (ADR-0018).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ILogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { RegisteredCommand } from './types';
import {
  TrieRouter,
  type RouteResult,
  type RegistryDiagnostics,
} from './trie-router';
import type { Command as SystemCommand, CommandGroup as SystemGroup } from '@kb-labs/shared-command-kit';
import { getArchetypeFlags, schemaFlag } from './archetype-flags.js';
import { checkReservedNamespace } from '@kb-labs/cli-contracts';
import { platformHasComponent, resolvePlatformComponents, type PlatformComponent } from '@kb-labs/core-contracts';

// ─── Validation ───────────────────────────────────────────────────────────────
// Reserved namespaces (incl. `_`-prefixed platform names) live in
// @kb-labs/cli-contracts `reserved-namespaces`; see checkReservedNamespace.

/** Maximum allowed path depth for plugin commands. */
const MAX_PATH_DEPTH = 6;

function validateSegments(segs: readonly string[]): string | null {
  if (segs.length === 0) { return 'empty path — segments must not be empty'; }
  if (segs.length > MAX_PATH_DEPTH) { return `path too deep: ${segs.length} segments (max ${MAX_PATH_DEPTH})`; }
  return null;
}

// ─── Noop logger fallback ─────────────────────────────────────────────────────

const noopLogger = new NoOpLogger();

type PlatformComponentSelections = Map<TrieBackedRegistry, readonly PlatformComponent[] | undefined>;
const platformComponentContext = new AsyncLocalStorage<PlatformComponentSelections>();

/** Run one CLI invocation with isolated optional-component visibility state. */
export function runWithPlatformComponentContext<T>(callback: () => T): T {
  return platformComponentContext.run(new Map(), callback);
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export class TrieBackedRegistry {
  private readonly systemRouter = new TrieRouter();
  private readonly pluginRouter = new TrieRouter();
  private partial = false;
  private logger: ILogger = noopLogger;
  private defaultPlatformComponents: readonly PlatformComponent[] | undefined;

  /**
   * Set the platform-owned optional capability selection for this invocation.
   * Omitted/null selection leaves a development workspace unrestricted.
   */
  setPlatformComponents(value: unknown): void {
    const components = resolvePlatformComponents(value);
    const context = platformComponentContext.getStore();
    if (context) {
      context.set(this, components);
    } else {
      this.defaultPlatformComponents = components;
    }
  }

  private currentPlatformComponents(): readonly PlatformComponent[] | undefined {
    const context = platformComponentContext.getStore();
    return context?.has(this) ? context.get(this) : this.defaultPlatformComponents;
  }

  private isComponentPathVisible(path: readonly string[]): boolean {
    const component = path[0];
    if (component === 'workflow') {
      return platformHasComponent(this.currentPlatformComponents(), 'workflow');
    }
    if (component === 'mcp') {
      return platformHasComponent(this.currentPlatformComponents(), 'mcp');
    }
    return true;
  }

  // ─── Logger ────────────────────────────────────────────────────────────────

  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  // ─── Registration ──────────────────────────────────────────────────────────

  register(cmd: SystemCommand): void {
    this.systemRouter.insertSystemCommand(cmd);
  }

  registerGroup(group: SystemGroup): void {
    this.systemRouter.insertSystemGroup(group);
    // Register group meta for the group path itself
    if (group.subgroups) {
      for (const sub of group.subgroups) {
        this.systemRouter.setGroupDescribe([group.name, sub.name], sub.describe ?? '');
      }
    }
  }

  registerManifest(cmd: RegisteredCommand): void {
    if (cmd.manifest._synthetic && !cmd.manifest.unavailablePlugin) { return; }

    const segs = cmd.manifest.segments;
    const pkg  = cmd.packageName ?? 'unknown';

    // ── Validation ───────────────────────────────────────────────────────────
    const validationError = validateSegments(segs);
    if (validationError) {
      this.logger.warn(`[registry] Plugin "${pkg}" skipped: ${validationError} (path: "${segs.join(' ')}")`);
      cmd.shadowed = true;
      return;
    }

    // ── Reserved namespaces (tiers S/V/F/R/P, 06-command-naming §8) ───────────
    const reserved = checkReservedNamespace(segs[0]!, cmd.packageName);
    if (reserved) {
      this.logger.warn(
        `[registry] Plugin "${pkg}" rejected: command "${segs.join(' ')}" — ${reserved.message}.`
      );
      cmd.shadowed = true;
      return;
    }

    // ── System collision — system always wins ─────────────────────────────────
    const sysResult = this.systemRouter.resolve([...segs]);
    if (sysResult.type === 'system-cmd' || sysResult.type === 'system-group') {
      this.logger.warn(`[registry] Plugin "${pkg}" tried to register "${segs.join(' ')}" but it collides with a system command. Command will be shadowed.`);
      cmd.shadowed = true;
      return;
    }

    // ── Archetype flag injection (opt-in via operationType) ───────────────────
    if (cmd.manifest.operationType) {
      const injected = getArchetypeFlags(cmd.manifest.operationType, cmd.manifest.flags ?? []);
      if (injected.length > 0) {
        cmd.manifest.flags = [...(cmd.manifest.flags ?? []), ...injected];
      }
    }

    // ── --schema flag (all commands with operationType) ───────────────────────
    if (cmd.manifest.operationType && !cmd.manifest.flags?.some(f => f.name === 'schema')) {
      cmd.manifest.flags = [...(cmd.manifest.flags ?? []), schemaFlag];
    }

    // ── Namespace ownership — 1 manifest = 1 namespace (ADR-0018) ─────────────
    const result = this.pluginRouter.insertCommand(segs, cmd);
    if (result.collides) {
      this.logger.warn(
        `[registry] Plugin "${pkg}" tried to register "${segs.join(' ')}" ` +
        `but namespace "${segs[0]!}" is owned by "${result.ownerPackage ?? 'unknown'}". ` +
        `Command will be shadowed.`
      );
      cmd.shadowed = true;
      return;
    }

    // ── Aliases ───────────────────────────────────────────────────────────────
    for (const alias of cmd.manifest.aliases ?? []) {
      const aliasSegs = alias.trim().split(/\s+/).filter(Boolean);
      if (aliasSegs.length === 0) { continue; }

      const aliasValidationError = validateSegments(aliasSegs);
      if (aliasValidationError) {
        this.logger.warn(`[registry] Plugin "${pkg}" alias "${alias}" skipped: ${aliasValidationError}`);
        continue;
      }

      const aliasReserved = checkReservedNamespace(aliasSegs[0]!, cmd.packageName);
      if (aliasReserved) {
        this.logger.warn(`[registry] Plugin "${pkg}" alias "${alias}" skipped: ${aliasReserved.message}.`);
        continue;
      }

      const aliasSysResult = this.systemRouter.resolve([...aliasSegs]);
      if (aliasSysResult.type === 'system-cmd' || aliasSysResult.type === 'system-group') {
        this.logger.warn(`[registry] Plugin "${pkg}" alias "${alias}" collides with a system command and will be skipped.`);
        continue;
      }

      const aliasResult = this.pluginRouter.insertCommand(aliasSegs, cmd);
      if (aliasResult.collides) {
        this.logger.warn(
          `[registry] Plugin "${pkg}" alias "${alias}" conflicts with namespace ` +
          `"${aliasSegs[0]!}" owned by "${aliasResult.ownerPackage ?? 'unknown'}". Alias skipped.`
        );
      }
    }

    // ── groupMeta from ManifestV3 declarations ────────────────────────────────
    const v3 = cmd.manifest.v3Manifest;
    if (v3?.cli?.groupMeta) {
      for (const meta of v3.cli.groupMeta) {
        const metaSegs = meta.path.trim().split(/\s+/).filter(Boolean);
        this.pluginRouter.setGroupDescribe(metaSegs, meta.describe);
      }
    }
  }

  // ─── Resolution ────────────────────────────────────────────────────────────

  resolve(tokens: string[]): RouteResult {
    // Keep an unselected system namespace closed even if a plugin manifest
    // happens to declare a command under the same prefix.
    if (!this.isComponentPathVisible(tokens)) {
      return { type: 'not-found', input: tokens, suggestions: [] };
    }
    if (tokens.length > 0) {
      const sysResult = this.systemRouter.resolve(tokens);
      if (sysResult.type !== 'not-found' && sysResult.type !== 'ambiguous') {
        return sysResult;
      }
      const pluginResult = this.pluginRouter.resolve(tokens);
      if (pluginResult.type === 'command' || pluginResult.type === 'group') {
        return pluginResult;
      }
      const topPlugin = this.pluginRouter.resolve([tokens[0]!]);
      if (topPlugin.type === 'group' || topPlugin.type === 'command') {
        return pluginResult;
      }
      if (sysResult.type === 'ambiguous') {
        return sysResult;
      }
      if (pluginResult.type === 'not-found' && sysResult.suggestions.length > 0) {
        return {
          type: 'not-found',
          input: tokens,
          suggestions: [...new Set([...sysResult.suggestions, ...pluginResult.suggestions])],
        };
      }
      return pluginResult;
    }
    return this.pluginRouter.resolve(tokens);
  }

  // ─── Tab completion ─────────────────────────────────────────────────────────

  complete(tokens: string[]): string[] {
    const sysCompletions = this.systemRouter.complete(tokens);
    const pluginCompletions = this.pluginRouter.complete(tokens);
    return [...new Set([...sysCompletions, ...pluginCompletions])]
      .filter((completion) => this.isComponentPathVisible(completion.split(' ')));
  }

  // ─── Query ──────────────────────────────────────────────────────────────────

  listSystemTopLevel(): Array<{ name: string; describe: string; isGroup: boolean }> {
    return this.systemRouter.listSystemTopLevel().filter(({ name }) => this.isComponentPathVisible([name]));
  }

  listSystemCommands(): SystemCommand[] {
    const seen = new Set<SystemCommand>();
    const commands: SystemCommand[] = [];
    for (const { command, path } of this.systemRouter.listSystemCommandEntries()) {
      if (!this.isComponentPathVisible(path) || seen.has(command)) { continue; }
      seen.add(command);
      commands.push(command);
    }
    return commands;
  }

  getPluginGroupDescribe(segments: string[]): string | undefined {
    if (!this.isComponentPathVisible(segments)) { return undefined; }
    return this.pluginRouter.getGroupDescribe(segments);
  }

  listCommands(): RegisteredCommand[] {
    return this.pluginRouter.listAll().filter((command) => this.isComponentPathVisible(command.manifest.segments));
  }

  listCommandsUnder(segments: string[]): RegisteredCommand[] {
    if (!this.isComponentPathVisible(segments)) { return []; }
    return this.pluginRouter.listUnder(segments).filter((command) => this.isComponentPathVisible(command.manifest.segments));
  }

  getCommandAt(segments: string[]): RegisteredCommand | null {
    if (!this.isComponentPathVisible(segments)) { return null; }
    return this.pluginRouter.getAt(segments);
  }

  protectionFor(route: RouteResult): { protectionClass: string; requiresSession: boolean } {
    let protectionClass: string;
    if (route.type === 'system-cmd') {
      protectionClass = route.cmd.authProtection === 'public' ? 'public:system' : 'session:system';
    } else if (route.type === 'command' || route.type === 'group' || route.type === 'not-found') {
      protectionClass = 'session:plugin';
    } else {
      protectionClass = 'session:system';
    }
    return { protectionClass, requiresSession: protectionClass !== 'public:system' };
  }

  listProtectionCommands(): Array<{ path: string[]; protectionClass: string; requiresSession: boolean; available: boolean }> {
    const systemCommands = this.systemRouter.listSystemCommandEntries().filter(({ path }) => this.isComponentPathVisible(path)).map(({ command, path }) => {
      const protection = this.protectionFor({ type: 'system-cmd', cmd: command, rest: [] });
      return { path, ...protection, available: true };
    });
    const pluginCommands = this.pluginRouter.listAll().filter((command) => this.isComponentPathVisible(command.manifest.segments)).map((command) => {
      const protection = this.protectionFor({ type: 'command', command, rest: [] });
      return {
        path: [...command.manifest.segments],
        ...protection,
        available: command.available && !command.shadowed,
      };
    });
    return [...systemCommands, ...pluginCommands];
  }

  // ─── Partial loading state ─────────────────────────────────────────────────

  markPartial(v: boolean): void {
    this.partial = v;
  }

  isPartial(): boolean {
    return this.partial;
  }

  // ─── Diagnostics ──────────────────────────────────────────────────────────

  getDiagnostics(): RegistryDiagnostics {
    return {
      systemCommandCount: this.systemRouter.listAll().length,
      systemGroupCount: 0,
      pluginCommandCount: this.pluginRouter.listAll().length,
      partialLoad: this.partial,
    };
  }
}

export function createRegistry(): TrieBackedRegistry {
  return new TrieBackedRegistry();
}

/** Global registry singleton — populated by bootstrap before any command runs. */
export const registry = new TrieBackedRegistry();
