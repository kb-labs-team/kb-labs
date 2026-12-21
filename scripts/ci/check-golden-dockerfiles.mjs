#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from '../checks/lib/check-result.mjs';

const DEFAULT_MANIFEST = 'infra/docker/golden-images.json';
const DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const UNSAFE_CHMOD_RE = /\bchmod\s+(?:-[a-zA-Z]+\s+)*(?:0?777|0?666)\b/;

function parseArgs(argv) {
  let rootDir = process.env.KB_DEVKIT_WORKSPACE_ROOT ?? process.cwd();
  let manifestPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--manifest' && argv[i + 1]) {
      manifestPath = path.resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return {
    rootDir,
    manifestPath: manifestPath ?? path.join(rootDir, DEFAULT_MANIFEST),
  };
}

function makeIssue(file, message, fix) {
  return {
    check: process.env.KB_DEVKIT_CHECK_NAME ?? 'golden-dockerfiles',
    severity: 'error',
    file,
    message,
    fix,
  };
}

/**
 * Strip Dockerfile comments and join backslash-continued logical instructions.
 */
function parseLogicalLines(content) {
  const rawLines = content.split(/\r?\n/);
  const result = [];
  let buffer = '';
  let startLine = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const trimmed = rawLines[idx].trim();
    if (!buffer && (trimmed === '' || trimmed.startsWith('#'))) {
      continue;
    }
    if (buffer && trimmed.startsWith('#')) {
      continue;
    }
    if (!buffer) {
      startLine = idx + 1;
    }
    if (trimmed.endsWith('\\')) {
      buffer += `${trimmed.slice(0, -1)} `;
    } else {
      buffer += trimmed;
      result.push({ line: startLine, text: buffer.replace(/\s+/g, ' ').trim() });
      buffer = '';
    }
  }
  if (buffer) {
    result.push({ line: startLine, text: buffer.replace(/\s+/g, ' ').trim() });
  }
  return result;
}

function parseFromRef(args) {
  const tokens = args.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('--')) {
    i += 1;
  }
  const imageRef = tokens[i] ?? '';
  let stageAlias = null;
  if (tokens[i + 1] && tokens[i + 1].toLowerCase() === 'as' && tokens[i + 2]) {
    stageAlias = tokens[i + 2].toLowerCase();
  }
  return { imageRef, stageAlias };
}

function parseUserUid(userSpec) {
  const userPart = userSpec.split(':')[0].trim();
  if (/^\d+$/.test(userPart)) {
    return Number.parseInt(userPart, 10);
  }
  return null;
}

