import { createToolRegistry } from '../../src/tools/tools/index.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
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
  // case: S-374.10
  it('ships a lazy catalog on an empty checkout and reads only enabled names', async () => {
    const workingDir = root();
    const name = 'kb-labs-create-plugin';
    const registry = createToolRegistry({ workingDir });
    const skill = createCoreToolPack(registry).tools.find(tool => tool.definition.function.name === 'skill_read');
    expect(skill?.readOnly).toBe(true);
    const build = (currentTask: string) => new SystemPromptBuilder().buildWithSources({
      workingDir, currentTask, responseMode: 'auto', isSubAgent: false,
    });
    const initial = await build('Review configuration');
    expect(initial.find(section => section.name === 'Available skills')?.text).toContain('$kb-labs-workflow');
    expect(JSON.stringify(initial)).not.toContain('kb scaffold run plugin');
    expect(JSON.stringify(initial)).not.toContain('kb workflow runs logs');
    const workflow = await registry.execute('skill_read', { name: 'kb-labs-workflow' });
    expect(workflow.output).toContain('hello.yml');
    expect(workflow.output).toContain('kb workflow lint');
    expect(workflow.output).toContain('workflow__workflow_runs_logs');
    expect(workflow.output).toContain('kb workflow runs logs');
    const selected = await build('$kb-labs-create-plugin and $kb-labs-create-plugin');
    expect(selected.filter(section => section.text.includes('kb scaffold run plugin'))).toHaveLength(1);
    expect((await registry.execute('skill_read', { name })).output).toContain('npm run verify');
    expect((await registry.execute('skill_read', { name: '../other' })).success).toBe(false);
    expect((await registry.execute('skill_read', { name: 'constructor' })).success).toBe(false);
    setSkillEnabled(workingDir, name, false);
    expect((await registry.execute('skill_read', { name })).success).toBe(false);
    expect(JSON.stringify(await build('$kb-labs-create-plugin'))).not.toContain('kb scaffold run plugin');
    expect(listProjectSkills(root())).toContain(name);
  });
  // case: S-374.10
  it('uses the checkout copy once and honors settings from the session project', async () => {
    const dir = root();
    const owner = root();
    const name = 'kb-labs-workflow';
    const relative = '.agents/skills/' + name;
    mkdirSync(join(dir, relative), { recursive: true });
    writeFileSync(join(dir, relative, 'SKILL.md'), '---\ndescription: Local procedure\n---\nLocal only.');
    expect(listSkillSettings(dir, owner).filter(item => item.name === name))
      .toEqual([expect.objectContaining({ source: relative + '/SKILL.md', description: 'Local procedure' })]);
    const registry = createToolRegistry({ workingDir: dir, sessionRootDir: owner });
    expect((await registry.execute('skill_read', { name })).output).toContain('Local only.');
    setSkillEnabled(owner, name, false);
    expect((await registry.execute('skill_read', { name })).success).toBe(false);
    expect(listProjectSkills(dir, false, owner)).not.toContain(name);
    expect(listProjectSkills(dir)).toContain(name);
  });
  // case: S-374.1
  it('filters disabled skills from discovery and explicit selection', () => {
    const dir = root();
    mkdirSync(join(dir, '.agents/skills/example'), { recursive: true });
    writeFileSync(join(dir, '.agents/skills/example/SKILL.md'), '---\nname: example\ndescription: Example skill\n---\nInstructions');
    expect(listSkillSettings(dir)[0]).toMatchObject({ name: 'example', description: 'Example skill', enabled: true });
    setSkillEnabled(dir, 'example', false);
    expect(listProjectSkills(dir)).not.toContain('example');
    expect(readProjectSkill(dir, 'example')).toBeNull();
    setSkillEnabled(dir, 'example', true);
    expect(listProjectSkills(dir)).toContain('example');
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
