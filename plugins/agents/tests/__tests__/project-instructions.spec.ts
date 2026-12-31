import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectProjectInstructions, readProjectSkill } from '../../src/core/prompt/project-instructions.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-instructions-'));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); } });

describe('checkout instructions', () => {
  // case: S-367.1
  it('loads only the target ancestry and identifies each origin', () => {
    const root = fixture();
    mkdirSync(join(root, 'src', 'feature'), { recursive: true });
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'AGENTS.md'), 'root rules');
    writeFileSync(join(root, 'src', 'AGENTS.md'), 'feature rules');
    writeFileSync(join(root, 'other', 'AGENTS.md'), 'unrelated rules');
    expect(collectProjectInstructions(root, 'src/feature/file.ts')).toEqual([
      { path: 'AGENTS.md', content: 'root rules' },
      { path: 'src/AGENTS.md', content: 'feature rules' },
    ]);
  });

  // case: S-367.2
  it('reads selected checkout skills and rejects missing or escaping skills', () => {
    const root = fixture();
    mkdirSync(join(root, '.agents', 'skills', 'example'), { recursive: true });
    writeFileSync(join(root, '.agents', 'skills', 'example', 'SKILL.md'), 'skill content');
    const other = fixture();
    writeFileSync(join(other, 'SKILL.md'), 'other checkout');
    symlinkSync(other, join(root, '.agents', 'skills', 'outside'));
    expect(readProjectSkill(root, 'example')).toEqual({ path: '.agents/skills/example/SKILL.md', content: 'skill content' });
    expect(readProjectSkill(root, 'missing')).toBeNull();
    expect(readProjectSkill(root, 'outside')).toBeNull();
    expect(readProjectSkill(root, '../example')).toBeNull();
  });
});

// case: S-491.29
it('explains automatic instruction delivery without losing the root rules', async () => {
  const {SystemPromptBuilder} = await import('../../src/core/prompt/system-prompt-builder.js');
  const root = fixture();
  writeFileSync(join(root, 'AGENTS.md'), 'Use the local test runner.');
  const prompt = await new SystemPromptBuilder().build({
    workingDir: root, responseMode: 'auto', isSubAgent: false, currentTask: 'Update the nested record',
  });
  expect(prompt).toContain('Use the local test runner.');
  expect(prompt).toContain('pause for new directory rules');
  expect(prompt).toContain('compatible parent rules');
});
