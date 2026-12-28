/**
 * Deterministic Release Train Changelog generator.
 *
 * Reuses `src/changelog/changelog-generator.ts` and `src/changelog/git-range.ts`,
 * groups changes by artifact track (`platform`, `images`, `native`, `marketplace`)
 * and package, renders `## Breaking Changes` and `## Compatibility Matrix` directly
 * from the machine-readable `compatibilityMatrix`, supports optional LLM enhancement
 * with deterministic fallback, and seals `changelogSha256`.
 */

import { execFileSync } from 'node:child_process';
import { generateChangelog } from '../../changelog/changelog-generator.js';
import { resolveGitRange } from '../../changelog/git-range.js';
import { parseCommits } from '../../changelog/parser.js';
import type { Change } from '../../changelog/types.js';
import type {
  BreakingChangeEntry,
  CompatibilityMatrix,
  TrainChangelogOutput,
  TrainTrackKind,
} from '../../contracts/schema/train.schema.js';
import {
  assertNoCredentialFields,
  computeChangelogSha256,
  redactCredentialText,
} from './manifest.js';
import type { ReleaseBrandingConfig } from '../types.js';
import { DEFAULT_RELEASE_BRANDING } from '../../changelog/formatters/llm-markdown.js';
import { buildCompatibilityMatrix, classifyCompatibilityMatrix, isBreakingCommit, resolveBreakingChanges } from './planner.js';
import { findLatestPromotedTrain, saveTrainChangelog, saveTrainManifest } from './store.js';
import type { CommitSummaryInput, GenerateTrainChangelogInput } from './types.js';

const BINARIES_TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?-binaries$/;
const PLATFORM_TAG_RE = /^platform-v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const PRERELEASE_TAG_HINT_RE = /-(?:canary|rc|alpha|beta)\./i;

