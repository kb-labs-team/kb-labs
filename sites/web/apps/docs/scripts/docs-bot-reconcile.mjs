export const BOT_MARKER = '<!-- docs-bot-v1 -->';
export const REVIEW_MARKER = '<!-- docs-bot-review-v1 -->';

const THREAD_MARKER_RE = /<!--\s*docs-bot-thread:([^\s>]+)\s*-->/;
const LEGACY_THREAD_SLUG_RE = /Check doc page:\*\* \[`([^`]+)`\]/;

export function threadMarker(slug) {
  return `<!-- docs-bot-thread:${slug} -->`;
}

export function extractThreadSlug(body) {
  if (!body) return null;
  const markerMatch = body.match(THREAD_MARKER_RE);
  if (markerMatch) return markerMatch[1];
  const legacyMatch = body.match(LEGACY_THREAD_SLUG_RE);
  if (legacyMatch) return legacyMatch[1];
  return null;
}

export function isPageUpdatedInFiles(page, fileSet) {
  if (page.slug?.endsWith('.md') && fileSet.has(page.slug)) {
    return true;
  }
  if (fileSet.has(`sites/web/apps/docs/content/en/${page.slug}.mdx`)) {
    return true;
  }
  const refs = page.sourceReferences ?? [];
  if (refs.some((r) => r.startsWith('C4Diagram:')) && fileSet.has('sites/web/apps/docs/lib/c4-diagrams.ts')) {
    return true;
  }
  if (refs.includes('CliReference') && fileSet.has('sites/web/apps/docs/generated/cli-reference.json')) {
    return true;
  }
  if (refs.includes('ErrorCatalog') && fileSet.has('sites/web/apps/docs/generated/errors-catalog.json')) {
    return true;
  }
  if (refs.some((r) => r.startsWith('SdkExports:')) && fileSet.has('sites/web/apps/docs/generated/sdk-exports.json')) {
    return true;
  }
  for (const ref of refs) {
    if (ref.startsWith('CodeSnippet:')) {
      const snippetRel = ref.slice('CodeSnippet:'.length);
      if (fileSet.has(`sites/web/apps/docs/snippets/${snippetRel}`)) {
        return true;
      }
    }
  }
  return false;
}

export function findPatchPosition(patch) {
  if (!patch) return 1;
  const patchLines = patch.split('\n');
  return Math.max(
    1,
    patchLines.reduce((last, line, idx) => (line.startsWith('+') ? idx : last), 1),
  );
}

function buildThreadBody(page, owner, repo) {
  const isRepoDoc = page.slug?.endsWith('.md');
  const openUrl = isRepoDoc
    ? `https://github.com/${owner}/${repo}/blob/master/${page.slug}`
    : `https://docs.kblabs.ru${page.docPath}`;
  const editPath = isRepoDoc ? page.slug : `sites/web/apps/docs/content/en/${page.slug}.mdx`;
  const editUrl = `https://github.com/${owner}/${repo}/edit/master/${editPath}`;

  let matchReason;
  if (page.matchKind === 'exact') {
    const refs = (page.sourceReferences ?? []).map((ref) => `\`${ref}\``).join(', ');
    matchReason = `This page has an explicit source reference to this file${refs ? ` (${refs})` : ''}.`;
  } else if (page.matchKind === 'case-ref') {
    const refs = (page.sourceReferences ?? []).map((ref) => `\`${ref}\``).join(', ');
    matchReason = `This file is a product scenario referenced by this page${refs ? ` (${refs})` : ''}.`;
  } else {
    matchReason = `This file matches ownership zone \`${page.matchedOwner}\` (a review hint, not proof of a direct dependency).`;
  }

  return [
    `📚 **Check doc page:** [\`${page.slug}\`](${openUrl})`,
    '',
    matchReason,
    '',
    `Update \`${editPath}\` in this PR (the bot auto-resolves this thread on push), **or** reply with an explicit no-change reason and resolve this thread before merging.`,
    '',
    `_Risk: **${page.stalenessRisk}** · [Edit](${editUrl})_`,
    threadMarker(page.slug),
    BOT_MARKER,
  ].join('\n');
}

function buildConfidenceLabel(page) {
  if (page.matchKind === 'exact') return 'exact source link';
  if (page.matchKind === 'case-ref') return `product case \`${page.matchedOwner}\``;
  return `ownership zone \`${page.matchedOwner}\``;
}

/**
 * Pure planner for Docs Bot PR summary comment and inline review thread lifecycle.
 * Never deletes existing review threads so resolved threads remain resolved across pushes.
 */
