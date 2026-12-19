import { execFileSync } from 'node:child_process';

const NPM_TIMEOUT_MS = 30_000;
const NPM_MAX_ATTEMPTS = 3;
const NPM_RETRY_BASE_MS = 2000;
const NPM_RETRY_MAX_MS = 5000;

function isTransientNpmError(error) {
  if (error?.killed === true) return true;
  const code = error?.code ?? '';
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(code)) return true;
  const text = `${error?.message ?? ''}\n${error?.stderr?.toString?.() ?? ''}\n${error?.stdout?.toString?.() ?? ''}`;
  if (/\b(?:E401|E403|E404|E409|EPUBLISHCONFLICT|ENEEDAUTH)\b|\bHTTP\s+(?:401|403|404)\b/i.test(text)) return false;
  return /\b(?:E429|E500|E502|E503|E504|429|500|502|503|504|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\b|too many requests|bad gateway|service unavailable|gateway timeout|timed?\s*out|connection reset|socket hang up|unexpected eof/i.test(text);
}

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
  requireVisible = false,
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
          try {
            landed = distTags(artifact.name)[tag] === artifact.version;
          } catch (readError) {
            if (!isTransientNpmError(readError)) throw readError;
          }
        }
        if (!landed) throw error;
      }

      moved.push(artifact.name);
      // Allow for registry replication before confirming the update.
      let tags = {};
      let visible = false;
      for (let attempt = 0; attempt < 5 && !visible; attempt++) {
        if (attempt > 0) sleep(2000);
        try {
          tags = distTags(artifact.name);
          visible = tags[tag] === artifact.version;
        } catch (readError) {
          if (!isTransientNpmError(readError)) throw readError;
        }
      }
      if (!visible) {
        const message = `${artifact.name}@${tag} not yet visible as ${artifact.version} (saw ${tags[tag] ?? '<missing>'})`;
        if (requireVisible) throw new Error(message);
        warn(`warning: ${message} — npm dist-tag add reported success; this is registry replication lag, not a failed write.`);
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
  for (let attempt = 1; ; attempt += 1) {
    try {
      return execFileSync('npm', args, { encoding: 'utf8', timeout: NPM_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
    } catch (error) {
      if (attempt >= NPM_MAX_ATTEMPTS || !isTransientNpmError(error)) throw error;
      const delayMs = Math.min(NPM_RETRY_MAX_MS, NPM_RETRY_BASE_MS * (2 ** (attempt - 1)));
      if (delayMs > 0) sleepSync(delayMs);
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