function resolveStableReleaseTag(cwd: string, commit: string): string | undefined {
  try {
    const raw = execFileSync(
      'git',
      ['tag', '--merged', `${commit}^`, '--sort=-creatordate'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const tags = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const pick = (re: RegExp) =>
      tags.find((tag) => re.test(tag) && !PRERELEASE_TAG_HINT_RE.test(tag));
    return pick(BINARIES_TAG_RE) ?? pick(PLATFORM_TAG_RE);
  } catch {
    return undefined;
  }
}

function classifyChangeTrack(change: {
  scope?: string;
  filesChanged?: string[];
  target?: string;
}): TrainTrackKind {
  const files = change.filesChanged ?? [];
  const scope = (change.scope ?? change.target ?? '').toLowerCase();

  if (scope.includes('native') || files.some((f) => f.startsWith('studio/native/'))) {
    return 'native';
  }
  if (
    scope.includes('docker') ||
    scope.includes('image') ||
    files.some((f) => f.endsWith('Dockerfile') || f.includes('prepare-platform-image-deploys'))
  ) {
    return 'images';
  }
  if (
    scope.includes('marketplace') ||
    scope.startsWith('@kb-labs/adapters-') ||
    files.some((f) => f.startsWith('adapters/') || f.startsWith('plugins/'))
  ) {
    return 'marketplace';
  }
  return 'platform';
}

function escapeMdCell(value: string | undefined): string {
  if (!value) {
    return '—';
  }
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Render the exact Markdown Compatibility Matrix table directly from the
 * machine-readable `CompatibilityMatrix` so both representations always match.
 */
export function renderCompatibilityMatrixMarkdown(matrix: CompatibilityMatrix): string {
  const classification = classifyCompatibilityMatrix(matrix);
  const lines: string[] = [
    '## Compatibility Matrix',
    '',
    `- **Platform version:** \`${matrix.platformVersion}\``,
    ...(matrix.sdkVersion ? [`- **SDK version:** \`${matrix.sdkVersion}\``] : []),
    `- **Classification:** \`${classification}\``,
    `- **Upgrade class:** \`${matrix.upgradeClass}\``,
    '',
    '| Target | Kind | Version | Platform Range | SDK Range | Status | Breaking | Migration Hint |',
    '|--------|------|---------|----------------|-----------|--------|----------|----------------|',
  ];

  for (const entry of matrix.entries) {
    lines.push(
      `| \`${escapeMdCell(entry.target)}\` | ${entry.kind} | \`${escapeMdCell(entry.version)}\` | \`${escapeMdCell(entry.platformRange)}\` | ${entry.sdkRange ? `\`${escapeMdCell(entry.sdkRange)}\`` : '—'} | ${entry.status} | ${entry.breaking ? 'yes' : 'no'} | ${escapeMdCell(entry.migrationHint)} |`,
    );
  }

  return lines.join('\n');
}

export interface RenderReleasePrBodyInput {
  version: string;
  channel: string;
  summary?: string;
  compatibilityMatrix: CompatibilityMatrix;
  breakingChanges?: BreakingChangeEntry[];
  changelogMarkdown?: string;
  branding?: ReleaseBrandingConfig;
  trainId?: string;
  commit?: string;
  planSha256?: string;
  changelogSha256?: string;
  workflowName?: string;
}

/**
 * Render a Release PR / GitHub Release body including CompatibilityMatrix
 * classification (`compatible` vs `breaking-migration`), breaking-change
 * callouts, provenance digests, and configurable KB Labs / `@kb-labs/release`
 * attribution for PR and release marketing visibility.
 */
export function renderReleasePrBody(input: RenderReleasePrBodyInput): string {
  const classification = classifyCompatibilityMatrix(input.compatibilityMatrix);
  const badge =
    classification === 'breaking-migration'
      ? '**Breaking Migration** (`breaking-migration`)'
      : '**Compatible Update** (`compatible`)';

  const toolName = input.branding?.toolName?.trim() || DEFAULT_RELEASE_BRANDING.toolName;
  const toolUrl = input.branding?.toolUrl?.trim() || DEFAULT_RELEASE_BRANDING.toolUrl;
  const productName = input.branding?.productName?.trim() || DEFAULT_RELEASE_BRANDING.productName;
  const orchestrator = input.workflowName?.trim()
    ? `[\`${toolName}\`](${toolUrl}) + \`${input.workflowName.trim()}\``
    : `[\`${toolName}\`](${toolUrl})`;

  const sections: string[] = [
    `# Release ${input.version} (${input.channel})`,
    '',
    `> Orchestrated by [**${productName}**](${toolUrl}) (${orchestrator}).`,
    '',
    `- **Compatibility:** ${badge}`,
    `- **Version:** \`${input.version}\``,
    `- **Channel:** \`${input.channel}\``,
  ];

  if (input.trainId?.trim()) {
    sections.push(`- **Train ID:** \`${input.trainId.trim()}\``);
  }
  if (input.commit?.trim()) {
    sections.push(`- **Commit:** \`${input.commit.trim()}\``);
  }
  if (input.planSha256?.trim()) {
    sections.push(`- **Plan SHA-256:** \`${input.planSha256.trim()}\``);
  }
  if (input.changelogSha256?.trim()) {
    sections.push(`- **Changelog SHA-256:** \`${input.changelogSha256.trim()}\``);
  }

  if (input.summary?.trim()) {
    sections.push('', input.summary.trim());
  }

  if (input.breakingChanges && input.breakingChanges.length > 0) {
    sections.push('', renderBreakingChangesMarkdown(input.breakingChanges));
  } else if (classification === 'breaking-migration') {
    sections.push(
      '',
      '## Breaking Changes',
      '',
      'At least one target in the Compatibility Matrix requires breaking-migration review.',
    );
  }

  sections.push('', renderCompatibilityMatrixMarkdown(input.compatibilityMatrix));

  if (input.changelogMarkdown?.trim()) {
    sections.push('', '## Changelog', '', input.changelogMarkdown.trim());
  }

  sections.push(
    '',
    '---',
    '',
    `*Prepared with [**${toolName}**](${toolUrl}) — ${productName}.*`,
  );

  return sections.join('\n');
}

export function renderBreakingChangesMarkdown(entries: BreakingChangeEntry[]): string {
  const breaking = entries.filter((e) => e.breaking);
  const overridden = entries.filter((e) => !e.breaking && e.source === 'explicit');

  const lines: string[] = ['## Breaking Changes', ''];
  if (breaking.length === 0) {
    lines.push('No breaking changes in this release train.');
  } else {
    for (const entry of breaking) {
      const hint = entry.migrationHint ? ` — Migration: ${entry.migrationHint}` : '';
      const reason = entry.reason ? `: ${entry.reason}` : '';
      lines.push(`- **${entry.target}** (${entry.source})${reason}${hint}`);
    }
  }

  if (overridden.length > 0) {
    lines.push('');
    lines.push('### Marked Non-Breaking (Explicit Override)');
    lines.push('');
    for (const entry of overridden) {
      const reason = entry.reason ? `: ${entry.reason}` : '';
      lines.push(`- **${entry.target}** (${entry.source})${reason}`);
    }
  }

  return lines.join('\n');
}

function renderTracksMarkdown(
  tracks: TrainChangelogOutput['json']['tracks'],
): string {
  const labels: Array<{ key: TrainTrackKind; title: string }> = [
    { key: 'platform', title: 'Platform' },
    { key: 'images', title: 'Container Images (GHCR)' },
    { key: 'native', title: 'Studio Native (macOS)' },
    { key: 'marketplace', title: 'Marketplace' },
  ];

  const sections: string[] = ['## Changes by Artifact Track'];
  for (const { key, title } of labels) {
    const items = tracks[key];
    sections.push('');
    sections.push(`### ${title}`);
    if (items.length === 0) {
      sections.push('');
      sections.push('_No recorded commits for this track._');
    } else {
      sections.push('');
      for (const item of items) {
        const prefix = item.scope ? `**${item.scope}**: ` : '';
        const flag = item.breaking ? ' [BREAKING]' : '';
        sections.push(`- \`${item.sha.slice(0, 7)}\` ${prefix}${item.subject}${flag}`);
      }
    }
  }
  return sections.join('\n');
}

function normalizeInputCommit(c: CommitSummaryInput): CommitSummaryInput {
  return c;
}

function mapGitChangeToSummary(change: Change): CommitSummaryInput {
  return {
    sha: change.sha,
    type: change.type,
    scope: change.scope,
    subject: change.subject,
    body: change.body,
    breaking: change.breaking,
    filesChanged: change.filesChanged,
  };
}

export async function generateTrainChangelog(
  input: GenerateTrainChangelogInput,
): Promise<TrainChangelogOutput> {
  assertNoCredentialFields(input.breakingChanges ?? []);

  const { plan, repoRoot, gitCwd = repoRoot, template, locale = 'en', useLlm = false, llm, logger } = input;

  // Resolve previous successful channel SHA if not explicitly provided.
  const previousPromoted =
    !input.from && !plan.previousCommit && repoRoot
      ? findLatestPromotedTrain(repoRoot, plan.channel)
      : null;

  let fromRef = input.from ?? plan.previousCommit ?? previousPromoted?.commit ?? plan.changelog.from;
  let toRef = input.to ?? plan.commit ?? plan.changelog.to;

  let commitSummaries: CommitSummaryInput[] = (input.commits ?? []).map(normalizeInputCommit);
  let packagesSummary: TrainChangelogOutput['json']['packages'] = [
    {
      name: 'platform',
      prev: previousPromoted?.version ?? plan.version,
      next: plan.version,
      bump: 'none',
      changeCount: 0,
    },
    ...plan.marketplace.published.map((pkg) => ({
      name: pkg.package,
      prev: pkg.previousVersion ?? '0.0.0',
      next: pkg.version,
      bump: 'patch',
      changeCount: 0,
    })),
  ];

  let usedLlm = false;
  let llmFallbackReason: string | undefined;
  let llmSummaryBlock = '';

  // Reuse `git-range.ts` and `changelog-generator.ts` when operating against a real git repo
  // and caller did not supply synthetic commits.
  if (input.commits === undefined && repoRoot && gitCwd) {
    try {
      const explicitFrom = input.from ?? plan.previousCommit ?? previousPromoted?.commit;
      const stableTagFrom =
        !explicitFrom && plan.channel === 'stable'
          ? resolveStableReleaseTag(gitCwd, input.to ?? plan.commit)
          : undefined;
      const resolvedRange = await resolveGitRange({
        cwd: gitCwd,
        from: explicitFrom ?? stableTagFrom,
        to: input.to ?? plan.commit,
        tagGlob: plan.channel === 'stable' ? 'platform-v*' : undefined,
      });
      fromRef = resolvedRange.from;
      toRef = resolvedRange.to;

      const generated = await generateChangelog({
        repoRoot,
        gitCwd,
        packages: [
          {
            name: '@kb-labs/platform',
            path: repoRoot,
            currentVersion: previousPromoted?.version ?? plan.version,
            nextVersion: plan.version,
            bump: 'minor',
          },
          ...plan.marketplace.published.map((pkg) => ({
            name: pkg.package,
            path: pkg.package,
            currentVersion: pkg.previousVersion ?? '0.0.0',
            nextVersion: pkg.version,
            bump: 'patch' as const,
          })),
        ],
        range: { from: fromRef, to: toRef },
        changelog: {
          template: template ?? (useLlm ? 'corporate-ai' : 'compact'),
          locale,
        },
        platform: useLlm && llm ? { llm, logger } : { logger },
      });

      commitSummaries = generated.changes.map(mapGitChangeToSummary);
      packagesSummary = generated.packages.map((pkg) => ({
        name: pkg.name,
        prev: pkg.prev,
        next: pkg.next,
        bump: pkg.bump,
        changeCount: pkg.changes.length,
      }));
    } catch (err) {
      llmFallbackReason = redactCredentialText(err instanceof Error ? err.message : String(err));
      logger?.warn?.('Train changelog template generation fell back to direct git commit parsing', {
        trainId: plan.trainId,
        reason: llmFallbackReason,
      });
      try {
        const parsed = await parseCommits({ cwd: gitCwd, from: fromRef, to: toRef });
        commitSummaries = parsed.map(mapGitChangeToSummary);
      } catch {
        // Keep empty deterministic summaries when git history is unavailable.
      }
    }
  }

  // Optional LLM summary enhancement with guaranteed deterministic fallback.
  if (useLlm && llm) {
    try {
      const prompt = [
        `Summarize release train ${plan.trainId} (${plan.channel}, v${plan.version}) concisely in 2-4 sentences.`,
        `Commits (${commitSummaries.length}):`,
        ...commitSummaries.slice(0, 30).map((c) => `- ${c.subject}`),
      ].join('\n');
      const response = await llm.complete(prompt);
      if (response.content.trim()) {
        usedLlm = true;
        llmSummaryBlock = response.content.trim();
      }
    } catch (err) {
      usedLlm = false;
      llmFallbackReason = redactCredentialText(err instanceof Error ? err.message : String(err));
      logger?.warn?.('LLM changelog enhancement unavailable; using deterministic fallback', {
        trainId: plan.trainId,
        reason: llmFallbackReason,
      });
    }
  } else if (useLlm && !llm) {
    llmFallbackReason = 'LLM service unavailable; using deterministic changelog';
  }

  // Merge plan's existing explicit overrides with any call-time overrides and commit-detected breaks.
  const planExplicitOverrides = plan.breakingChanges
    .filter((entry) => entry.source === 'explicit')
    .map((entry) => ({
      target: entry.target,
      breaking: entry.breaking,
      reason: entry.reason,
      migrationHint: entry.migrationHint,
    }));

  const breakingChanges = resolveBreakingChanges({
    commits: commitSummaries,
    overrides: [...planExplicitOverrides, ...(input.breakingChanges ?? [])],
  });

  // Preserve any plan-level breaking entries that were detected from semver when no commit/override replaced them.
  const seenTargets = new Set(breakingChanges.map((e) => e.target));
  for (const existing of plan.breakingChanges) {
    if (!seenTargets.has(existing.target)) {
      breakingChanges.push(existing);
    }
  }
  breakingChanges.sort((a, b) => a.target.localeCompare(b.target));

  // Recompute compatibility matrix whenever breaking changes are present or overridden.
  const compatibilityMatrix = buildCompatibilityMatrix({
    platformVersion: plan.version,
    sdkVersion: plan.compatibilityMatrix.sdkVersion,
    images: plan.images.images,
    nativeAssetsVersion: plan.native.version,
    marketplace: [...plan.marketplace.published, ...plan.marketplace.reused],
    breakingChanges,
  });

  // Group commits deterministically by artifact track.
  const tracks: TrainChangelogOutput['json']['tracks'] = {
    platform: [],
    images: [],
    native: [],
    marketplace: [],
  };

  for (const commit of [...commitSummaries].sort((a, b) => a.sha.localeCompare(b.sha))) {
    const track = classifyChangeTrack(commit);
    const targetKey = commit.target ?? commit.scope ?? 'platform';
    const explicitEntry = breakingChanges.find((b) => b.target === targetKey);
    const effectiveBreaking =
      explicitEntry && explicitEntry.source === 'explicit'
        ? explicitEntry.breaking
        : isBreakingCommit(commit);

    tracks[track].push({
      sha: commit.sha,
      type: commit.type ?? 'chore',
      ...(commit.scope ? { scope: commit.scope } : {}),
      subject: commit.subject,
      breaking: effectiveBreaking,
    });
  }

  // Update package change counts cleanly.
  packagesSummary = packagesSummary.map((pkg) => {
    const count =
      pkg.name === 'platform' || pkg.name === '@kb-labs/platform'
        ? tracks.platform.length
        : tracks.marketplace.filter((c) => c.scope === pkg.name || c.subject.includes(pkg.name)).length;
    return { ...pkg, changeCount: count || pkg.changeCount };
  });

  const mdSections: string[] = [
    `# Release Train ${plan.version} (${plan.channel})`,
    '',
    `- **Train ID:** \`${plan.trainId}\``,
    `- **Commit:** \`${plan.commit}\``,
    `- **Range:** \`${fromRef}..${toRef}\``,
    `- **Plan SHA-256:** \`${plan.planSha256}\``,
  ];

  if (llmSummaryBlock) {
    mdSections.push('', '## Summary', '', llmSummaryBlock);
  }

  mdSections.push('', renderBreakingChangesMarkdown(breakingChanges));
  mdSections.push('', renderCompatibilityMatrixMarkdown(compatibilityMatrix));
  mdSections.push('', renderTracksMarkdown(tracks));
  mdSections.push('', '---', '', `*Generated automatically by [**${DEFAULT_RELEASE_BRANDING.toolName}**](${DEFAULT_RELEASE_BRANDING.toolUrl}) — ${DEFAULT_RELEASE_BRANDING.productName}.*`);

  const markdown = mdSections.join('\n');

  const jsonPayload: TrainChangelogOutput['json'] = {
    trainId: plan.trainId,
    channel: plan.channel,
    version: plan.version,
    range: { from: fromRef, to: toRef },
    tracks,
    packages: packagesSummary,
    breakingChanges,
    compatibilityMatrix,
  };

  const changelogSha256 = computeChangelogSha256({
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    range: { from: fromRef, to: toRef },
    markdown,
    json: jsonPayload,
    breakingChanges,
    compatibilityMatrix,
  });

  const output: TrainChangelogOutput = {
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    range: { from: fromRef, to: toRef },
    usedLlm,
    ...(llmFallbackReason ? { llmFallbackReason } : {}),
    markdown,
    json: jsonPayload,
    breakingChanges,
    compatibilityMatrix,
    changelogSha256,
  };

  if (repoRoot) {
    saveTrainChangelog(repoRoot, output);
    const updatedManifest = {
      ...plan,
      changelog: {
        ...plan.changelog,
        sha256: changelogSha256,
      },
      state: plan.state === 'planned' ? ('changelog-ready' as const) : plan.state,
      updatedAt: new Date().toISOString(),
    };
    saveTrainManifest(repoRoot, updatedManifest);
  }

  return output;
}
