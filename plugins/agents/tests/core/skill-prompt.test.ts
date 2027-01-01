import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { skillPromptSections } from '../../src/core/prompt/skill-prompt.js';
import { setSkillEnabled } from '../../src/workspace/project-settings.js';

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-skill-prompt-'));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, description: string, body: string): void {
  const skillDir = path.join(root, '.agents', 'skills', name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: "${description}"\n---\n${body}\n`,
    'utf8',
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('skillPromptSections', () => {
  it('lists enabled skills with descriptions truncated to 240 characters', () => {
    const root = createTempProject();
    const stateRoot = createTempProject();
    const longDesc = 'd'.repeat(300);
    writeSkill(root, 'alpha-skill', longDesc, 'Follow alpha steps.');
    writeSkill(root, 'disabled-skill', 'Should be hidden', 'Hidden body.');
    setSkillEnabled(root, 'disabled-skill', false, stateRoot);

    const sections = skillPromptSections(root, '', stateRoot, true);
    const available = sections.find(section => section.name === 'Available skills');

    expect(available).toBeDefined();
    expect(available?.kind).toBe('skills');
    expect(available?.text).toContain(`- $alpha-skill: ${'d'.repeat(240)}`);
    expect(available?.text).not.toContain('d'.repeat(241));
    expect(available?.text).not.toContain('$disabled-skill');
    expect(available?.text).toContain('Skills grant no permissions.');
  });

  it('omits the Available skills index when canRead is false', () => {
    const root = createTempProject();
    writeSkill(root, 'alpha-skill', 'Alpha desc', 'Alpha body.');

    const sections = skillPromptSections(root, 'Use $alpha-skill now', root, false);

    expect(sections.find(section => section.name === 'Available skills')).toBeUndefined();
    expect(sections).toHaveLength(1);
    expect(sections[0]).toEqual({
      kind: 'skills',
      name: path.join('.agents', 'skills', 'alpha-skill', 'SKILL.md'),
      text: expect.stringContaining('# Project skill (.agents/skills/alpha-skill/SKILL.md)'),
    });
  });

  it('deduplicates referenced skills and reports unavailable or disabled skills explicitly', () => {
    const root = createTempProject();
    const stateRoot = createTempProject();
    writeSkill(root, 'beta-skill', 'Beta desc', 'Beta instructions.');
    setSkillEnabled(root, 'beta-skill', false, stateRoot);

    const sections = skillPromptSections(
      root,
      'Run $missing-one, then $beta-skill, then $missing-one again',
      stateRoot,
      false,
    );

    expect(sections).toEqual([
      {
        kind: 'skills',
        name: 'missing-one',
        text: '# Project skill unavailable\nmissing-one',
      },
      {
        kind: 'skills',
        name: 'beta-skill',
        text: '# Project skill unavailable\nbeta-skill',
      },
    ]);
  });

  it('resolves bundled platform skills when referenced by $name', () => {
    const root = createTempProject();

    const sections = skillPromptSections(root, 'Check $kb-labs-workflow', root, false);

    expect(sections).toHaveLength(1);
    expect(sections[0]?.name).toBe('platform/kb-labs-workflow/SKILL.md');
    expect(sections[0]?.text).toContain('# Project skill (platform/kb-labs-workflow/SKILL.md)');
  });
});
