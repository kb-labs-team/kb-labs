// Bundle the canonical guides at build time. An installed plugin has no workspace checkout.
import createPlugin from '../../../../../.agents/skills/kb-labs-create-plugin/SKILL.md?raw';
import workflow from '../../../../../.agents/skills/kb-labs-workflow/SKILL.md?raw';

export const platformSkills: ReadonlyMap<string, string> = new Map([
  ['kb-labs-create-plugin', createPlugin],
  ['kb-labs-workflow', workflow],
]);
