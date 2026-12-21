#!/usr/bin/env node
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { auditFindings, expiryIssues, loadPolicy, npmPublication } from './dependency-cooldown.mjs';

const execFile = promisify(execFileCallback);
const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, '../..');
const defaultPolicy = path.join(here, 'dependency-cooldown.json');

function sectionRange(lines, section) {
  const header = new RegExp(`^${section}:\\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => header.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]) || /^\s*#/.test(lines[end]))) end += 1;
  return { start, end };
}

export function removeYamlSequenceValue(source, section, value) {
  const lines = source.split(/(?<=\n)/);
  const range = sectionRange(lines, section);
  if (!range) return source;
  const normalized = String(value).replace(/^['"]|['"]$/g, '');
  const index = lines.findIndex((line, i) => i > range.start && i < range.end
    && /^\s*-\s*/.test(line)
    && line.slice(line.indexOf('-') + 1).split('#', 1)[0].trim().replace(/^['"]|['"]$/g, '') === normalized);
  if (index < 0) return source;
  const remove = [index];
  if (index > range.start + 1 && /^\s*#\s*(?:TEMP\b|temporary\b|tracked temporary\b|expires?\b)/i.test(lines[index - 1])) remove.push(index - 1);
  for (const i of remove.sort((a, b) => b - a)) lines.splice(i, 1);
  const updatedRange = sectionRange(lines, section);
  if (updatedRange && !lines.slice(updatedRange.start + 1, updatedRange.end).some((line) => /^\s*-\s*/.test(line))) {
    lines[updatedRange.start] = lines[updatedRange.start].replace(/:[ \t]*(?:#.*)?(?=\n|$)/, ': []');
    if (updatedRange.start > 0 && /^\s*#\s*(?:TEMP\b|temporary\b|tracked temporary\b|expires?\b)/i.test(lines[updatedRange.start - 1])) {
      lines.splice(updatedRange.start - 1, 1);
    }
  }
  return lines.join('');
}

export function removeYamlMapEntry(source, section, key) {
  const lines = source.split(/(?<=\n)/);
  const range = sectionRange(lines, section);
  if (!range) return source;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyPattern = new RegExp(`^\\s*(?:['"]${escaped}['"]|${escaped}):\\s*`);
  const index = lines.findIndex((line, i) => i > range.start && i < range.end && keyPattern.test(line));
  if (index < 0) return source;
  const remove = [index];
  if (index > range.start + 1 && /^\s*#\s*(?:TEMP\b|temporary\b|tracked temporary\b|expires?\b|Removal is tracked in scripts\/ci\/dependency-cooldown\.json)/i.test(lines[index - 1])) remove.push(index - 1);
  for (const i of remove.sort((a, b) => b - a)) lines.splice(i, 1);
  const updatedRange = sectionRange(lines, section);
  if (updatedRange && !lines.slice(updatedRange.start + 1, updatedRange.end).some((line) => /^\s+[^\s#][^\n]*:\s*/.test(line))) {
    lines[updatedRange.start] = lines[updatedRange.start].replace(/:[ \t]*(?:#.*)?(?=\n|$)/, ': {}');
    if (updatedRange.start > 0 && /^\s*#\s*(?:TEMP\b|temporary\b|tracked temporary\b|expires?\b|Removal is tracked in scripts\/ci\/dependency-cooldown\.json)/i.test(lines[updatedRange.start - 1])) {
      lines.splice(updatedRange.start - 1, 1);
    }
  }
  return lines.join('');
}

export function lockHasTargetImporterVersion(lockText, packageName, version) {
  const lines = lockText.split('\n');
  const start = lines.findIndex((line) => /^importers:\s*$/.test(line));
  if (start < 0) return false;
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]) || /^\s*#/.test(lines[end]))) end += 1;
  const section = lines.slice(start + 1, end).join('\n');
  const escapedPackage = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const packageHeader = new RegExp(`^      (?:['"]${escapedPackage}['"]|${escapedPackage}):\\s*$`, 'gm');
  for (const match of section.matchAll(packageHeader)) {
    const start = match.index + match[0].length;
    const tail = section.slice(start);
    const sibling = tail.search(/^      [^\s#][^\n]*:\s*$/m);
    const entry = sibling < 0 ? tail : tail.slice(0, sibling);
    const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^        version:\\s*${escapedVersion}(?:\\(|\\s*$)`, 'm').test(entry)) return true;
  }
  return false;
}

function readArgs(argv) {
  const args = { root: process.cwd(), policy: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo') args.root = path.resolve(argv[++i]);
    else if (argv[i] === '--policy') args.policy = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  args.policy ??= path.join(args.root, 'scripts/ci/dependency-cooldown.json');
  return args;
}

async function run(command, args, cwd) {
  return execFile(command, args, { cwd, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, npm_config_ignore_scripts: 'true', npm_config_audit: 'false' } });
}

export function auditRegressed(before, after) {
  const rank = new Map(['info', 'low', 'moderate', 'high', 'critical'].map((level, index) => [level, index]));
  for (const finding of after) {
    const identity = finding.id ?? finding.label;
    const comparable = before.filter((prior) => (prior.id ?? prior.label) === identity
      && prior.name === finding.name && rank.get(prior.severity) >= rank.get(finding.severity));
    if ([...finding.exposures].some((exposure) => !comparable.some((prior) => prior.exposures.has(exposure)))) return true;
  }
  return false;
}

function getAudit(root) {
  const result = spawnSync('pnpm', ['audit', '--audit-level', 'info', '--json'], {
    cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error || ![0, 1].includes(result.status)) {
    throw new Error(`pnpm audit could not complete: ${result.error?.message ?? result.signal ?? result.status}`);
  }
  return auditFindings(result.stdout, result.status);
}

async function restore(files) {
  for (const [file, contents] of files) await writeFile(file, contents);
}

async function manifestSnapshot(root) {
  const contents = new Map();
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && ['.git', 'node_modules', '.pnpm-store'].includes(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && entry.name === 'package.json') contents.set(file, await readFile(file, 'utf8'));
    }
  }
  await visit(root);
  return contents;
}

async function packageManifestsChanged(root, before) {
  const after = await manifestSnapshot(root);
  if (after.size !== before.size) return true;
  for (const [file, contents] of before) if (after.get(file) !== contents) return true;
  return false;
}

async function verifyCandidate(root, beforeAudit, commandRunner, auditRunner) {
  await commandRunner('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--no-frozen-lockfile'], root);
  await commandRunner('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], root);
  const afterAudit = auditRunner(root);
  if (auditRegressed(beforeAudit, afterAudit)) throw new Error('audit found a new vulnerable package path');
}

function assertYamlEdit(source, next, mutate, yaml) {
  const before = yaml.load(source);
  const actual = yaml.load(next);
  const expected = structuredClone(before);
  mutate(expected);
  if (!isDeepStrictEqual(actual, expected)) throw new Error('YAML edit changed unrelated workspace settings');
}

export async function cleanWorkspace({ root = defaultRoot, policyPath = defaultPolicy, now = Date.now(), metadataLookup = npmPublication(), commandRunner = run, auditRunner = getAudit } = {}) {
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const lockPath = path.join(root, 'pnpm-lock.yaml');
  const policyFilePath = policyPath;
  const workspaceOriginal = await readFile(workspacePath, 'utf8');
  const lockOriginal = await readFile(lockPath, 'utf8');
  let policyText = await readFile(policyFilePath, 'utf8');
  const policyOriginal = policyText;
  let policy = loadPolicy(policyText);
  const yaml = await import('js-yaml');
  const parsedWorkspace = yaml.load(workspaceOriginal);
  const due = await expiryIssues({ workspace: parsedWorkspace, policy, publication: metadataLookup, now });
  const dueLabels = new Set();
  for (const issue of due) {
    if (!issue.includes(' is due for removal.')) throw new Error(`Cooldown policy validation failed: ${issue}`);
    dueLabels.add(issue.split(' is due for removal.')[0]);
  }
  const releaseCandidates = [...dueLabels]
    .filter((label) => label.startsWith('minimumReleaseAgeExclude '))
    .map((label) => label.slice('minimumReleaseAgeExclude '.length));
  const overrideCandidates = policy.temporaryOverrides.filter((entry) => dueLabels.has(`overrides ${entry.selector}`));
  if (releaseCandidates.length === 0 && overrideCandidates.length === 0) return { changed: false, outcomes: [] };

  // Keep the audit baseline tied to the untouched manifest and lockfile.
  const baselineAudit = auditRunner(root);
  const outcomes = [];
  let workspace = workspaceOriginal;

  for (const entry of releaseCandidates) {
    const previous = await readFile(workspacePath, 'utf8');
    const previousLock = await readFile(lockPath, 'utf8');
    const previousPolicy = policyText;
    const previousManifests = await manifestSnapshot(root);
    workspace = removeYamlSequenceValue(previous, 'minimumReleaseAgeExclude', entry);
    if (workspace === previous) {
      outcomes.push({ type: 'release-age-exclusion', entry, status: 'kept', reason: 'the tracked exact selector could not be edited safely' });
      continue;
    }
    assertYamlEdit(previous, workspace, (expected) => {
      expected.minimumReleaseAgeExclude = expected.minimumReleaseAgeExclude.filter((selector) => selector !== entry);
    }, yaml);
    await writeFile(workspacePath, workspace);
    try {
      await verifyCandidate(root, baselineAudit, commandRunner, auditRunner);
      if (await packageManifestsChanged(root, previousManifests)) throw new Error('verification modified package manifests; refusing cleanup');
      outcomes.push({ type: 'release-age-exclusion', entry, status: 'removed' });
    } catch (error) {
      await restore([[workspacePath, previous], [lockPath, previousLock], [policyFilePath, previousPolicy], ...previousManifests]);
      workspace = previous;
      outcomes.push({ type: 'release-age-exclusion', entry, status: 'kept', reason: error.message });
    }
  }

  for (const entry of overrideCandidates) {
    const previous = await readFile(workspacePath, 'utf8');
    const previousLock = await readFile(lockPath, 'utf8');
    const previousPolicy = policyText;
    const previousManifests = await manifestSnapshot(root);
    const next = removeYamlMapEntry(previous, 'overrides', entry.selector);
    if (next === previous) {
      outcomes.push({ type: 'temporary-override', selector: entry.selector, status: 'kept', reason: 'the tracked override could not be edited safely' });
      continue;
    }
    assertYamlEdit(previous, next, (expected) => { delete expected.overrides[entry.selector]; }, yaml);
    await writeFile(workspacePath, next);
    try {
      await commandRunner('pnpm', ['update', '--recursive', `${entry.package}@${entry.version}`, '--lockfile-only', '--ignore-scripts', '--no-save'], root);
      if (await packageManifestsChanged(root, previousManifests)) throw new Error('pnpm update modified package manifests; refusing cleanup');
      const updatedLock = await readFile(lockPath, 'utf8');
      if (!lockHasTargetImporterVersion(updatedLock, entry.package, entry.version)) {
        throw new Error(`no workspace importer resolved ${entry.package}@${entry.version}`);
      }
      await verifyCandidate(root, baselineAudit, commandRunner, auditRunner);
      if (!lockHasTargetImporterVersion(await readFile(lockPath, 'utf8'), entry.package, entry.version)) {
        throw new Error(`verification no longer resolves ${entry.package}@${entry.version}`);
      }
      if (await packageManifestsChanged(root, previousManifests)) throw new Error('verification modified package manifests; refusing cleanup');
      policy = { ...policy, temporaryOverrides: policy.temporaryOverrides.filter((candidate) => candidate.selector !== entry.selector) };
      policyText = `${JSON.stringify(policy, null, 2)}\n`;
      await writeFile(policyFilePath, policyText);
      workspace = next;
      outcomes.push({ type: 'temporary-override', selector: entry.selector, status: 'removed', target: `${entry.package}@${entry.version}` });
    } catch (error) {
      await restore([[workspacePath, previous], [lockPath, previousLock], [policyFilePath, previousPolicy], ...previousManifests]);
      policyText = previousPolicy;
      policy = loadPolicy(policyText);
      workspace = previous;
      outcomes.push({ type: 'temporary-override', selector: entry.selector, status: 'kept', reason: error.message });
    }
  }

  const changed = (await readFile(workspacePath, 'utf8')) !== workspaceOriginal
    || (await readFile(lockPath, 'utf8')) !== lockOriginal
    || (await readFile(policyFilePath, 'utf8')) !== policyOriginal;
  return { changed, outcomes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { root, policy } = readArgs(process.argv.slice(2));
    const result = await cleanWorkspace({ root, policyPath: policy });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`dependency cooldown cleanup failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
