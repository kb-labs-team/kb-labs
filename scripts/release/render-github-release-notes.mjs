#!/usr/bin/env node
/**
 * Render deterministic GitHub Release notes for KB Labs platform binary releases.
 *
 * Works both on shallow CI checkouts (via `gh api` releases/compare) and
 * locally against git history (`--source git`). Fail-safe: if history lookup
 * fails, writes clean metadata-rich fallback notes and exits 0.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const EXEC_MAX_BUFFER = 64 * 1024 * 1024;
const BINARIES_TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?-binaries$/;
const PLATFORM_TAG_RE = /^platform-v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const PRERELEASE_HINT_RE = /-(?:canary|rc|alpha|beta)\./i;
const MERGE_COMMIT_RE = /^Merge (?:pull request|branch|remote-tracking branch)\b/i;
const BUMP_COMMIT_RE = /^chore\(release\):\s*prepare platform and marketplace v/i;
const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;

const SECTION_ORDER = [
  ['feat', 'Features'],
  ['fix', 'Bug Fixes'],
  ['perf', 'Performance'],
  ['refactor', 'Refactoring'],
  ['docs', 'Documentation'],
  ['other', 'Other Changes'],
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      out[key] = 'true';
    } else {
      out[key] = val;
      i += 1;
    }
  }
  return out;
}

function isPrereleaseTag(tag, explicitFlag) {
  if (explicitFlag === true) return true;
  return PRERELEASE_HINT_RE.test(tag);
}

/**
 * Select the most recent prior release tag matching the channel.
 * Accepts either GitHub release objects (`{ tag_name, draft, prerelease }`)
 * or plain tag strings (ordered newest-first).
 */
export function selectPreviousReleaseTag(entries, options = {}) {
  const channel = options.channel === 'canary' ? 'canary' : 'stable';
  const currentTag = options.currentTag ?? '';

  const normalized = entries.map((entry) =>
    typeof entry === 'string'
      ? { tag: entry.trim(), draft: false, prerelease: false }
      : {
          tag: String(entry?.tag_name ?? '').trim(),
          draft: Boolean(entry?.draft),
          prerelease: Boolean(entry?.prerelease),
        },
  );

  const filterPool = (regex) =>
    normalized.filter((item) => {
      if (!item.tag || item.tag === currentTag || item.draft) return false;
      if (!regex.test(item.tag)) return false;
      if (channel === 'stable' && isPrereleaseTag(item.tag, item.prerelease)) return false;
      return true;
    });

  const binaryMatches = filterPool(BINARIES_TAG_RE);
  if (binaryMatches.length > 0) return binaryMatches[0].tag;

  const platformMatches = filterPool(PLATFORM_TAG_RE);
  if (platformMatches.length > 0) return platformMatches[0].tag;

  return null;
}

export function parseConventionalCommit(subject) {
  const clean = String(subject ?? '').trim().split(/\r?\n/, 1)[0].trim();
  const match = CONVENTIONAL_RE.exec(clean);
  if (!match) {
    return { type: 'other', scope: null, breaking: false, description: clean };
  }
  return {
    type: match[1].toLowerCase(),
    scope: match[2] ? match[2].trim() : null,
    breaking: Boolean(match[3]),
    description: match[4].trim(),
  };
}

function shouldSkipCommit(subject) {
  const clean = String(subject ?? '').trim();
  if (!clean) return true;
  if (MERGE_COMMIT_RE.test(clean)) return true;
  if (BUMP_COMMIT_RE.test(clean)) return true;
  return false;
}

function buildMetadataBlock({ version, channel, commit, candidateId, digest }) {
  const lines = [
    '### Release Metadata',
    '',
    `- **Version:** \`${version}\``,
    `- **Channel:** \`${channel}\``,
    ...(commit ? [`- **Commit:** \`${commit}\``] : []),
    ...(candidateId ? [`- **Candidate ID:** \`${candidateId}\``] : []),
    ...(digest ? [`- **Bundle Digest:** \`${digest}\``] : []),
  ];
  return lines.join('\n');
}

export function renderReleaseNotesMarkdown({
  repo,
  version,
  channel = 'stable',
  tag,
  prevTag = null,
  commit = '',
  candidateId = '',
  digest = '',
  commits = [],
}) {
  const groups = new Map(SECTION_ORDER.map(([key]) => [key, []]));
  const seen = new Set();

  for (const item of commits) {
    const sha = String(item?.sha ?? '').trim();
    const firstLine = String(item?.subject ?? item?.message ?? '').trim().split(/\r?\n/, 1)[0].trim();
    if (shouldSkipCommit(firstLine)) continue;
    const dedupeKey = sha || firstLine;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const parsed = parseConventionalCommit(firstLine);
    const bucket = groups.has(parsed.type) ? parsed.type : 'other';
    const scopePrefix = parsed.scope ? `**${parsed.scope}:** ` : '';
    const breakingTag = parsed.breaking ? ' [BREAKING]' : '';
    const shaSuffix = sha ? ` (\`${sha.slice(0, 7)}\`)` : '';
    groups.get(bucket).push(`- ${scopePrefix}${parsed.description}${breakingTag}${shaSuffix}`);
  }

  const lines = [`## KB Labs v${version} (${channel})`, ''];
  let hasChanges = false;
  for (const [key, title] of SECTION_ORDER) {
    const items = groups.get(key);
    if (!items || items.length === 0) continue;
    hasChanges = true;
    lines.push(`### ${title}`, '', ...items, '');
  }

  if (!hasChanges) {
    lines.push('_No user-facing commit entries found for this range._', '');
  }

  if (repo && prevTag && tag) {
    lines.push(`**Full Changelog:** https://github.com/${repo}/compare/${prevTag}...${tag}`, '');
  }

  lines.push(buildMetadataBlock({ version, channel, commit, candidateId, digest }), '');
  lines.push('_Published automatically via KB Labs `@kb-labs/release`._', '');

  return lines.join('\n');
}