function hasBinaryRemoval(logicalLines, binary) {
  const escaped = binary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\brm\\b[^;&|]*\\b${escaped}\\b`);
  return logicalLines.some((entry) => /^RUN\s+/i.test(entry.text) && pattern.test(entry.text));
}

export function validateDockerfile({ imageSpec, content, bannedTags = ['latest'], file = imageSpec.dockerfile }) {
  const issues = [];
  const logicalLines = parseLogicalLines(content);
  const declaredStages = new Set();
  const normalizedBannedTags = new Set(bannedTags.map((tag) => tag.toLowerCase()));

  let fromCount = 0;
  let lastStageUser = null;
  let firstExternalBase = null;

  for (const entry of logicalLines) {
    const match = entry.text.match(/^([A-Za-z]+)\s+([\s\S]+)$/);
    if (!match) continue;
    const instruction = match[1].toUpperCase();
    const args = match[2].trim();

    if (instruction === 'FROM') {
      fromCount += 1;
      lastStageUser = null;
      const { imageRef, stageAlias } = parseFromRef(args);
      if (!imageRef) {
        issues.push(makeIssue(file, `Line ${entry.line}: FROM instruction is missing an image reference.`, 'Pin an explicit version tag or @sha256 digest.'));
        continue;
      }

      const lowerRef = imageRef.toLowerCase();
      if (lowerRef === 'scratch' || declaredStages.has(lowerRef)) {
        if (stageAlias) declaredStages.add(stageAlias);
        continue;
      }

      if (firstExternalBase === null) {
        firstExternalBase = { line: entry.line, ref: imageRef };
      }

      const hasAt = imageRef.includes('@');
      if (hasAt) {
        if (!DIGEST_RE.test(imageRef)) {
          issues.push(makeIssue(file, `Line ${entry.line}: FROM ${imageRef} has an invalid digest format.`, 'Use @sha256:<64-hex-chars>.'));
        }
      } else {
        const lastSlash = imageRef.lastIndexOf('/');
        const lastColon = imageRef.lastIndexOf(':');
        if (lastColon <= lastSlash) {
          issues.push(makeIssue(file, `Line ${entry.line}: FROM ${imageRef} is unversioned (missing tag or digest).`, 'Pin an explicit version tag (and @sha256 digest on promotion).'));
        } else {
          const tag = imageRef.slice(lastColon + 1).toLowerCase();
          if (normalizedBannedTags.has(tag)) {
            issues.push(makeIssue(file, `Line ${entry.line}: FROM ${imageRef} uses banned tag ":${tag}".`, 'Replace with an explicit version tag (and @sha256 digest on promotion).'));
          }
        }
      }

      if (stageAlias) {
        declaredStages.add(stageAlias);
      }
      continue;
    }

    if (instruction === 'USER') {
      lastStageUser = { line: entry.line, value: args.split(/\s+/)[0] };
      continue;
    }

    if (instruction === 'RUN' && UNSAFE_CHMOD_RE.test(args)) {
      issues.push(makeIssue(file, `Line ${entry.line}: Unsafe world-writable chmod (777/666) detected.`, 'Use least-privilege file permissions owned by the runtime user.'));
    }
  }

  if (fromCount === 0) {
    issues.push(makeIssue(file, 'Dockerfile is missing a FROM instruction.', 'Add a pinned FROM base image instruction.'));
  } else if (typeof imageSpec.baseImage === 'string' && imageSpec.baseImage.length > 0 && firstExternalBase) {
    const refWithoutDigest = firstExternalBase.ref.split('@')[0];
    if (refWithoutDigest !== imageSpec.baseImage) {
      issues.push(
        makeIssue(
          file,
          `Line ${firstExternalBase.line}: Base image "${firstExternalBase.ref}" does not match golden manifest baseImage "${imageSpec.baseImage}".`,
          `Use FROM ${imageSpec.baseImage} (optionally pinned with @sha256:<digest>).`,
        ),
      );
    }
  }

  if (!lastStageUser) {
    issues.push(makeIssue(file, 'Final stage is missing an explicit non-root USER instruction.', 'Add a non-root USER instruction (e.g. USER node or USER 10001:10001).'));
  } else {
    const userPart = lastStageUser.value.split(':')[0].trim().toLowerCase();
    const numericUid = parseUserUid(lastStageUser.value);
    if (userPart === 'root' || numericUid === 0) {
      issues.push(makeIssue(file, `Line ${lastStageUser.line}: Final stage runs as privileged user "${lastStageUser.value}".`, 'Switch to a dedicated non-root user.'));
    } else if (imageSpec.name === 'kb-sandbox-runner' || (typeof imageSpec.minUid === 'number' && imageSpec.minUid >= 10000)) {
      const minUid = typeof imageSpec.minUid === 'number' ? imageSpec.minUid : 10000;
      if (numericUid === null || numericUid < minUid) {
        issues.push(
          makeIssue(
            file,
            `Line ${lastStageUser.line}: ${imageSpec.name} must run as numeric UID >= ${minUid} (got "${lastStageUser.value}").`,
            `Set USER ${minUid}:${minUid} (or higher).`,
          ),
        );
      }
    }
    if (typeof imageSpec.user === 'string' && imageSpec.user.length > 0 && lastStageUser.value !== imageSpec.user) {
      issues.push(
        makeIssue(
          file,
          `Line ${lastStageUser.line}: Final stage USER "${lastStageUser.value}" does not match golden manifest user "${imageSpec.user}".`,
          `Set USER ${imageSpec.user}.`,
        ),
      );
    }
  }

  const forbiddenBinaries = Array.isArray(imageSpec.forbiddenBinaries)
    ? imageSpec.forbiddenBinaries
    : imageSpec.name === 'kb-sandbox-runner'
      ? ['npm', 'npx', 'corepack', 'yarn', 'yarnpkg']
      : [];

  for (const binary of forbiddenBinaries) {
    if (!hasBinaryRemoval(logicalLines, binary)) {
      issues.push(
        makeIssue(
          file,
          `${imageSpec.name} must remove "${binary}" from the runtime layer.`,
          `Add rm -rf for ${binary} binaries and package directories in a RUN instruction.`,
        ),
      );
    }
  }

  return issues;
}

export function validateGoldenDockerfiles({ rootDir, manifestPath }) {
  const issues = [];
  if (!existsSync(manifestPath)) {
    return [makeIssue(manifestPath, 'Golden image manifest not found.', `Create ${DEFAULT_MANIFEST}.`)];
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return [makeIssue(manifestPath, `Failed to parse golden image manifest: ${error.message}`, 'Ensure valid JSON.')];
  }

  const bannedTags = Array.isArray(manifest.bannedTags) && manifest.bannedTags.length > 0
    ? manifest.bannedTags
    : ['latest'];

  if (!Array.isArray(manifest.images) || manifest.images.length === 0) {
    return [makeIssue(manifestPath, 'Golden image manifest must declare at least one image in "images".', 'Add kb-runtime-base and kb-sandbox-runner entries.')];
  }

  for (const imageSpec of manifest.images) {
    const dockerfileRel = imageSpec.dockerfile;
    if (!dockerfileRel || typeof dockerfileRel !== 'string') {
      issues.push(makeIssue(manifestPath, `Image "${imageSpec.name ?? 'unknown'}" is missing a dockerfile path.`, 'Set the "dockerfile" field.'));
      continue;
    }
    const dockerfileAbs = path.join(rootDir, dockerfileRel);
    if (!existsSync(dockerfileAbs)) {
      issues.push(makeIssue(dockerfileRel, `Dockerfile not found at ${dockerfileRel}.`, 'Create the Dockerfile listed in golden-images.json.'));
      continue;
    }
    const content = readFileSync(dockerfileAbs, 'utf8');
    issues.push(...validateDockerfile({ imageSpec, content, bannedTags, file: dockerfileRel }));
  }

  return issues;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { rootDir, manifestPath } = parseArgs(process.argv.slice(2));
    const issues = validateGoldenDockerfiles({ rootDir, manifestPath });
    writeCheckResult(issues);
    process.exitCode = issues.length === 0 ? 0 : 1;
  } catch (error) {
    writeCheckResult([makeIssue(DEFAULT_MANIFEST, error.message, 'Fix arguments or manifest configuration.')]);
    process.exitCode = 1;
  }
}
