/**
 * Deliver command — verifies a sealed candidate bundle and ships its exact
 * tarballs to the configured registry. This is the thin-CI half of the
 * "plugin prepares, CI delivers" release plan: CI's only job is to have
 * the right registry credentials and call this one command with the tag —
 * package selection, tag→flow resolution, retry/backoff, and post-delivery
 * verification all live here, not in CI YAML.
 *
 * Deliberately verifies `provenance.json`, the bundle indexes, and
 * `npm/manifest.json` from `--bundle-dir` instead of rediscovering or
 * rebuilding packages. It ships the exact bytes sealed by the hosted
 * candidate builder.
 *
 * Not to be confused with `release stable publish` (`promote.ts`) — that command
 * still re-packs from the working tree at publish time (the older,
 * Verdaccio-pre-flight flow from ADR-0001) and remains in place unchanged.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineCommand, type CLIInput, type PluginCommandContextV3, useLoader, useConfig, useEnv, type CommandResult } from '@kb-labs/sdk';
import { createErrorEnvelope } from '@kb-labs/sdk/errors';
import {
  mergeConfigWithFlow,
  resolvePublishTag,
  resolveDeliveryTargets,
  findTestDeliveryTarget,
  verifyAgainstRegistry,
  type ReleaseConfig,
  type PublishablePackage,
} from '../../core/index.js';
import { isReservedRcCandidateId } from '../../core/candidate-identity.js';
import { verifyPackageTarball } from '../../core/verifier.js';
import { findRepoRoot } from '../../shared/utils';
import { publishPackagesProgrammatic, type PackageToPublish } from '../../shared/publish-programmatic';
import { CandidateBundleError, CandidatePolicyError, verifyCandidateBundle } from '../../shared/candidate-bundle.js';
import { resolveFlowName, type FlowResolvableFlags } from '../../shared/resolve-flow';

const REGISTRY_VERIFY_RETRIES = 5;
const REGISTRY_VISIBILITY_DEADLINE_MS = 15 * 60_000;
const REGISTRY_DIGEST_TIMEOUT_MS = 15_000;
const DIST_TAG_TIMEOUT_MS = 30_000;

function ensureTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

function encodePackagePath(packageName: string): string {
  return packageName.startsWith('@') ? packageName.replace('/', '%2f') : packageName;
}

async function fetchRegistryTarballDigest(
  registryUrl: URL,
  packageName: string,
  version: string,
): Promise<{ sha256: string; integrity: string }> {
  const packagePath = encodePackagePath(packageName);
  const metadataUrl = new URL(`${packagePath}/${encodeURIComponent(version)}`, ensureTrailingSlash(registryUrl.href));
  const metadataResponse = await fetch(metadataUrl, { signal: AbortSignal.timeout(REGISTRY_DIGEST_TIMEOUT_MS) });
  if (!metadataResponse.ok) {
    throw new Error(`Registry metadata request failed for ${packageName}@${version}: HTTP ${metadataResponse.status}`);
  }
  const metadata = await metadataResponse.json() as { dist?: { tarball?: unknown } };
  const tarball = metadata?.dist?.tarball;
  if (typeof tarball !== 'string') {
    throw new Error(`Registry metadata has no tarball URL for ${packageName}@${version}`);
  }
  const tarballUrl = new URL(tarball);
  if (tarballUrl.origin !== registryUrl.origin || tarballUrl.username || tarballUrl.password) {
    throw new Error(`Registry tarball URL is outside the configured registry origin for ${packageName}@${version}`);
  }
  const bytesResponse = await fetch(tarballUrl, { signal: AbortSignal.timeout(REGISTRY_DIGEST_TIMEOUT_MS) });
  if (!bytesResponse.ok) {
    throw new Error(`Registry tarball fetch failed for ${packageName}@${version}: HTTP ${bytesResponse.status}`);
  }
  const bytes = Buffer.from(await bytesResponse.arrayBuffer());
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

async function readCurrentDistTag(
  registryUrl: URL,
  packageName: string,
  tag: string,
): Promise<string | undefined> {
  const packagePath = encodePackagePath(packageName);
  const packumentUrl = new URL(packagePath, ensureTrailingSlash(registryUrl.href));
  const response = await fetch(packumentUrl, { signal: AbortSignal.timeout(REGISTRY_DIGEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Registry packument request failed for ${packageName}: HTTP ${response.status}`);
  }
  const packument = await response.json() as { 'dist-tags'?: Record<string, string> };
  return packument['dist-tags']?.[tag];
}

function addDistTag(options: {
  name: string;
  version: string;
  tag: string;
  registry: string;
  token?: string;
}): Promise<void> {
  const { name, version, tag, registry, token } = options;
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (token) {
      env.NODE_AUTH_TOKEN = token;
      const registryHost = new URL(registry).host;
      delete env[`NPM_CONFIG_//${registryHost}/:_authToken`];
      env[`npm_config_//${registryHost}/:_authToken`] = token;
    }
    const child = spawn(
      'npm',
      ['dist-tag', 'add', `${name}@${version}`, tag, `--registry=${registry}`, '--no-update-notifier'],
      { stdio: ['ignore', 'pipe', 'pipe'], shell: false, env },
    );
    let stderr = '';
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) { return; }
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`npm dist-tag add timed out after ${DIST_TAG_TIMEOUT_MS}ms for ${name}@${version}`));
    }, DIST_TAG_TIMEOUT_MS);
    timer.unref();
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) { return; }
      settled = true;
      if (code === 0) { resolvePromise(); }
      else { reject(new Error(stderr || stdout || `npm dist-tag add exited with code ${code}`)); }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) { return; }
      settled = true;
      reject(err);
    });
  });
}

interface DeliverFlags extends FlowResolvableFlags {
  'bundle-dir'?: string;
  'expected-digest'?: string;
  'rc-workflow-run-id'?: string;
  'rc-gate-run-id'?: string;
  'candidate-id'?: string;
  commit?: string;
  version?: string;
  tag?: string;
  target?: string;
  otp?: string;
  access?: string;
  'dry-run'?: boolean;
  json?: boolean;
}

interface DeliverFailure {
  name: string;
  version: string;
  error: string;
  errorCode?: string;
  errorHint?: string;
}

interface DeliverPayload {
  success: boolean;
  registry?: string;
  published?: Array<{ name: string; version: string }>;
  failed?: DeliverFailure[];
  verifyIssues?: string[];
}

/**
 * Append a markdown summary to the GitHub Actions job summary panel, when
 * running under Actions (`GITHUB_STEP_SUMMARY` is set) — otherwise a no-op.
 * This is what actually makes a failure diagnosable without digging through
 * raw step logs: the exact npm error, per package, rendered right in the
 * run's UI instead of buried in thousands of log lines.
 */
