import { SystemPromptBuilder } from '../../src/core/prompt/system-prompt-builder.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, linkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listProjectSkills, readProjectSkill } from '../../src/core/prompt/project-instructions.js';
import { listSkillSettings, setSkillEnabled, listInstructionFiles, readInstructionFile, writeInstructionFile, effectiveInstructions } from '../../src/workspace/project-settings.js';

const roots: string[] = [];
function root() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-settings-'));
  roots.push(dir);
  return dir;
}
beforeEach(() => { vi.stubEnv('KB_HOME', join(root(), 'kb-home')); });
afterEach(() => { vi.unstubAllEnvs(); for (const dir of roots.splice(0)) { rmSync(dir, { recursive: true, force: true }); } });
describe('project agent settings', () => {
  // case: S-374.1
  it('filters disabled skills from discovery and explicit selection', () => {
    const dir = root();
    mkdirSync(join(dir, '.agents/skills/example'), { recursive: true });
    writeFileSync(join(dir, '.agents/skills/example/SKILL.md'), '---\nname: example\ndescription: Example skill\n---\nInstructions');
    expect(listSkillSettings(dir)[0]).toMatchObject({ name: 'example', description: 'Example skill', enabled: true });
    setSkillEnabled(dir, 'example', false);
    expect(listProjectSkills(dir)).toEqual([]);
    expect(readProjectSkill(dir, 'example')).toBeNull();
    setSkillEnabled(dir, 'example', true);
    expect(listProjectSkills(dir)).toEqual(['example']);
  });
  // case: S-374.2
  it('advertises enabled skill descriptions without inserting full skill content', async () => {
    const dir = root();
    mkdirSync(join(dir, '.agents/skills/example'), { recursive: true });
    writeFileSync(join(dir, '.agents/skills/example/SKILL.md'), '---\nname: example\ndescription: Example skill\n---\nPRIVATE_SKILL_BODY');
    const sections = await new SystemPromptBuilder().buildWithSources({ workingDir: dir, responseMode: 'auto', isSubAgent: false });
    const skills = sections.find(section => section.name === 'Available skills');
    expect(skills?.text).toContain('Example skill');
    expect(skills?.text).not.toContain('PRIVATE_SKILL_BODY');
  });
  // case: S-374.2
  it('limits instruction edits and effective ancestry to the project', () => {
    const dir = root();
    mkdirSync(join(dir, 'src'));
    writeInstructionFile(dir, 'AGENTS.md', 'root rules');
    writeInstructionFile(dir, 'src/AGENTS.md', 'source rules');
    expect(listInstructionFiles(dir).map(f => f.path)).toEqual(['AGENTS.md', 'src/AGENTS.md']);
    expect(effectiveInstructions(dir, 'src/file.ts').content).toContain('source rules');
    expect(readInstructionFile(dir, 'src/AGENTS.md')).toMatchObject({ content: 'source rules', exists: true });
    expect(() => writeInstructionFile(dir, '../AGENTS.md', 'bad')).toThrow();
    expect(() => writeInstructionFile(dir, 'src/file.ts', 'bad')).toThrow();
    const outside = root();
    symlinkSync(outside, join(dir, 'outside'));
    expect(() => writeInstructionFile(dir, 'outside/AGENTS.md', 'bad')).toThrow();
    expect(() => readInstructionFile(dir, 'outside/AGENTS.md')).toThrow();
  });
  // case: S-374.2
  it('does not modify files outside the project through hard links', () => {
    const dir = root();
    const outside = root();
    const external = join(outside, 'private.txt');
    writeFileSync(external, 'private');
    linkSync(external, join(dir, 'AGENTS.md'));
    writeInstructionFile(dir, 'AGENTS.md', 'new rules');
    expect(readFileSync(external, 'utf8')).toBe('private');
  });
});
