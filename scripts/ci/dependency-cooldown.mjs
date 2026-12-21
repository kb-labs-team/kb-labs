import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const policyFile = 'scripts/ci/dependency-cooldown.json';
const levels = ['info', 'low', 'moderate', 'high', 'critical'];
const packageName = '(?:@[a-z0-9._-]+/)?[a-z0-9._-]+';
const namePattern = new RegExp(`^${packageName}$`);
const exactSelector = new RegExp(`^(${packageName})@([^@]+)$`);
const ghsa = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;
const cvePattern = /^CVE-\d{4}-\d{4,}$/;
const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const match = isoDatePattern.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
}

export function loadPolicy(text) {
  const policy = JSON.parse(text);
  if (!Array.isArray(policy?.deferrals) || !Array.isArray(policy.temporaryOverrides)) {
    throw new Error(`${policyFile} must contain deferrals and temporaryOverrides arrays`);
  }
  const ids = new Set();
  for (const entry of policy.deferrals) {
    const id = `${entry?.advisory} ${entry?.package}`;
    if (!ghsa.test(entry?.advisory) || !nonempty(entry?.package) || !namePattern.test(entry.package) ||
        !nonempty(entry?.fixedVersion) || !nonempty(entry?.reason) || ids.has(id)) {
      throw new Error(`Invalid or duplicate deferral ${id} in ${policyFile}`);
    }
    ids.add(id);
  }
  const selectors = new Set();
  for (const entry of policy.temporaryOverrides) {
    if (!nonempty(entry?.selector) || !nonempty(entry?.value) ||
        !nonempty(entry?.package) || !namePattern.test(entry.package) ||
        !nonempty(entry?.version) || !nonempty(entry?.reason) || selectors.has(entry.selector)) {
      throw new Error(`Invalid or duplicate temporary override ${entry?.selector} in ${policyFile}`);
    }
    selectors.add(entry.selector);
  }
  if (policy.ignoredCves !== undefined) {
    if (!Array.isArray(policy.ignoredCves)) {
      throw new Error(`${policyFile} ignoredCves must be an array`);
    }
    const cves = new Set();
    for (const entry of policy.ignoredCves) {
      const cve = entry?.cve;
      if (!cvePattern.test(cve) || !nonempty(entry?.reason) || !isValidIsoDate(entry?.reviewBy) || cves.has(cve)) {
        throw new Error(`Invalid or duplicate ignoredCve ${cve} in ${policyFile}`);
      }
      cves.add(cve);
    }
  }
  return policy;
}

export function auditFindings(text, status) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error('pnpm audit produced invalid JSON');
  }
  const counts = report?.metadata?.vulnerabilities;
  if (!record(report?.advisories) || !record(counts) || report.error ||
      !levels.every((level) => Number.isSafeInteger(counts[level]) && counts[level] >= 0)) {
    throw new Error('pnpm audit did not return a valid advisory report');
  }
  const entries = Object.entries(report.advisories);
  if (status !== Number(entries.length > 0) ||
      !levels.every((level) => counts[level] === entries.filter(([, entry]) => entry?.severity === level).length)) {
    throw new Error('pnpm audit advisory counts or exit status were inconsistent');
  }
  const findings = [];
  for (const [numericId, advisory] of entries) {
    const { github_advisory_id: id, module_name: name, severity, findings: nodes } = advisory;
    if (!levels.includes(severity) || !nonempty(name) || !Array.isArray(nodes) || !nodes.length) {
      throw new Error(`pnpm audit returned an invalid finding for ${numericId}`);
    }
    const exposures = new Set();
    for (const node of nodes) {
      if (!nonempty(node?.version) || !Array.isArray(node?.paths) || !node.paths.length || !node.paths.every(nonempty)) {
        throw new Error(`pnpm audit returned an invalid dependency path for ${numericId}`);
      }
      for (const path of node.paths) exposures.add(JSON.stringify([node.version, path]));
    }
    findings.push({ id: ghsa.test(id) ? id : null, label: ghsa.test(id) ? id : `advisory ${numericId}`, name,
      severity, exposures, patched: advisory.patched_versions, vulnerable: advisory.vulnerable_versions });
  }
  return findings;
}

function releaseAge(workspace) {
  if (!Number.isSafeInteger(workspace?.minimumReleaseAge) || workspace.minimumReleaseAge < 0 ||
      workspace.minimumReleaseAge > Number.MAX_SAFE_INTEGER / 60_000) {
    throw new Error('pnpm-workspace.yaml must declare a non-negative minimumReleaseAge in minutes');
  }
  return workspace.minimumReleaseAge * 60_000;
}

