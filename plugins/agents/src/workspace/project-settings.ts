import type { ProjectSkill, InstructionFile, EffectiveInstructions } from '../contracts/project-settings.js';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { collectProjectInstructions, listProjectSkills, readProjectSkill } from '../core/prompt/project-instructions.js';
import { projectPath } from './project-files.js';
import { saveSkillOverride, skillOverrides } from './skill-state.js';

export function estimateTokens(content: string): number { return Math.ceil(content.length / 4); }

export function listSkillSettings(root: string, stateRoot = root): ProjectSkill[] {
  const overrides = skillOverrides(stateRoot);
  return listProjectSkills(root, true, stateRoot).flatMap(name => {
    const skill = readProjectSkill(root, name, true);
    if (!skill) { return []; }
    const frontmatter = /^---\s*\n([\s\S]*?)\n---/.exec(skill.content)?.[1] ?? '';
    const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? '';
    return [{ name, description, enabled: overrides[name] !== false, source: skill.path, tokenEstimate: estimateTokens(skill.content) }];
  });
}
export function setSkillEnabled(root: string, name: string, enabled: boolean, stateRoot = root) {
  if (typeof enabled !== 'boolean' || !readProjectSkill(root, name, true)) { throw new Error('Skill not found or invalid setting.'); }
  saveSkillOverride(stateRoot, name, enabled);
}
function instructionPath(root: string, path: string): string {
  if (typeof path !== 'string' || basename(path) !== 'AGENTS.md' || path.includes('\\')) { throw new Error('Choose an AGENTS.md file.'); }
  return projectPath(root, path);
}
export function readInstructionFile(root: string, path: string): InstructionFile & { content: string } {
  const file = instructionPath(root, path);
  const exists = existsSync(file);
  if (exists && !lstatSync(file).isFile()) { throw new Error('Expected an instruction file.'); }
  const content = exists ? readFileSync(file, 'utf8') : '';
  return { path, content, exists, tokenEstimate: estimateTokens(content) };
}
export function writeInstructionFile(root: string, path: string, content: string) {
  if (typeof content !== 'string' || content.length > 200000) { throw new Error('Instruction content must be at most 200,000 characters.'); }
  instructionPath(root, path);
  const file = projectPath(root, path, true);
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: existsSync(file) ? lstatSync(file).mode & 0o777 : 0o644 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
  return readInstructionFile(root, path);
}
export function listInstructionFiles(root: string) {
  const files: ReturnType<typeof readInstructionFile>[] = [];
  let visited = 0;
  function walk(dir: string) {
    if (++visited > 10000) { return; }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name === 'node_modules' || entry.name.startsWith('.')) { continue; }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); }
      else if (entry.isFile() && entry.name === 'AGENTS.md') { files.push(readInstructionFile(root, relative(root, path))); }
    }
  }
  walk(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
export function effectiveInstructions(root: string, path = ''): EffectiveInstructions {
  if (path) { projectPath(root, path); }
  const files = collectProjectInstructions(root, path);
  const content = files.map(file => file.content).join('\n\n');
  return { content, files: files.map(file => { const { path, exists, tokenEstimate } = readInstructionFile(root, file.path); return { path, exists, tokenEstimate }; }), tokenEstimate: estimateTokens(content) };
}