function writeGithubStepSummary(markdown: string): void {
  const summaryPath = useEnv('GITHUB_STEP_SUMMARY');
  if (!summaryPath) { return; }
  try {
    appendFileSync(summaryPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`);
  } catch {
    // Best-effort — never let summary writing fail the actual delivery.
  }
}

function buildFailureSummaryMarkdown(target: string, registry: string, publishedCount: number, failed: DeliverFailure[]): string {
  const lines: string[] = [
    `## ❌ \`release artifact publish --target ${target}\` — ${failed.length} package(s) failed`,
    '',
    `${publishedCount} package(s) delivered successfully; ${failed.length} did not.`,
    '',
  ];
  for (const f of failed) {
    lines.push(`### \`${f.name}@${f.version}\`${f.errorCode ? ` — \`${f.errorCode}\`` : ''}`);
    if (f.errorHint) { lines.push('', `**${f.errorHint}**`); }
    lines.push('', '```', f.error.slice(0, 2000), '```', '');
  }
  return lines.join('\n');
}

export default defineCommand({
  id: 'release:deliver',
  description: 'Verify and deliver the exact tarballs in a sealed candidate bundle to the configured registry',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<DeliverFlags>): Promise<CommandResult<DeliverPayload>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      const fileConfig = await useConfig<ReleaseConfig>();
      const baseConfig: ReleaseConfig = fileConfig ?? {};

      const flowResult = resolveFlowName(baseConfig, flags);
      if (typeof flowResult !== 'string') {
        const msg = `release:deliver ${flowResult.error}`;
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: msg, hint: 'Check the release flow configuration, then rerun `kb release artifact publish`.' } };
      }
      const config: ReleaseConfig = mergeConfigWithFlow(baseConfig, flowResult);

      const dryRun = flags['dry-run'];
      const targetName = flags.target;
      const targets = resolveDeliveryTargets(baseConfig, flowResult);
      const target = targetName ? targets[targetName] : undefined;
      if (!targetName || !target) {
        const hint = targetName
          ? `Declare release.flows.${flowResult}.deliveryTargets.${targetName} with a registry URL and kind 'test' or 'public', then rerun kb release artifact publish --target ${targetName}.`
          : `Choose a declared target in release.flows.${flowResult}.deliveryTargets, then rerun kb release artifact publish --target <name>.`;
        return {
          ok: false,
          error: createErrorEnvelope('KB_RELEASE_DELIVERY_TARGET_INVALID', {
            message: `Release flow ${flowResult} does not declare delivery target ${targetName ?? '(required)'}.`,
            hint,
            details: { flow: flowResult, target: targetName ?? '(required)' },
          }),
        };
      }
      const { registry, kind } = target;

      const bundleDir = resolve(repoRoot, flags['bundle-dir'] ?? '.kb/release/bundle');
      const expectedDigest = flags['expected-digest'];
      const candidateId = flags['candidate-id'];
      const commit = flags.commit;
      const version = flags.version;
      if (!expectedDigest || !candidateId || !commit || !version) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'Candidate delivery requires the hosted bundle digest and expected candidate identity.',
            hint: 'Read candidateId, commit, flow, version, and bundleDigest from the hosted build run summary, then pass them as --candidate-id, --commit, --flow, --version, and --expected-digest.',
          },
        };
      }
      if (isReservedRcCandidateId(candidateId)) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'RC candidates cannot be delivered through the legacy publication path.',
            hint: 'RC delivery requires a verified isolated release receipt.',
          },
        };
      }
      const rcWorkflowRunId = flags['rc-workflow-run-id'];
      const rcGateRunId = flags['rc-gate-run-id'];
      if ((rcWorkflowRunId || rcGateRunId) && (!/^\d+$/.test(rcWorkflowRunId ?? '') || !/^\d+$/.test(rcGateRunId ?? ''))) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'RC verification requires both trusted hosted run IDs.',
            hint: 'Supply --rc-workflow-run-id and --rc-gate-run-id from independently verified hosted evidence.',
          },
        };
      }
      if (rcWorkflowRunId && kind !== 'test') {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'RC delivery requires an isolated test target.',
            hint: 'Select a declared test target. Stable promotion requires a verified release receipt.',
          },
        };
      }
      const trust = { expectedDigest, candidateId, commit, flow: flowResult, version };
      let candidate: ReturnType<typeof verifyCandidateBundle>;
      try {
        candidate = verifyCandidateBundle(bundleDir, trust, {
          targetKind: kind,
          ...(rcWorkflowRunId && rcGateRunId ? { rcEvidence: { workflowRunId: rcWorkflowRunId, gateRunId: rcGateRunId } } : {}),
        });
      } catch (error) {
        if (!(error instanceof CandidateBundleError)) throw error;
        if (error instanceof CandidatePolicyError) {
          const testTarget = findTestDeliveryTarget(targets);
          const hint = error.reason === 'channel-gate'
            ? `${error.message}. After it passes, rerun: kb release artifact publish --target ${targetName}.`
            : testTarget
              ? `${error.message} Deliver an ungated channel to the test target with: kb release artifact publish --target ${testTarget}.`
              : `${error.message} Declare a test target or change the channel gate policy before delivery.`;
          return {
            ok: false,
            error: createErrorEnvelope('KB_RELEASE_CANDIDATE_POLICY_REJECTED', {
              message: error.message,
              hint,
              details: { candidateId, target: targetName },
            }),
          };
        }
        const command = `kb release artifact publish --flow ${flowResult} --bundle-dir "${bundleDir}" --expected-digest "${expectedDigest}" --candidate-id "${candidateId}" --commit "${commit}" --version "${version}" --target ${targetName} --json`;
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: error.message,
            hint: `Download the complete candidate bundle from its hosted build, then retry with: ${command}`,
          },
        };
      }

      const npmTag = flags.tag ?? resolvePublishTag(config, candidate.provenance.channel);

      const packages: PackageToPublish[] = candidate.artifacts.map(a => ({
        name: a.name,
        version: a.version,
        path: candidate.artifactsDir,
        tarballPath: join(candidate.artifactsDir, a.tarball),
      }));

      if (dryRun) {
        for (const pkg of packages) {
          const issues = verifyPackageTarball(pkg.tarballPath!, pkg.name, pkg.version);
          if (issues.length) return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: issues.join('; '), hint: 'Build a new candidate bundle, then retry the delivery.' } };
        }
      }

      const publishLoader = useLoader(`Delivering ${packages.length} package(s) to ${registry}...`);
      publishLoader.start();

      // Publishing pre-built tarballs via `npm publish <tarball>` specifically
      // (not pnpm/yarn) — these were packed with `npm pack` in `release
      // stage`, and npm's tarball-argument publish is the well-established
      // path; no need to introduce pnpm/yarn tarball-publish behavior here.
      const publishResult = await publishPackagesProgrammatic({
        packages,
        packageManager: 'npm',
        dryRun,
        otp: flags.otp,
        tag: npmTag,
        access: (flags.access as 'public' | 'restricted' | undefined) ?? config.publish?.access,
        registry,
      });

      const alreadyPublishedResults = publishResult.results.filter(result => result.alreadyPublished);
      if (alreadyPublishedResults.length > 0) {
        const registryUrl = new URL(registry);
        const token = useEnv('NPM_TOKEN') ?? useEnv('NODE_AUTH_TOKEN');
        for (const entry of alreadyPublishedResults) {
          const artifact = candidate.artifacts.find(a => a.name === entry.name && a.version === entry.version);
          if (!artifact) {
            publishLoader.fail(`Immutable version already exists with missing candidate artifact: ${entry.name}@${entry.version}`);
            return {
              ok: false,
              error: createErrorEnvelope('KB_RELEASE_VERSION_CONFLICT', {
                details: { package: entry.name, version: entry.version },
                hint: `Build a new higher-version candidate with kb release plan --flow ${flowResult} --channel canary --bump patch --json, then deliver its bundle using the digest and identity values in the hosted build run summary.`,
              }),
            };
          }
          const localBytes = readFileSync(join(candidate.artifactsDir, artifact.tarball));
          const expectedSha256 = artifact.sha256;
          const expectedIntegrity = `sha512-${createHash('sha512').update(localBytes).digest('base64')}`;
          let actual: { sha256: string; integrity: string };
          try {
            actual = await fetchRegistryTarballDigest(registryUrl, entry.name, entry.version);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            publishLoader.fail(`Immutable version already exists and could not be verified: ${entry.name}@${entry.version}`);
            return {
              ok: false,
              error: createErrorEnvelope('KB_RELEASE_VERSION_CONFLICT', {
                message: `Registry already contains ${entry.name}@${entry.version} and its bytes could not be verified: ${reason}`,
                details: { package: entry.name, version: entry.version },
                hint: `Build a new higher-version candidate with kb release plan --flow ${flowResult} --channel canary --bump patch --json, then deliver its bundle using the digest and identity values in the hosted build run summary.`,
              }),
            };
          }
          if (actual.sha256 !== expectedSha256 || actual.integrity !== expectedIntegrity) {
            publishLoader.fail(`Immutable version bytes conflict with candidate: ${entry.name}@${entry.version}`);
            return {
              ok: false,
              error: createErrorEnvelope('KB_RELEASE_VERSION_CONFLICT', {
                message: `Registry bytes conflict with candidate for ${entry.name}@${entry.version} (expected sha256=${expectedSha256}, actual sha256=${actual.sha256}).`,
                details: { package: entry.name, version: entry.version },
                hint: `Build a new higher-version candidate with kb release plan --flow ${flowResult} --channel canary --bump patch --json, then deliver its bundle using the digest and identity values in the hosted build run summary.`,
              }),
            };
          }
          if (!dryRun) {
            try {
              const currentTagVersion = await readCurrentDistTag(registryUrl, entry.name, npmTag);
              if (currentTagVersion !== entry.version) {
                await addDistTag({ name: entry.name, version: entry.version, tag: npmTag, registry, token });
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              publishLoader.fail(`Failed to ensure dist-tag "${npmTag}" on identical package ${entry.name}@${entry.version}`);
              return {
                ok: false,
                error: {
                  code: 'KB_RUNTIME_COMMAND_FAILED',
                  message: `Bytes match for ${entry.name}@${entry.version}, but ensuring dist-tag "${npmTag}" failed: ${reason}`,
                  hint: `Retry delivery with: kb release artifact publish --flow ${flowResult} --bundle-dir "${bundleDir}" --expected-digest "${expectedDigest}" --candidate-id "${candidateId}" --commit "${commit}" --version "${version}" --target ${targetName} --json`,
                },
              };
            }
          }
        }
      }

      const failed = publishResult.results.filter(r => !r.success);
      if (publishResult.failed.length > 0) {
        publishLoader.fail(`${publishResult.failed.length} package(s) failed to publish`);
        const publishedList = publishResult.results.filter(r => r.success).map(r => ({ name: r.name, version: r.version }));
        const failedList: DeliverFailure[] = packages
          .filter(pkg => publishResult.failed.includes(`${pkg.name}@${pkg.version}`))
          .map(pkg => {
            const failure = failed.find(result => result.name === pkg.name && result.version === pkg.version);
            return {
              name: pkg.name,
              version: pkg.version,
              error: failure?.error ?? publishResult.errors[0] ?? 'Registry rejected package delivery',
              errorCode: failure?.errorCode,
              errorHint: failure?.errorHint,
            };
          });
        const result: DeliverPayload = { success: false, registry, published: publishedList, failed: failedList };

        writeGithubStepSummary(buildFailureSummaryMarkdown(targetName, registry, publishedList.length, failedList));

        const retryCommand = `kb release artifact publish --flow ${flowResult} --bundle-dir "${bundleDir}" --expected-digest "${expectedDigest}" --candidate-id "${candidateId}" --commit "${commit}" --version "${version}" --target ${targetName} --json`;
        const firstFailure = failedList[0];
        const message = firstFailure
          ? `Delivery to ${registry} failed for ${firstFailure.name}@${firstFailure.version}${firstFailure.errorCode ? ` (${firstFailure.errorCode})` : ''}`
          : `Delivery to ${registry} failed for ${publishResult.failed.length} package(s)`;
        const recovery = firstFailure?.errorCode === 'E401'
          ? `Configure registry credentials with \`npm adduser --registry "${registry}" --auth-type=legacy\` or NPM_TOKEN/NODE_AUTH_TOKEN.`
          : firstFailure?.errorHint ?? 'Check registry access and the candidate package details.';
        const response = { ok: false as const, error: { code: 'KB_RUNTIME_COMMAND_FAILED' as const, message, hint: `${recovery} Then retry with: ${retryCommand}` } };
        if (!flags.json) {
          ctx.ui?.sideBox?.({
            title: `Deliver — ${registry}`,
            sections: [{
              header: `Failed (${publishedList.length} delivered ok)`,
              items: failedList.map(r => `${ctx.ui.symbols.error} ${r.name}@${r.version}${r.errorCode ? ` [${r.errorCode}]` : ''} — ${r.errorHint ?? 'Registry rejected this package.'}`),
            }],
            status: 'error',
          });
        }
        return response;
      }
      publishLoader.succeed(`Delivered ${publishResult.results.length} package(s) to ${registry}`);
      if (dryRun) {
        return { success: true, registry, published: publishResult.results.map(({ name, version }) => ({ name, version })) };
      }

      // Post-delivery verification against the real registry — this is the
      // gap `release stable publish` always had (it never verified anything after
      // publishing). Real npm has propagation lag Verdaccio doesn't, hence
      // the retry budget here instead of a single-shot check.
      const verifyLoader = useLoader('Verifying delivery against the registry...');
      verifyLoader.start();
      const verifyTargets: PublishablePackage[] = candidate.artifacts.map(a => ({ name: a.name, version: a.version, path: candidate.artifactsDir }));
      const verifyResults = await verifyAgainstRegistry(verifyTargets, {
        registry,
        retries: REGISTRY_VERIFY_RETRIES,
        visibilityDeadlineMs: REGISTRY_VISIBILITY_DEADLINE_MS,
        logger: ctx.platform?.logger,
      });
      const verifyIssues = verifyResults.flatMap(r => r.issues);

      const result: DeliverPayload = {
        success: verifyIssues.length === 0,
        registry,
        published: publishResult.results.map(r => ({ name: r.name, version: r.version })),
        verifyIssues,
      };

      if (verifyIssues.length > 0) {
        // The publish already succeeded and is live — never attempt
        // npm unpublish here. Surface loudly and let a human decide.
        verifyLoader.fail(`Delivery verification found ${verifyIssues.length} issue(s) — packages are published, verification failed`);
        writeGithubStepSummary([
        `## ⚠️ \`release artifact publish --registry ${registry}\` — publish succeeded, verification found ${verifyIssues.length} issue(s)`,
          '',
          'Packages are already live on the registry — this is a verification problem, not a publish failure, and nothing was rolled back (npm unpublish is never attempted automatically).',
          '',
          ...verifyIssues.map(i => `- ${i}`),
        ].join('\n'));
      } else {
        verifyLoader.succeed('Delivery verified against the registry');
      }

      if (flags.json) {
        const response = verifyIssues.length === 0
          ? result
          : { ok: false as const, error: { code: 'KB_RUNTIME_COMMAND_FAILED' as const, message: `Delivery verification to ${registry} failed after publish completed`, hint: `Packages are already in the registry; inspect verification issues, then retry with: kb release artifact publish --flow ${flowResult} --bundle-dir "${bundleDir}" --expected-digest "${expectedDigest}" --candidate-id "${candidateId}" --commit "${commit}" --version "${version}" --target ${targetName} --json` } };
        return response;
      }

      ctx.ui?.sideBox?.({
        title: `Deliver — ${registry}`,
        sections: [
          { header: `Delivered to ${registry} (tag: ${npmTag})`, items: publishResult.results.map(r => `${ctx.ui.symbols.success} ${r.name}@${r.version}`) },
          ...(verifyIssues.length > 0 ? [{ header: 'Verification issues', items: verifyIssues.map(i => `${ctx.ui.symbols.error} ${i}`) }] : []),
        ],
        status: verifyIssues.length === 0 ? 'success' : 'error',
      });

      return verifyIssues.length === 0
        ? result
          : { ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: `Delivery verification to ${registry} failed`, hint: `Packages are already in the registry; inspect verification issues, then retry with: kb release artifact publish --flow ${flowResult} --bundle-dir "${bundleDir}" --expected-digest "${expectedDigest}" --candidate-id "${candidateId}" --commit "${commit}" --version "${version}" --target ${targetName} --json` } };
    },
  },
});