async function eligibleAt(age, publication, name, version, now) {
  const timestamp = await publication(name, version);
  const published = Date.parse(timestamp);
  if (!Number.isFinite(published) || published > now) {
    throw new Error(`Invalid or missing npm publication time for ${name}@${version}`);
  }
  return published + age;
}

export async function auditIssues({ findings, baseFindings, policy, workspace, publication, now = Date.now() }) {
  const warnings = [];
  const errors = [];
  let baseline;
  for (const entry of findings) {
    if (levels.indexOf(entry.severity) < levels.indexOf('moderate')) continue;
    const label = `${entry.label} ${entry.name} (${entry.severity})`;
    const hold = policy.deferrals.find((item) => item.advisory === entry.id && item.package === entry.name);
    if (!hold || entry.severity === 'critical') {
      const [version, path] = JSON.parse(entry.exposures.values().next().value);
      errors.push(`${label}: update or mitigate the affected dependency (${version} via ${path})`);
      continue;
    }
    const { default: semver } = await import('semver');
    if (semver.valid(hold.fixedVersion) !== hold.fixedVersion || !nonempty(entry.patched) ||
        !semver.satisfies(hold.fixedVersion, entry.patched) || !semver.validRange(entry.vulnerable) ||
        semver.satisfies(hold.fixedVersion, entry.vulnerable)) {
      errors.push(`${label}: ${hold.fixedVersion} is outside the advisory's verified patched range`);
      continue;
    }
    const fix = `${entry.name}@${hold.fixedVersion}`;
    if (workspace.minimumReleaseAgeExclude?.includes(fix)) {
      errors.push(`${label}: ${fix} is already exempt from minimumReleaseAge`);
      continue;
    }
    const eligible = await eligibleAt(releaseAge(workspace), publication, entry.name, hold.fixedVersion, now);
    if (now >= eligible) {
      errors.push(`${label}: ${fix} has been eligible since ${new Date(eligible).toISOString()}`);
      continue;
    }
    baseline ??= await baseFindings();
    const priorExposures = new Set(baseline.filter((prior) => prior.id === entry.id && prior.name === entry.name &&
      levels.indexOf(prior.severity) >= levels.indexOf(entry.severity)).flatMap((prior) => [...prior.exposures]));
    if ([...entry.exposures].some((exposure) => !priorExposures.has(exposure))) {
      errors.push(`${label}: vulnerable version, dependency path or severity is new relative to the base`);
      continue;
    }
    warnings.push(`${label}: waiting for ${fix} until ${new Date(eligible).toISOString()}. ${hold.reason}`);
  }
  return { errors, warnings };
}

export async function expiryIssues({ workspace, policy, publication, now = Date.now() }) {
  const exclusions = workspace?.minimumReleaseAgeExclude ?? [];
  if (!Array.isArray(exclusions)) throw new Error('minimumReleaseAgeExclude must be an array of exact package@version selectors');
  const age = releaseAge(workspace);
  const { default: semver } = await import('semver');
  const entries = exclusions.map((selector) => {
    const match = typeof selector === 'string' && exactSelector.exec(selector);
    if (!match || semver.valid(match[2]) !== match[2]) {
      throw new Error(`minimumReleaseAgeExclude requires an exact package@version selector: ${selector}`);
    }
    return { label: `minimumReleaseAgeExclude ${selector}`, name: match[1], version: match[2] };
  });
  const issues = [];
  for (const { selector, value, package: name, version } of policy.temporaryOverrides) {
    if (workspace.overrides?.[selector] !== value) {
      issues.push(`overrides ${selector} differs from ${policyFile}. Update or remove the tracking entry.`);
      continue;
    }
    if (semver.valid(version) !== version) throw new Error(`overrides ${selector} requires an exact replacement version`);
    entries.push({ label: `overrides ${selector}`, name, version });
  }
  for (const { label, name, version } of entries) {
    const eligible = await eligibleAt(age, publication, name, version, now);
    if (now >= eligible) {
      issues.push(`${label} is due for removal. ${name}@${version} eligible since ${new Date(eligible).toISOString()}.`);
    }
  }
  const ignoredCves = workspace?.auditConfig?.ignoreCves;
  if (ignoredCves !== undefined) {
    if (!Array.isArray(ignoredCves)) {
      throw new Error('auditConfig.ignoreCves must be an array of CVE identifiers');
    }
    const tracked = new Map((policy.ignoredCves ?? []).map((entry) => [entry.cve, entry]));
    const today = new Date(now).toISOString().slice(0, 10);
    for (const cve of ignoredCves) {
      const entry = typeof cve === 'string' ? tracked.get(cve) : undefined;
      if (!entry) {
        issues.push(`auditConfig.ignoreCves ${String(cve)} is not tracked in ${policyFile}.`);
        continue;
      }
      if (entry.reviewBy < today) {
        issues.push(`auditConfig.ignoreCves ${cve} reviewBy ${entry.reviewBy} has expired.`);
      }
    }
  }
  return issues;
}

