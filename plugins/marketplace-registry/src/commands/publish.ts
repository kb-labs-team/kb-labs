import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { defineCommand, handleError, validationError, type CLIInput, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import { registryPostMultipart, registryPatch, resolveRegistryHandle } from '../registry-http.js';
import {
  embedRegistryDescriptor,
  packPlugin,
  type DeclarativeRegistryDescriptor,
} from '../pack-plugin.js';

const MAX_RELEASE_NOTES_LENGTH = 16_384;
const VALID_CHANNELS = new Set(['stable', 'canary', 'candidate']);

interface PublishFlags {
  private?: boolean;
  path?: string;
  metaOnly?: boolean;
  'meta-only'?: boolean;
  registry?: string;
  handle?: string;
  notes?: string;
  channel?: string;
  json?: boolean;
}

interface PublishResultData {
  handle: string;
  name: string;
  version: string;
  visibility: string;
  trust: string;
  installCommand: string;
  pageUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractCommandIds(manifestObj: Record<string, unknown>): string[] | undefined {
  const cli = isRecord(manifestObj.cli) ? manifestObj.cli : undefined;
  if (Array.isArray(cli?.commands)) {
    const ids = cli.commands
      .map((cmd) => {
        if (!isRecord(cmd)) { return ''; }
        if (typeof cmd.path === 'string' && cmd.path.trim()) { return cmd.path.trim(); }
        if (typeof cmd.id === 'string' && cmd.id.trim()) { return cmd.id.trim(); }
        if (typeof cmd.name === 'string' && cmd.name.trim()) { return cmd.name.trim(); }
        return '';
      })
      .filter(Boolean);
    return ids.length > 0 ? ids : undefined;
  }
  if (Array.isArray(manifestObj.commands)) {
    const ids = manifestObj.commands
      .map((cmd) => {
        if (typeof cmd === 'string') { return cmd.trim(); }
        if (isRecord(cmd)) {
          if (typeof cmd.id === 'string' && cmd.id.trim()) { return cmd.id.trim(); }
          if (typeof cmd.name === 'string' && cmd.name.trim()) { return cmd.name.trim(); }
          if (typeof cmd.path === 'string' && cmd.path.trim()) { return cmd.path.trim(); }
        }
        return '';
      })
      .filter(Boolean);
    return ids.length > 0 ? ids : undefined;
  }
  return undefined;
}

function extractPermissions(manifestObj: Record<string, unknown>): string[] | undefined {
  const raw = manifestObj.permissions;
  if (Array.isArray(raw) && raw.every((entry) => typeof entry === 'string')) {
    return [...raw];
  }
  return undefined;
}

function findUnresolvedLocalDep(pkgJson: Record<string, unknown>): { section: string; name: string; spec: string } | null {
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const deps = pkgJson[section];
    if (!isRecord(deps)) { continue; }
    for (const [depName, depSpec] of Object.entries(deps)) {
      if (typeof depSpec !== 'string') { continue; }
      const trimmed = depSpec.trim();
      if (trimmed.startsWith('workspace:') || trimmed.startsWith('link:') || trimmed.startsWith('file:')) {
        return { section, name: depName, spec: trimmed };
      }
    }
  }
  return null;
}

async function loadCompiledManifestObject(
  pluginDir: string,
  kb: Record<string, unknown>,
  primaryKind: 'plugin' | 'adapter',
): Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; message: string; hint: string }> {
  const adapterCfg = isRecord(kb.adapter) ? kb.adapter : undefined;
  const manifestField = primaryKind === 'adapter'
    ? adapterCfg?.manifest
    : kb.manifest;

  if (isRecord(manifestField)) {
    if (primaryKind === 'adapter') {
      return {
        ok: false,
        message: 'Adapter package.json must declare kb.adapter.manifest as a path to a compiled manifest file.',
        hint: 'Set "kb": { "adapter": { "manifest": "./dist/manifest.js" } } and build the package before publishing.',
      };
    }
    return { ok: true, manifest: manifestField };
  }

  if (typeof manifestField === 'string' && manifestField.trim().length > 0) {
    const manifestPath = path.resolve(pluginDir, manifestField);
    try {
      await fs.access(manifestPath);
    } catch {
      return {
        ok: false,
        message: `Compiled manifest not found at "${manifestField}".`,
        hint: 'Build the package (e.g. `pnpm build`) before running `kb hub publish`.',
      };
    }
    let loaded: { manifest?: unknown; default?: unknown };
    try {
      loaded = await import(pathToFileURL(manifestPath).href) as {
        manifest?: unknown;
        default?: unknown;
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `Failed to load compiled manifest at "${manifestField}": ${detail}`,
        hint: 'Rebuild the package and ensure all manifest imports resolve cleanly before publishing.',
      };
    }
    const obj = isRecord(loaded.manifest)
      ? loaded.manifest
      : isRecord(loaded.default)
        ? loaded.default
        : undefined;
    if (!obj) {
      return {
        ok: false,
        message: `Compiled manifest at "${manifestField}" does not export a manifest object.`,
        hint: 'Export `manifest` (or a default manifest object) with a canonical `id` field.',
      };
    }
    return { ok: true, manifest: obj };
  }

  return {
    ok: false,
    message: primaryKind === 'adapter'
      ? 'Adapter package.json must declare kb.adapter.manifest.'
      : 'Plugin package.json must declare kb.manifest.',
    hint: 'Add the compiled manifest path to package.json and build the package before publishing.',
  };
}