export function buildFallbackNotes({
  version,
  channel = 'stable',
  commit = '',
  candidateId = '',
  digest = '',
}) {
  return [
    `## KB Labs v${version} (${channel})`,
    '',
    `Immutable release candidate \`${candidateId || version}\`.`,
    '',
    buildMetadataBlock({ version, channel, commit, candidateId, digest }),
    '',
    '_Published automatically via KB Labs `@kb-labs/release`._',
    '',
  ].join('\n');
}

function loadFromGitHub({ repo, channel, tag, commit, prevTagOverride }) {
  let prevTag = prevTagOverride || null;
  if (!prevTag) {
    const releasesRaw = execFileSync(
      'gh',
      ['api', `repos/${repo}/releases?per_page=50`, '--jq', '[.[] | {tag_name, draft, prerelease}]'],
      { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const releases = JSON.parse(releasesRaw);
    prevTag = selectPreviousReleaseTag(Array.isArray(releases) ? releases : [], {
      channel,
      currentTag: tag,
    });
  }
  if (!prevTag) return { prevTag: null, commits: [] };

  const compareRaw = execFileSync(
    'gh',
    [
      'api',
      `repos/${repo}/compare/${encodeURIComponent(prevTag)}...${encodeURIComponent(commit)}`,
      '--jq',
      '[(.commits // [])[] | {sha: .sha, subject: ((.commit.message // "") | split("\\n")[0])}]',
    ],
    { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const parsedCompare = JSON.parse(compareRaw);
  const commits = Array.isArray(parsedCompare)
    ? parsedCompare.map((entry) => ({
        sha: String(entry?.sha ?? ''),
        subject: String(entry?.subject ?? '').split(/\r?\n/, 1)[0],
      }))
    : (Array.isArray(parsedCompare?.commits) ? parsedCompare.commits : []).map((entry) => ({
        sha: String(entry?.sha ?? ''),
        subject: String(entry?.commit?.message ?? '').split(/\r?\n/, 1)[0],
      }));
  return { prevTag, commits };
}

function loadFromGit({ cwd, channel, tag, commit, prevTagOverride }) {
  let prevTag = prevTagOverride || null;
  if (!prevTag) {
    const tagsRaw = execFileSync(
      'git',
      ['tag', '--merged', commit, '--sort=-creatordate'],
      { cwd, encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const tags = tagsRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    prevTag = selectPreviousReleaseTag(tags, { channel, currentTag: tag });
  }
  if (!prevTag) return { prevTag: null, commits: [] };

  const logRaw = execFileSync(
    'git',
    ['log', '--no-merges', '--format=%H%x1f%s', `${prevTag}..${commit}`],
    { cwd, encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const commits = logRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf('\x1f');
      return {
        sha: idx >= 0 ? line.slice(0, idx) : '',
        subject: idx >= 0 ? line.slice(idx + 1) : line,
      };
    });
  return { prevTag, commits };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = args.repo || '';
  const version = args.version || 'unknown';
  const channel = args.channel || 'stable';
  const tag = args.tag || `v${version}-binaries`;
  const commit = args.commit || 'HEAD';
  const candidateId = args['candidate-id'] || '';
  const digest = args.digest || '';
  const prevTagOverride = args['prev-tag'] || '';
  const source = args.source || 'auto';
  const outPath = args.out || '';

  let markdown;
  try {
    let loaded = null;
    if (source === 'github' || (source === 'auto' && repo)) {
      try {
        loaded = loadFromGitHub({ repo, channel, tag, commit, prevTagOverride });
      } catch (ghErr) {
        if (source === 'github') throw ghErr;
        process.stderr.write(`[render-github-release-notes] gh api fallback to git: ${ghErr.message}\n`);
      }
    }
    if (!loaded && (source === 'git' || source === 'auto')) {
      loaded = loadFromGit({ cwd: process.cwd(), channel, tag, commit, prevTagOverride });
    }
    if (loaded) {
      markdown = renderReleaseNotesMarkdown({
        repo,
        version,
        channel,
        tag,
        prevTag: loaded.prevTag,
        commit,
        candidateId,
        digest,
        commits: loaded.commits,
      });
    } else {
      markdown = buildFallbackNotes({ version, channel, commit, candidateId, digest });
    }
  } catch (err) {
    process.stderr.write(`[render-github-release-notes] fallback notes due to error: ${err.message}\n`);
    markdown = buildFallbackNotes({ version, channel, commit, candidateId, digest });
  }

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown, 'utf8');
  } else {
    process.stdout.write(markdown);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