export function npmPublication() {
  const packages = new Map();
  return async (name, version) => {
    if (!packages.has(name)) {
      const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
        headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`npm registry lookup failed for ${name} (HTTP ${response.status})`);
      packages.set(name, await response.json());
    }
    return packages.get(name)?.time?.[version];
  };
}

function auditAt(cwd, run) {
  const result = run('pnpm', ['audit', '--audit-level', 'info', '--json'], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error || ![0, 1].includes(result.status)) {
    throw new Error(`pnpm audit could not complete: ${result.error?.message ?? result.signal ?? result.status}`);
  }
  return auditFindings(result.stdout, result.status);
}

function gitShow(cwd, base, file, run) {
  const result = run('git', ['show', `${base}:${file}`], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error(`Could not read ${file} from resolved base ${base}`);
  }
  return result.stdout;
}

async function baseAuditContext(cwd, base, run) {
  if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error('dependency audit requires a resolved base commit SHA');
  const commit = run('git', ['rev-parse', '--verify', `${base}^{commit}`], { cwd, encoding: 'utf8' });
  if (commit.error || commit.status !== 0 || commit.stdout.trim() !== base) {
    throw new Error('dependency audit requires a valid resolved base commit SHA');
  }
  const hasPolicy = run('git', ['cat-file', '-e', `${base}:${policyFile}`], { cwd });
  if (hasPolicy.error) throw new Error(`Could not inspect ${policyFile} at base ${base}`);
  const policy = hasPolicy.status === 0
    ? loadPolicy(gitShow(cwd, base, policyFile, run))
    : { deferrals: [], temporaryOverrides: [] };
  const files = Object.fromEntries(['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']
    .map((file) => [file, gitShow(cwd, base, file, run)]));
  const yaml = await import('js-yaml');
  const workspace = yaml.load(files['pnpm-workspace.yaml']);
  if (!record(workspace)) throw new Error(`pnpm-workspace.yaml at base ${base} must contain a mapping`);
  return { policy, workspace, files };
}

export async function runAudit({ cwd, base, run = spawnSync, publication = npmPublication(), now }) {
  const findings = auditAt(cwd, run);
  if (!findings.some((entry) => levels.indexOf(entry.severity) >= levels.indexOf('moderate'))) {
    return { errors: [], warnings: [] };
  }
  const { policy, workspace, files } = await baseAuditContext(cwd, base, run);
  const baseFindings = () => {
    const temporary = mkdtempSync(join(tmpdir(), 'kb-pnpm-audit-'));
    try {
      for (const [file, contents] of Object.entries(files)) writeFileSync(join(temporary, file), contents);
      return auditAt(temporary, run);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  };
  return auditIssues({ findings, baseFindings, policy, workspace, publication, now });
}

async function readWorkspace(cwd) {
  const yaml = await import('js-yaml');
  return yaml.load(readFileSync(join(cwd, 'pnpm-workspace.yaml'), 'utf8'));
}

async function main() {
  const [action, base, ...extra] = process.argv.slice(2);
  if (extra.length || (action === 'audit' ? !base : action !== 'expiry' || base)) {
    throw new Error('Usage: dependency-cooldown.mjs audit <base-sha> | expiry');
  }
  const cwd = process.cwd();
  const { errors, warnings } = action === 'audit'
    ? await runAudit({ cwd, base })
    : { errors: await expiryIssues({
      workspace: await readWorkspace(cwd),
      policy: loadPolicy(readFileSync(join(cwd, policyFile), 'utf8')),
      publication: npmPublication(),
    }), warnings: [] };
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log(action === 'expiry' ? 'No pnpm cooldown exceptions are due for removal.' : 'Dependency audit policy passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Dependency cooldown check failed. ${error.message}`);
    process.exitCode = 1;
  });
}