export default defineCommand<unknown, CLIInput<PublishFlags>, PublishResultData | undefined>({
  id: 'marketplace:publish',
  description: 'Publish plugin or adapter to KB Labs Registry',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<PublishFlags>): Promise<CommandResult<PublishResultData | undefined>> {
      const { flags = {} } = input;
      const pluginDir = path.resolve(ctx.cwd, flags.path ?? '.');
      const visibility = flags.private ? 'private' : 'public';
      const metaOnly = Boolean(flags.metaOnly || flags['meta-only']);
      const t0 = Date.now();

      if (flags.channel !== undefined && !VALID_CHANNELS.has(flags.channel)) {
        return validationError(
          `Invalid release channel "${flags.channel}".`,
          "Use one of: 'stable', 'canary', 'candidate'.",
        );
      }

      if (flags.notes !== undefined && flags.notes.length > MAX_RELEASE_NOTES_LENGTH) {
        return validationError(
          `Release notes exceed ${MAX_RELEASE_NOTES_LENGTH} characters.`,
          'Shorten the --notes text and try again.',
        );
      }

      let pkgJson: Record<string, unknown>;
      try {
        const content = await fs.readFile(path.join(pluginDir, 'package.json'), 'utf-8');
        pkgJson = JSON.parse(content) as Record<string, unknown>;
      } catch {
        return validationError('Cannot read package.json in current directory', 'Run this command from the plugin root directory');
      }

      if (typeof pkgJson.name !== 'string' || !pkgJson.name || typeof pkgJson.version !== 'string' || !pkgJson.version) {
        return validationError('package.json must have name and version fields');
      }

      const kb = isRecord(pkgJson.kb) ? pkgJson.kb : undefined;
      if (!kb?.manifest && !kb?.adapter) {
        return validationError('Not a KB Labs plugin or adapter', 'Add a kb.manifest or kb.adapter field to package.json');
      }

      if (!metaOnly) {
        const localDep = findUnresolvedLocalDep(pkgJson);
        if (localDep) {
          return validationError(
            `Unresolved local dependency "${localDep.name}": "${localDep.spec}" in package.json ${localDep.section}.`,
            `Replace "${localDep.spec}" with a published SemVer range before publishing.`,
          );
        }
      }

      const primaryKind: 'plugin' | 'adapter' = kb.adapter ? 'adapter' : 'plugin';
      const loadedManifest = await loadCompiledManifestObject(pluginDir, kb, primaryKind);
      if (!loadedManifest.ok) {
        return validationError(loadedManifest.message, loadedManifest.hint);
      }
      const manifestObj = loadedManifest.manifest;
      const identity = typeof manifestObj.id === 'string' && manifestObj.id.trim()
        ? manifestObj.id.trim()
        : undefined;
      if (!identity) {
        return validationError(
          'The compiled KB manifest does not declare a canonical id',
          'Build the package and publish again with a compiled manifest declaring `id`.',
        );
      }

      // Read README (non-fatal)
      let readme: string | undefined;
      for (const candidate of ['README.md', 'README.mdx', 'readme.md', 'Readme.md']) {
        readme = await fs.readFile(path.join(pluginDir, candidate), 'utf-8').catch(() => undefined);
        if (readme) { break; }
      }

      const permissions = extractPermissions(manifestObj);
      const commands = extractCommandIds(manifestObj);
      const envVars = Array.isArray(manifestObj.envVars) ? (manifestObj.envVars as string[]) : undefined;
      const allowedHosts = Array.isArray(manifestObj.allowedHosts) ? (manifestObj.allowedHosts as string[]) : undefined;

      const meta = {
        name: pkgJson.name,
        identity,
        version: pkgJson.version,
        description: pkgJson.description as string | undefined,
        author: pkgJson.author as unknown,
        repository: pkgJson.repository as unknown,
        keywords: pkgJson.keywords as string[] | undefined,
        license: pkgJson.license as string | undefined,
        homepage: pkgJson.homepage as string | undefined,
        readme,
        permissions,
        envVars,
        allowedHosts,
        commands,
      };

      const descriptor: DeclarativeRegistryDescriptor = {
        schemaVersion: 1,
        packageName: pkgJson.name,
        version: pkgJson.version,
        identity,
        primaryKind,
        ...(permissions ? { permissions } : {}),
        ...(commands ? { commands } : {}),
      };

      const registryOptions = { registryUrl: flags.registry, handle: flags.handle, cwd: ctx.cwd };

      if (metaOnly) {
        try {
          const handle = await resolveRegistryHandle(registryOptions);
          // RegistryService.updateMeta() only permits descriptive fields; never send immutable manifest fields.
          const patchMeta: Record<string, unknown> = {};
          for (const key of ['description', 'readme', 'keywords', 'homepage', 'repository', 'license', 'author'] as const) {
            if (meta[key] !== undefined) {
              patchMeta[key] = meta[key];
            }
          }
          await registryPatch(`/packages/${handle}/${encodeURIComponent(meta.name)}/meta`, patchMeta, registryOptions);
          ctx.ui?.success?.('Metadata updated', {
            sections: [{ header: 'Package', items: [`${meta.name} @ ${handle}`] }],
            timing: Date.now() - t0,
          });
          return;
        } catch (err) {
          return handleError(err, ctx.requestId);
        }
      }

      const t1 = Date.now();
      let tarball: Buffer;
      let packMs: number;
      try {
        const rawTarball = await packPlugin(pluginDir);
        tarball = embedRegistryDescriptor(rawTarball, descriptor);
        packMs = Date.now() - t1;
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const publishPayload: Record<string, unknown> = {
        meta,
        visibility,
        primaryKind,
        descriptor,
        ...(flags.channel ? { channel: flags.channel } : {}),
        ...(flags.notes !== undefined ? { releaseNotes: flags.notes } : {}),
      };

      try {
        const result = await registryPostMultipart<PublishResultData>(
          '/packages/publish',
          tarball,
          { meta: JSON.stringify(publishPayload) },
          flags.handle,
          registryOptions,
        );

        if (flags.json) {
          return result;
        }

        ctx.ui?.chain?.([
          {
            title: `Packed ${meta.name}@${meta.version}`,
            timing: packMs,
          },
          {
            title: `${result.name}@${result.version} published`,
            status: 'success',
            summary: {
              Visibility: result.visibility,
              Trust: result.trust === 'trusted' ? 'KB Labs Platform ✓' : 'community',
              ...(result.pageUrl ? { Page: result.pageUrl } : {}),
            },
            sections: [{ header: 'Install', items: [{ text: result.installCommand, truncate: 500 }] }],
            timing: Date.now() - t0,
          },
        ]);

        return result;
      } catch (err) {
        const failure = handleError(err, ctx.requestId);
        if (!flags.json) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.ui?.chain?.([
            { title: `Packed ${meta.name}@${meta.version}`, timing: packMs },
            {
              title: 'Publish failed',
              status: 'error',
              sections: [{ items: [message] }],
              timing: Date.now() - t0,
            },
          ]);
        }
        return failure;
      }
    },
  },
});
