#!/usr/bin/env node
/**
 * Validate UI/UX gallery artifact metadata and render/validate the unified
 * KB Labs Assurance PR comment card (<!-- kb-labs-assurance-card -->).
 *
 * Strictly metadata-only: rejects base64/data URLs, SVG assets, runtime UI
 * errors, legacy repository links, and stale-run overwrites.
 */

import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from '../checks/lib/check-result.mjs';

export const ASSURANCE_CARD_MARKER = '<!-- kb-labs-assurance-card -->';
export const CANONICAL_REPO_URL = 'https://github.com/kb-labs-team/kb-labs';
export const CANONICAL_SITE_URL = 'https://kblabs.ru';
export const LEGACY_REPO_SLUG = 'KirillBaranov/kb-labs';

export const ALLOWED_GALLERY_MIMES = new Set(['image/png', 'image/webp']);
export const ALLOWED_THEMES = new Set(['light', 'dark']);
export const ALLOWED_LOCALES = new Set(['en', 'ru']);
export const ALLOWED_VIEWPORTS = new Set(['1440x900', '390x844']);
export const MAX_GALLERY_IMAGE_BYTES = 20 * 1024 * 1024;

export const ASSURANCE_STAGE_KEYS = [
  'static-gates',
  'architect-review',
  'adversarial-qa',
  'functional-journey',
  'ui-ux-review',
];

export const ASSURANCE_STAGE_LABELS = {
  'static-gates': 'Static & Deterministic Gates',
  'architect-review': 'Independent Architect Review',
  'adversarial-qa': 'Adversarial QA',
  'functional-journey': 'Live Functional & Journey Verification',
  'ui-ux-review': 'Independent UI/UX Visual Review',
};

export const ALLOWED_STAGE_STATUSES = new Set(['pass', 'fail', 'warn', 'skipped', 'fixed']);

const SHA256_RE = /^[a-f0-9]{64}$/i;
const GIT_SHA_RE = /^[a-f0-9]{7,40}$/i;
const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const DATA_URL_RE = /\bdata:image\/[a-z0-9.+-]+[;,]/i;
const CARD_META_RE = /<!--\s*kb-labs-assurance-meta:\s*(\{[^\n]*\})\s*-->/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMime(mime) {
  return typeof mime === 'string' ? mime.trim().toLowerCase().split(';')[0] : '';
}

function isSafeHttpOrRelativeUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate a UI/UX verification gallery manifest produced by Playwright capture.
 * Enforces zero inline base64, PNG/WebP only (no SVG), SHA-256 digests, and
 * zero runtime errors when capture runtime metrics are present.
 */
