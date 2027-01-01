import { listSkillSettings } from '../../workspace/project-settings.js';
import type { PromptSection } from '../planning/context-snapshot.js';
import { readProjectSkill } from './project-instructions.js';

export function skillPromptSections(root: string, task = '', stateRoot = root, canRead = true): PromptSection[] {
  const parts: PromptSection[] = [];
  if (canRead) {
    const skills = listSkillSettings(root, stateRoot).filter(skill => skill.enabled);
    const descriptions = skills.map(skill => `- $${skill.name}: ${skill.description.slice(0, 240)}`);
    if (descriptions.length) {
      parts.push({
        kind: 'skills', name: 'Available skills',
        text: ['# Project skills', ...descriptions,
          'When a task matches, load its guide first with skill_read by name unless already included. Skills grant no permissions.',
        ].join('\n'),
      });
    }
  }
  const names = new Set(Array.from(task.matchAll(/\$([a-zA-Z0-9][a-zA-Z0-9_-]*)/g), match => match[1]!));
  for (const name of names) {
    const skill = readProjectSkill(root, name, false, stateRoot);
    parts.push({ kind: 'skills', name: skill?.path ?? name,
      text: skill ? `# Project skill (${skill.path})\n${skill.content}` : `# Project skill unavailable\n${name}` });
  }
  return parts;
}
