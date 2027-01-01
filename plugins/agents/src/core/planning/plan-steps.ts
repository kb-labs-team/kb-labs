interface StepGroup {
  title: string;
  description: string;
  actions: string[];
}

/** Parse the documented Plan headings. Only list items in execution sections
 * are actions. Examples and surrounding explanatory sections stay prose. */
export function readPlanSteps(markdown: string): StepGroup[] {
  const groups: StepGroup[] = [];
  let active: StepGroup | undefined;
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) { fence = undefined; }
      continue;
    }
    if (marker) { fence = marker; continue; }

    const heading = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const title = heading[2]!;
      const level = heading[1]!.length;
      const section = level === 2 && /^(?:steps?|execution plan|phases?)\b/i.test(title);
      if (section || (level === 3 && active)) {
        active = { title, description: '', actions: [] };
        groups.push(active);
      } else {
        active = undefined;
      }
      continue;
    }
    if (!active) { continue; }
    const action = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/.exec(line)?.[1]?.trim();
    if (action) { active.actions.push(action); }
    else if (!active.description) { active.description = line.trim(); }
  }
  return groups.filter(group => group.actions.length > 0);
}