export function validateGalleryManifest(manifest) {
  const errors = [];

  if (!isPlainObject(manifest)) {
    return ['Gallery manifest must be a JSON object.'];
  }

  if (!Array.isArray(manifest.items) || manifest.items.length === 0) {
    errors.push('Gallery manifest "items" must be a non-empty array.');
    return errors;
  }

  const seenIds = new Set();
  manifest.items.forEach((item, index) => {
    const prefix = `items[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be an object.`);
      return;
    }

    if (typeof item.artifactId !== 'string' || !SAFE_ARTIFACT_ID_RE.test(item.artifactId)) {
      errors.push(`${prefix}.artifactId must match ${SAFE_ARTIFACT_ID_RE}.`);
    } else if (seenIds.has(item.artifactId)) {
      errors.push(`${prefix}.artifactId "${item.artifactId}" is duplicated.`);
    } else {
      seenIds.add(item.artifactId);
    }

    const mime = normalizeMime(item.mime);
    if (!ALLOWED_GALLERY_MIMES.has(mime)) {
      errors.push(
        `${prefix}.mime "${String(item.mime ?? '')}" is not allowed (only image/png and image/webp; SVG is rejected).`,
      );
    }

    if (typeof item.sizeBytes !== 'number' || !Number.isInteger(item.sizeBytes) || item.sizeBytes <= 0 || item.sizeBytes > MAX_GALLERY_IMAGE_BYTES) {
      errors.push(`${prefix}.sizeBytes must be an integer between 1 and ${MAX_GALLERY_IMAGE_BYTES}.`);
    }

    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      errors.push(`${prefix}.sha256 must be a 64-character hex digest.`);
    }

    if (!ALLOWED_THEMES.has(item.theme)) {
      errors.push(`${prefix}.theme must be one of: ${[...ALLOWED_THEMES].join(', ')}.`);
    }

    if (!ALLOWED_LOCALES.has(item.locale)) {
      errors.push(`${prefix}.locale must be one of: ${[...ALLOWED_LOCALES].join(', ')}.`);
    }

    if (!ALLOWED_VIEWPORTS.has(item.viewport)) {
      errors.push(`${prefix}.viewport must be one of: ${[...ALLOWED_VIEWPORTS].join(', ')}.`);
    }

    if (typeof item.state !== 'string' || item.state.trim().length === 0) {
      errors.push(`${prefix}.state must be a non-empty string.`);
    }

    if (typeof item.alt !== 'string' || item.alt.trim().length === 0) {
      errors.push(`${prefix}.alt must be a non-empty accessible description.`);
    }

    for (const forbiddenField of ['base64', 'dataUrl', 'dataUri', 'content']) {
      if (Object.hasOwn(item, forbiddenField)) {
        errors.push(`${prefix}.${forbiddenField} is forbidden (zero base64 in workflow step outputs).`);
      }
    }

    if (typeof item.url !== 'string' || DATA_URL_RE.test(item.url) || !isSafeHttpOrRelativeUrl(item.url)) {
      errors.push(`${prefix}.url must be a non-empty safe http(s) or relative path without inline data URIs.`);
    }

    if (item.checks !== undefined) {
      if (!isPlainObject(item.checks)) {
        errors.push(`${prefix}.checks must be an object when provided.`);
      } else {
        if ((item.checks.consoleErrors ?? 0) !== 0) {
          errors.push(`${prefix}.checks.consoleErrors must be 0.`);
        }
        if ((item.checks.pageErrors ?? 0) !== 0) {
          errors.push(`${prefix}.checks.pageErrors must be 0.`);
        }
        if ((item.checks.httpErrors ?? 0) !== 0) {
          errors.push(`${prefix}.checks.httpErrors must be 0.`);
        }
        if (item.checks.horizontalOverflow === true) {
          errors.push(`${prefix}.checks.horizontalOverflow must be false.`);
        }
      }
    }
  });

  if (manifest.requireFullMatrix === true) {
    for (const theme of ALLOWED_THEMES) {
      for (const locale of ALLOWED_LOCALES) {
        for (const viewport of ALLOWED_VIEWPORTS) {
          const matched = manifest.items.some(
            (item) => item?.theme === theme && item?.locale === locale && item?.viewport === viewport,
          );
          if (!matched) {
            errors.push(`Missing matrix capture for theme=${theme}, locale=${locale}, viewport=${viewport}.`);
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Validate input data for rendering a KB Labs Assurance PR comment card.
 */
export function validateAssuranceCardInput(card) {
  const errors = [];
  if (!isPlainObject(card)) {
    return ['Assurance card input must be a JSON object.'];
  }

  if (typeof card.workflow !== 'string' || card.workflow.trim().length === 0) {
    errors.push('card.workflow must be a non-empty string.');
  }

  if (typeof card.runId !== 'string' || card.runId.trim().length === 0) {
    errors.push('card.runId must be a non-empty string.');
  }

  if (typeof card.headSha !== 'string' || !GIT_SHA_RE.test(card.headSha.trim())) {
    errors.push('card.headSha must be a 7-40 character hex git SHA.');
  }

  if (card.runUrl !== undefined && !isSafeHttpOrRelativeUrl(card.runUrl)) {
    errors.push('card.runUrl must be a safe http(s) or relative URL.');
  }

  if (!Array.isArray(card.stages) || card.stages.length === 0) {
    errors.push('card.stages must be a non-empty array.');
  } else {
    card.stages.forEach((stage, index) => {
      const prefix = `stages[${index}]`;
      if (!isPlainObject(stage)) {
        errors.push(`${prefix} must be an object.`);
        return;
      }
      if (!ASSURANCE_STAGE_KEYS.includes(stage.key)) {
        errors.push(`${prefix}.key "${String(stage.key ?? '')}" is not a recognized stage key.`);
      }
      if (!ALLOWED_STAGE_STATUSES.has(stage.status)) {
        errors.push(`${prefix}.status "${String(stage.status ?? '')}" must be one of: ${[...ALLOWED_STAGE_STATUSES].join(', ')}.`);
      }
      if (stage.summary !== undefined && typeof stage.summary !== 'string') {
        errors.push(`${prefix}.summary must be a string when provided.`);
      }
    });
  }

  if (card.updatedAt !== undefined && Number.isNaN(Date.parse(card.updatedAt))) {
    errors.push('card.updatedAt must be a valid ISO timestamp.');
  }

  return errors;
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatStatusLabel(status) {
  switch (status) {
    case 'pass':
      return 'PASS';
    case 'fail':
      return 'FAIL';
    case 'warn':
      return 'WARN';
    case 'fixed':
      return 'FIXED';
    case 'skipped':
      return 'SKIPPED';
    default:
      return String(status).toUpperCase();
  }
}

/**
 * Render the unified updatable KB Labs Assurance PR comment card.
 */
export function renderAssuranceCard(card) {
  const errors = validateAssuranceCardInput(card);
  if (errors.length > 0) {
    throw new Error(`Invalid assurance card input: ${errors.join(' ')}`);
  }

  const headSha = card.headSha.trim().toLowerCase();
  const shortSha = headSha.slice(0, 10);
  const meta = {
    workflow: card.workflow.trim(),
    runId: card.runId.trim(),
    headSha,
    ...(card.updatedAt ? { updatedAt: card.updatedAt } : {}),
  };

  const safeMetaJson = JSON.stringify(meta).replace(/-->/g, '--\\u003e');
  const lines = [
    ASSURANCE_CARD_MARKER,
    `<!-- kb-labs-assurance-meta: ${safeMetaJson} -->`,
    `### KB Labs Assurance`,
    '',
    `[KB Labs](${CANONICAL_SITE_URL}) · [kb-labs-team/kb-labs](${CANONICAL_REPO_URL})`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Workflow | \`${escapeCell(meta.workflow)}\` |`,
    `| Run ID | \`${escapeCell(meta.runId)}\` |`,
    `| Verified SHA | \`${shortSha}\` |`,
  ];

  if (card.diffStat) {
    lines.push(`| Diff Stat | \`${escapeCell(card.diffStat)}\` |`);
  }
  if (card.runUrl) {
    const safeRunUrl = String(card.runUrl).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\|/g, '%7C');
    lines.push(`| Studio Run | [Open run artifacts](${safeRunUrl}) |`);
  }

  lines.push('', '| Stage | Status | Summary |', '| --- | --- | --- |');
  for (const stage of card.stages) {
    const label = ASSURANCE_STAGE_LABELS[stage.key] ?? stage.key;
    lines.push(`| ${escapeCell(label)} | \`${formatStatusLabel(stage.status)}\` | ${escapeCell(stage.summary ?? '—')} |`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Parse embedded machine metadata from an existing assurance card comment.
 */
export function parseAssuranceCardMetadata(markdown) {
  if (typeof markdown !== 'string' || !markdown.includes(ASSURANCE_CARD_MARKER)) {
    return null;
  }
  const match = CARD_META_RE.exec(markdown);
  if (!match) {
    return null;
  }
  try {
    const parsed = JSON.parse(match[1]);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Validate a rendered assurance card Markdown comment.
 */
export function validateAssuranceCardMarkdown(markdown) {
  const errors = [];
  if (typeof markdown !== 'string' || markdown.trim().length === 0) {
    return ['Assurance card markdown must be a non-empty string.'];
  }
  if (!markdown.includes(ASSURANCE_CARD_MARKER)) {
    errors.push(`Missing required marker ${ASSURANCE_CARD_MARKER}.`);
  }
  if (markdown.includes(LEGACY_REPO_SLUG)) {
    errors.push(`Legacy repository link "${LEGACY_REPO_SLUG}" is forbidden; use kb-labs-team/kb-labs.`);
  }
  if (DATA_URL_RE.test(markdown)) {
    errors.push('Inline base64 data URIs are forbidden in assurance cards.');
  }
  const meta = parseAssuranceCardMetadata(markdown);
  if (!meta) {
    errors.push('Missing or invalid embedded kb-labs-assurance-meta JSON comment.');
  } else {
    if (typeof meta.workflow !== 'string' || !meta.workflow.trim()) {
      errors.push('Embedded metadata "workflow" is required.');
    }
    if (typeof meta.runId !== 'string' || !meta.runId.trim()) {
      errors.push('Embedded metadata "runId" is required.');
    }
    if (typeof meta.headSha !== 'string' || !GIT_SHA_RE.test(meta.headSha.trim())) {
      errors.push('Embedded metadata "headSha" must be a 7-40 character hex git SHA.');
    }
  }
  return errors;
}

/**
 * Guard against an older workflow run overwriting a newer assurance card.
 */
export function shouldReplaceAssuranceCard(existingMarkdown, nextCard) {
  const nextErrors = validateAssuranceCardInput(nextCard);
  if (nextErrors.length > 0) {
    return { replace: false, reason: `invalid-next-card: ${nextErrors[0]}` };
  }
  const existingMeta = parseAssuranceCardMetadata(existingMarkdown);
  if (!existingMeta) {
    return { replace: true, reason: 'no-existing-card' };
  }
  const existingMs = existingMeta.updatedAt ? Date.parse(existingMeta.updatedAt) : Number.NaN;
  const nextMs = nextCard.updatedAt ? Date.parse(nextCard.updatedAt) : Number.NaN;
  if (!Number.isNaN(existingMs) && Number.isNaN(nextMs)) {
    return { replace: false, reason: 'missing-incoming-timestamp' };
  }
  if (
    typeof existingMeta.headSha === 'string' &&
    existingMeta.headSha.toLowerCase() === nextCard.headSha.trim().toLowerCase() &&
    !Number.isNaN(existingMs) &&
    !Number.isNaN(nextMs) &&
    nextMs < existingMs
  ) {
    return { replace: false, reason: 'stale-run-for-same-sha' };
  }
  if (!Number.isNaN(existingMs) && !Number.isNaN(nextMs) && nextMs < existingMs) {
    return { replace: false, reason: 'stale-timestamp' };
  }
  return { replace: true, reason: 'newer-or-updated-card' };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--validate-gallery' && argv[i + 1]) {
      args.validateGallery = argv[++i];
    } else if (token === '--validate-card' && argv[i + 1]) {
      args.validateCard = argv[++i];
    } else if (token === '--render-card' && argv[i + 1]) {
      args.renderCard = argv[++i];
    }
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const checkIssues = [];

  if (args.renderCard) {
    const input = JSON.parse(fs.readFileSync(args.renderCard, 'utf8'));
    const markdown = renderAssuranceCard(input);
    process.stdout.write(markdown);
    return;
  }

  if (args.validateGallery) {
    const manifest = JSON.parse(fs.readFileSync(args.validateGallery, 'utf8'));
    const errors = validateGalleryManifest(manifest);
    for (const message of errors) {
      checkIssues.push({
        check: 'ui-ux-verification',
        severity: 'error',
        file: args.validateGallery,
        message,
      });
    }
  }

  if (args.validateCard) {
    const markdown = fs.readFileSync(args.validateCard, 'utf8');
    const errors = validateAssuranceCardMarkdown(markdown);
    for (const message of errors) {
      checkIssues.push({
        check: 'ui-ux-verification',
        severity: 'error',
        file: args.validateCard,
        message,
      });
    }
  }

  if (!args.validateGallery && !args.validateCard) {
    process.stderr.write('Usage: ui-ux-verification.mjs --validate-gallery <json> | --validate-card <md> | --render-card <json>\n');
    process.exitCode = 2;
    return;
  }

  writeCheckResult(checkIssues);
  if (checkIssues.length > 0) {
    for (const issue of checkIssues) {
      process.stderr.write(`ERROR: ${issue.message}\n`);
    }
    if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE) {
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
