import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveRuntimeStatePath } from '@kb-labs/sdk';
import { projectPath } from './project-files.js';

function stateFile(root: string, create = false): string {
  const path = resolveRuntimeStatePath(root, ['agents', 'skill-settings.json']);
  if (create) { mkdirSync(dirname(path), { recursive: true }); }
  if (existsSync(dirname(path))) { return projectPath(dirname(path), 'skill-settings.json'); }
  return path;
}
export function skillOverrides(root: string): Record<string, boolean> {
  const path = stateFile(root);
  if (!existsSync(path)) { return {}; }
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid project skill settings.'); }
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
}
export function saveSkillOverride(root: string, name: string, enabled: boolean) {
  const overrides = skillOverrides(root);
  overrides[name] = enabled;
  writeFileSync(stateFile(root, true), JSON.stringify(overrides, null, 2) + '\n', 'utf8');
}
