#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const STAMP_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/** Parse compact UTC timestamp `YYYYMMDDTHHMMSSZ` into epoch milliseconds. */
export function parseVerifyRefTimestampMs(ref) {
  const branch = String(ref ?? '').replace(/^refs\/heads\//, '');
  const suffix = branch.split('/').pop() ?? '';
  const created = suffix.split('-')[0] ?? '';
  const match = STAMP_RE.exec(created);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (!Number.isFinite(ms)) return null;
  // Reject overflowed calendar dates such as 20261345T000000Z.
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() + 1 !== Number(month) ||
    check.getUTCDate() !== Number(day) ||
    check.getUTCHours() !== Number(hour) ||
    check.getUTCMinutes() !== Number(minute) ||
    check.getUTCSeconds() !== Number(second)
  ) {
    return null;
  }
  return ms;
}

export function selectExpiredVerifyRefs(refs, { nowMs = Date.now(), maxAgeDays = 3 } = {}) {
  const cutoffMs = nowMs - maxAgeDays * 86_400_000;
  const expired = [];
  for (const fullRef of refs ?? []) {
    if (!String(fullRef).startsWith('refs/heads/verify/')) continue;
    const createdMs = parseVerifyRefTimestampMs(fullRef);
    if (createdMs !== null && createdMs < cutoffMs) {
      expired.push(String(fullRef).slice('refs/heads/'.length));
    }
  }
  return expired;
}

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || value === undefined) throw new Error(`Invalid flag: ${key}`);
    out[key.slice(2)] = value;
  }
  return out;
}

function main(argv) {
  const flags = parseFlags(argv);
  const repo = flags.repo;
  if (!repo) throw new Error('--repo is required');
  const maxAgeDays = flags['max-age-days'] ? Number(flags['max-age-days']) : 3;
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) throw new Error('--max-age-days must be positive');

  const raw = execFileSync('gh', ['api', '--paginate', `repos/${repo}/git/matching-refs/heads/verify/`, '--jq', '.[].ref'], {
    encoding: 'utf8',
  });
  const refs = raw.split(/\r?\n/).filter(Boolean);
  const expired = selectExpiredVerifyRefs(refs, { maxAgeDays });
  let deleted = 0;
  for (const branch of expired) {
    const encoded = branch.split('/').map(encodeURIComponent).join('%2F');
    execFileSync('gh', ['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${encoded}`], { stdio: 'inherit' });
    deleted += 1;
  }
  process.stdout.write(`Swept ${deleted}/${refs.length} verify ref(s) older than ${maxAgeDays} day(s).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`sweep-verify-refs: ${error.message}\n`);
    process.exitCode = 1;
  }
}
