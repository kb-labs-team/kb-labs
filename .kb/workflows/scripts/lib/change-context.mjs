import { execFileSync } from 'node:child_process';

function defaultRunGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function splitLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isTransientArtifact(file) {
  return file === 'PLAN.md' || file.startsWith('.kb/run-artifacts/') || file.startsWith('.kb/ai-review/');
}

function resolveMergeBase(cwd, baseBranch, runGit) {
  const candidates = [`origin/${baseBranch}`, 'origin/master', 'origin/main', baseBranch];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const mergeBase = runGit(['merge-base', 'HEAD', candidate], cwd);
    if (mergeBase) return mergeBase;
  }
  return '';
}

export function resolveChangeContext({
  cwd = process.cwd(),
  baseBranch = process.env.BASE_BRANCH || 'master',
  runGit = defaultRunGit,
} = {}) {
  const trackedDirty = splitLines(runGit(['diff', '--name-only', 'HEAD'], cwd)).filter(
    (file) => !isTransientArtifact(file),
  );
  const untrackedDirty = splitLines(
    runGit(['ls-files', '--others', '--exclude-standard'], cwd),
  ).filter((file) => !isTransientArtifact(file));
  const uncommittedFiles = [...new Set([...trackedDirty, ...untrackedDirty])];

  const mergeBase = resolveMergeBase(cwd, baseBranch, runGit);
  const mode = uncommittedFiles.length > 0 ? 'working-tree' : 'pull-request';
  const range = mergeBase ? `${mergeBase}...HEAD` : 'HEAD~1...HEAD';
  const diffArgs = mode === 'working-tree' ? ['HEAD'] : [range];
  const kbDevkitBaseRef = mergeBase ? `${mergeBase}...HEAD` : mode === 'working-tree' ? 'HEAD' : range;

  const changedFiles =
    mode === 'working-tree'
      ? uncommittedFiles
      : splitLines(runGit(['diff', '--name-only', range], cwd)).filter(
          (file) => !isTransientArtifact(file),
        );

  const diffStat = runGit(['diff', ...diffArgs, '--stat'], cwd);

  return {
    mode,
    baseBranch,
    mergeBase,
    kbDevkitBaseRef,
    changedFiles,
    diffStat,
    getDiffPatch(maxLines = 500) {
      const patch = runGit(['diff', ...diffArgs], cwd);
      if (!patch || !Number.isFinite(maxLines) || maxLines <= 0) return patch;
      return patch.split('\n').slice(0, maxLines).join('\n');
    },
  };
}
