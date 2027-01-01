import { platformSkills } from './platform-skills.js';
import { skillOverrides } from '../../workspace/skill-state.js';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface ProjectInstruction { path: string; content: string }

function safeFile(root: string, file: string): string | null {
  try {
    const base = realpathSync(root);
    const candidate = realpathSync(resolve(base, file));
    const rel = relative(base, candidate);
    return rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel) && lstatSync(candidate).isFile()
      ? candidate : null;
  } catch { return null; }
}

export function collectProjectInstructions(root: string, target = ''): ProjectInstruction[] {
  let base: string;
  if (!root || typeof root !== 'string') { return []; }
  try { base = realpathSync(root); } catch { return []; }
  if (typeof base !== 'string' || !base) { return []; }
  const absolute = resolve(base, target);
  const rel = relative(base, absolute);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) { return []; }
  let dir = absolute;
  try { if (!lstatSync(dir).isDirectory()) { dir = dirname(dir); } } catch { dir = dirname(dir); }
  const directories = [base];
  const sub = relative(base, dir);
  if (sub && sub !== '..' && !sub.startsWith('..' + sep)) {
    let cursor = base;
    for (const part of sub.split(sep)) { cursor = join(cursor, part); directories.push(cursor); }
  }
  const result: ProjectInstruction[] = [];
  for (const directory of directories) {
    const file = safeFile(base, join(directory, 'AGENTS.md'));
    if (!file) { continue; }
    try {
      const content = readFileSync(file, 'utf8').trim();
      if (content) { result.push({ path: relative(base, join(directory, 'AGENTS.md')), content }); }
    } catch { /* An unreadable instruction file is unavailable. */ }
  }
  return result;
}

export function readProjectSkill(root: string, name: string, includeDisabled = false, stateRoot = root): ProjectInstruction | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) { return null; }
  if (!includeDisabled && skillOverrides(stateRoot)[name] === false) { return null; }
  const path = join('.agents', 'skills', name, 'SKILL.md');
  const file = safeFile(root, path);
  if (!file) {
    const content = platformSkills.get(name);
    return content ? { path: `platform/${name}/SKILL.md`, content } : null;
  }
  try { return { path, content: readFileSync(file, 'utf8') }; } catch { return null; }
}

export function listProjectSkills(root: string, includeDisabled = false, stateRoot = root): string[] {
  const names = new Set(platformSkills.keys());
  try {
    for (const name of readdirSync(join(root, '.agents', 'skills'))) { names.add(name); }
  } catch { /* Projects do not need a local skill directory. */ }
  return [...names].filter(name => readProjectSkill(root, name, includeDisabled, stateRoot) !== null).sort();
}
