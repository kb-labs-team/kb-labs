import { buildCommands } from '../contracts/build-commands.js';
import type { Turn } from '../contracts/turn.js';

export function changedPlugin(turn?: Turn) {
  if (turn?.type !== 'assistant' || turn.status !== 'completed' || !turn.metadata.projectRootChanges) { return; }
  const slugs = new Set((turn.metadata.fileChanges ?? []).flatMap(change => {
    const slug = /^(?:\.\/)?\.kb\/plugins\/([a-z0-9-]+)\//.exec(change.filePath)?.[1];
    return slug && change.operation !== 'delete' ? [slug] : [];
  }));
  if (slugs.size !== 1) { return; }
  return [...slugs][0];
}

// Only Host knows the canonical folder for the registered project. A matching
// slug in another checkout is not evidence that the reviewed folder was built.
export function builtPlugin(turn?: Turn, reviewedPath?: string) {
  const slug = changedPlugin(turn);
  if (!turn || !slug) { return; }
  const dir = '.kb/plugins/' + slug;
  const relative = (path: string) => reviewedPath && (path === reviewedPath || path.startsWith(reviewedPath + '/'))
    ? dir + path.slice(reviewedPath.length) : path;
  for (const step of [...turn.steps].reverse()) {
    if (step.type !== 'tool_use') { continue; }
    const changedPath = relative(String(step.input.path)).replace(/^\.\//, '');
    if (['fs_write', 'fs_patch', 'fs_replace', 'fs_delete'].includes(step.toolName)
      && changedPath.startsWith(dir + '/') && changedPath !== dir + '/README.md') { return; }
    if (step.toolName !== 'shell_exec') { continue; }
    const cmd = String(step.input.command).trim().replace(/^cd \.\//, 'cd ');
    const prefix = 'cd ' + dir + ' && ';
    const cwd = String(step.input.cwd).replace(/^\.\//, '').replace(/\/$/, '');
    if (relative(cwd) !== dir && !cmd.startsWith(prefix)) { continue; }
    const build = cmd.startsWith(prefix) ? cmd.slice(prefix.length) : cmd;
    // A separate artifact check can follow a redirected build. Its exit code
    // must reach the caller, even when a log inspection preceded it.
    const checked = /^(?:[\w./ -]+(?:'[\w -]+'[\w./ -]*)?;\s*)?node scripts\/verify-build\.mjs(?:\s*&&\s*[\w./ -]+)*$/.test(build);
    if (checked || buildCommands(build)) {
      return step.status === 'done' && step.success && !step.metadata?.exitCode ? slug : undefined;
    }
  }
}
