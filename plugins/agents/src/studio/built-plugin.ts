import { buildCommands } from '../contracts/build-commands.js';
import type { Turn } from '../contracts/turn.js';

export function builtPlugin(turn?: Turn) {
  if (turn?.type !== 'assistant' || turn.status !== 'completed' || !turn.metadata.projectRootChanges) { return; }
  const slugs = new Set((turn.metadata.fileChanges ?? []).flatMap(change => {
    const slug = /^(?:\.\/)?\.kb\/plugins\/([a-z0-9-]+)\//.exec(change.filePath)?.[1];
    return slug && change.operation !== 'delete' ? [slug] : [];
  }));
  if (slugs.size !== 1) { return; }
  const [slug] = slugs;
  const dir = '.kb/plugins/' + slug;
  for (const step of [...turn.steps].reverse()) {
    if (step.type !== 'tool_use') { continue; }
    const changedPath = String(step.input.path).replace(/^\.\//, '');
    if (['fs_write', 'fs_patch', 'fs_replace', 'fs_delete'].includes(step.toolName)
      && changedPath.startsWith(dir + '/') && changedPath !== dir + '/README.md') { return; }
    if (step.toolName !== 'shell_exec') { continue; }
    const cmd = String(step.input.command).trim().replace(/^cd \.\//, 'cd ');
    const prefix = 'cd ' + dir + ' && ';
    const cwd = String(step.input.cwd).replace(/^\.\//, '').replace(/\/$/, '');
    if (cwd !== dir && !cmd.startsWith(prefix)) { continue; }
    const build = cmd.startsWith(prefix) ? cmd.slice(prefix.length) : cmd;
    // A separate artifact check can follow a redirected build. Its exit code
    // must reach the caller, even when a log inspection preceded it.
    const checked = /^(?:[\w./ -]+(?:'[\w -]+'[\w./ -]*)?;\s*)?node scripts\/verify-build\.mjs(?:\s*&&\s*[\w./ -]+)*$/.test(build);
    if (checked || buildCommands(build)) {
      return step.status === 'done' && step.success && !step.metadata?.exitCode ? slug : undefined;
    }
  }
}
