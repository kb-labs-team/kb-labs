import { loadEntity, resolveBlocks, runValidator } from '@kb-labs/scaffold-core';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { renderScaffold, resolveTemplatesRoot } from './commands/scaffold.js';

export interface PluginScaffoldPreviewInput {
  name: string;
  blocks?: string[];
  scope?: string;
  mode?: 'in-workspace' | 'standalone';
}

/** Input errors reported to callers with the generator's own constraints. */
export class ScaffoldPreviewInputError extends Error {
  constructor(public readonly path: string, public readonly expected: string) {
    super(`${path}: ${expected}`);
  }
}

/** Read the same definitions used by the scaffold renderer. */
export async function pluginScaffoldOptions() {
  const entity = await loadEntity(await resolveTemplatesRoot(import.meta.url), 'plugin');
  return {
    blocks: entity.blocks.map(block => block.id).sort(),
    modes: entity.variables.find(variable => variable.name === 'mode')?.choices?.map(choice => choice.value) ?? [],
  };
}

/** Render the same plugin templates as scaffold run without writing files. */
export async function previewPluginScaffold(input: PluginScaffoldPreviewInput): Promise<{
  command: string;
  outRoot: string;
  blocks: string[];
  files: string[];
  cliCommands: string[];
  studioPages: Array<{ id: string; title: string; route: string; entry: string; icon?: string; order?: number }>;
  studioRemote?: string;
  menuTargets: string[];
  generator: string;
}> {
  const problem = runValidator('npmName', input.name);
  if (problem) { throw new ScaffoldPreviewInputError('name', problem); }
  if (input.scope !== undefined) {
    const scopeProblem = runValidator('npmScope', input.scope);
    if (scopeProblem) { throw new ScaffoldPreviewInputError('scope', scopeProblem); }
  }
  const entity = await loadEntity(await resolveTemplatesRoot(import.meta.url), 'plugin');
  const modes = entity.variables.find(variable => variable.name === 'mode')?.choices?.map(choice => choice.value) ?? [];
  if (input.mode !== undefined && !modes.includes(input.mode)) {
    throw new ScaffoldPreviewInputError('mode', modes.join(' or '));
  }
  if (input.blocks !== undefined) {
    try { resolveBlocks(entity.blocks, input.blocks); }
    catch {
      throw new ScaffoldPreviewInputError('blocks',
        `Invalid block selection. Available blocks: ${entity.blocks.map(block => block.id).sort().join(', ')}`);
    }
  }
  const { result, selectedBlocks: blocks } = await renderScaffold(
    await resolveTemplatesRoot(import.meta.url), 'plugin', input.name,
    { blocks: input.blocks?.join(','), scope: input.scope, mode: input.mode },
  );
  const manifest = result.manifest as Pick<ManifestV3, 'cli' | 'studio'>;
  const quote = (value: string) => /^[a-zA-Z0-9@,._/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  const command = [
    'kb scaffold run plugin', quote(input.name), '--blocks', quote(blocks.join(',')),
    ...(input.scope !== undefined ? ['--scope', quote(input.scope)] : []),
    ...(input.mode ? ['--mode', quote(input.mode)] : []), '--dry-run',
  ].join(' ');
  return {
    command, outRoot: result.outRoot, blocks: result.blocks.map(block => block.id),
    files: result.files.map(file => file.path).sort(),
    cliCommands: manifest.cli?.commands?.map(command => command.path) ?? [],
    studioPages: manifest.studio?.pages ?? [],
    studioRemote: result.files.find(file => file.path === 'rspack.studio.config.mjs')?.contents.slice(0, 2048),
    menuTargets: manifest.studio?.menus?.map(menu => menu.target) ?? [],
    generator: 'cli/scaffold/entry/src/commands/scaffold.ts (renderScaffold, shared with CLI dry-run)',
  };
}
