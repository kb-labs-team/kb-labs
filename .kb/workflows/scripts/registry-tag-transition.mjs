import { execFileSync } from 'node:child_process';

/**
 * Move an already-verified package set to a registry dist-tag.
 *
 * Callers own candidate provenance, registry policy, package-byte verification,
 * and root selection. This function owns only the registry transition and its
 * best-effort rollback if a tag write fails.
 */
export function transitionRegistryTags({
  artifacts,
  registry,
  tag,
  env,
  runNpm = defaultRunNpm,
  sleep = sleepSync,
  warn = console.warn,
}) {
  // `npm dist-tag ls --json` ignores `--json`; `npm view ... dist-tags --json`
  // returns the same state in parseable JSON.
  const distTags = packageName => JSON.parse(
    runNpm(['view', packageName, 'dist-tags', '--json', '--registry', registry], env) || '{}',
  );

  // Capture the complete prior state before mutating any package tag.
  const previous = new Map();
  for (const artifact of artifacts) previous.set(artifact.name, distTags(artifact.name));

  const moved = [];
  try {
    for (const artifact of artifacts) {
      // Re-running a partially completed promotion is idempotent.
      if (previous.get(artifact.name)?.[tag] === artifact.version) continue;

      try {
        runNpm(['dist-tag', 'add', `${artifact.name}@${artifact.version}`, tag, '--registry', registry], env);
      } catch (error) {
        // A lost response can make npm report E409 after the write landed.
        let landed = false;
        for (let attempt = 0; attempt < 5 && !landed; attempt++) {
          if (attempt > 0) sleep(2000);
          landed = distTags(artifact.name)[tag] === artifact.version;
        }
        if (!landed) throw error;
      }

      moved.push(artifact.name);
      // A successful write can become visible later on a replicated registry.
      // Warn and continue; rolling back on stale reads would undo a valid write.
      let tags = {};
      let visible = false;
      for (let attempt = 0; attempt < 5 && !visible; attempt++) {
        if (attempt > 0) sleep(2000);
        tags = distTags(artifact.name);
        visible = tags[tag] === artifact.version;
      }
      if (!visible) {
        warn(`warning: ${artifact.name}@${tag} not yet visible as ${artifact.version} ` +
          `(saw ${tags[tag] ?? '<missing>'}) — npm dist-tag add reported success; ` +
          `this is registry replication lag, not a failed write.`);
      }
    }
  } catch (error) {
    rollbackRegistryTags(moved, previous, tag, registry, env, runNpm);
    throw error;
  }

  return { moved };
}

function rollbackRegistryTags(packages, previous, tag, registry, env, runNpm) {
  for (const packageName of packages.reverse()) {
    try {
      const prior = previous.get(packageName)?.[tag];
      if (prior) {
        runNpm(['dist-tag', 'add', `${packageName}@${prior}`, tag, '--registry', registry], env);
      } else {
        runNpm(['dist-tag', 'rm', packageName, tag, '--registry', registry], env);
      }
    } catch { /* best effort; the workflow failure preserves the evidence */ }
  }
}

function defaultRunNpm(args, env) {
  return execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