export function planDocsBotActions({
  affected = [],
  existingThreads = [],
  prFiles = [],
  maxInline = 5,
  owner,
  repo,
}) {
  const prFileSet = new Set(prFiles.map((f) => f.filename));
  const prFileByName = new Map(prFiles.map((f) => [f.filename, f]));
  const affectedBySlug = new Map(affected.map((a) => [a.slug, a]));

  const threadsToResolve = [];
  const existingActiveBySlug = new Map();
  const preservedResolvedSlugs = new Set();

  for (const thread of existingThreads) {
    if (!thread.body?.includes(BOT_MARKER)) continue;
    const slug = extractThreadSlug(thread.body);

    if (!slug || !affectedBySlug.has(slug)) {
      if (!thread.isResolved) {
        threadsToResolve.push({ threadId: thread.id, slug: slug ?? null, reason: 'no_longer_affected' });
      }
      continue;
    }

    const page = affectedBySlug.get(slug);
    if (isPageUpdatedInFiles(page, prFileSet)) {
      if (!thread.isResolved) {
        threadsToResolve.push({ threadId: thread.id, slug, reason: 'updated_in_pr' });
      } else {
        preservedResolvedSlugs.add(slug);
      }
      continue;
    }

    if (thread.isResolved) {
      preservedResolvedSlugs.add(slug);
    } else {
      existingActiveBySlug.set(slug, thread);
    }
  }

  const openCount = existingActiveBySlug.size;
  const threadsToCreate = [];
  const newlyCreatedSlugs = new Set();

  for (const page of affected) {
    if (openCount + threadsToCreate.length >= maxInline) break;
    if (isPageUpdatedInFiles(page, prFileSet)) continue;
    if (existingActiveBySlug.has(page.slug)) continue;
    if (preservedResolvedSlugs.has(page.slug)) continue;

    const targetFile = page.matchedFiles.find((f) => prFileByName.get(f)?.patch);
    if (!targetFile) continue;

    const prFile = prFileByName.get(targetFile);
    threadsToCreate.push({
      path: targetFile,
      position: findPatchPosition(prFile.patch),
      body: buildThreadBody(page, owner, repo),
    });
    newlyCreatedSlugs.add(page.slug);
  }

  const stats = {
    affected: affected.length,
    created: threadsToCreate.length,
    resolved: threadsToResolve.length,
    keptOpen: existingActiveBySlug.size,
    keptResolved: preservedResolvedSlugs.size,
  };

  let summaryBody;
  if (affected.length === 0) {
    summaryBody = [
      BOT_MARKER,
      '## 📚 Docs Bot',
      '',
      '✅ No doc pages affected by this change.',
      ...(threadsToResolve.length > 0
        ? ['', `Auto-resolved ${threadsToResolve.length} previous review thread(s) no longer affected by this PR.`]
        : []),
    ].join('\n');
  } else {
    const riskIcon = { high: '🔴', medium: '🟡', low: '🟢' };
    const rows = affected.map((a) => {
      const icon = riskIcon[a.stalenessRisk] ?? '🟡';
      const files = a.matchedFiles.slice(0, 3).map((f) => `\`${f}\``).join(', ');
      const more = a.matchedFiles.length > 3 ? ` +${a.matchedFiles.length - 3}` : '';
      let status;
      if (isPageUpdatedInFiles(a, prFileSet)) {
        status = '✅ Updated in PR';
      } else if (preservedResolvedSlugs.has(a.slug)) {
        status = '✅ Thread resolved';
      } else if (existingActiveBySlug.has(a.slug) || newlyCreatedSlugs.has(a.slug)) {
        status = '⏳ Unresolved thread';
      } else {
        status = 'ℹ️ Review in queue';
      }
      const openLink = a.slug?.endsWith('.md')
        ? `https://github.com/${owner}/${repo}/blob/master/${a.slug}`
        : `https://docs.kblabs.ru${a.docPath}`;
      return `| ${icon} | \`${a.slug}\` | ${status} | [open](${openLink}) | ${files}${more} |`;
    }).join('\n');

    summaryBody = [
      BOT_MARKER,
      '<!-- docs-agent-review-queue:v1 -->',
      '## 📚 Docs Bot',
      '',
      `**${affected.length} doc page(s) are candidates for review.** Exact source links and C4 diagram paths take precedence over broad ownership zones. Update each affected doc page in this PR (the bot auto-resolves its thread) or reply with an explicit no-change reason and resolve every inline thread before queuing for merge.`,
      '',
      '| Risk | Doc page | Status | Link | Changed files |',
      '|------|----------|--------|------|---------------|',
      rows,
      '',
      '### Agent review queue',
      '',
      'For each entry, compare the changed source with the guide, update stale prose or examples, and leave an explicit no-change reason when the page remains accurate.',
      '',
      ...affected.map((a) => {
        const sourceRefs = a.sourceReferences?.length
          ? `; source references: ${a.sourceReferences.map((ref) => `\`${ref}\``).join(', ')}`
          : '';
        return `- **${a.slug}** (${buildConfidenceLabel(a)}) — review source files: ${a.matchedFiles.map((f) => `\`${f}\``).join(', ')}${sourceRefs}`;
      }),
      '',
      `_[CONVENTIONS.md](https://github.com/${owner}/${repo}/blob/master/sites/web/apps/docs/CONVENTIONS.md)_`,
    ].join('\n');
  }

  return { threadsToResolve, threadsToCreate, summaryBody, stats };
}
