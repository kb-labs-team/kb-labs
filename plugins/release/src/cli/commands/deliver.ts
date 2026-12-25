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
  parseMarketplaceTarget,
  publishToMarketplaceRegistry,
  MarketplacePublishError,
  type CompatibilityMatrix,
  type ReleaseConfig,
  type PublishablePackage,
} from '../../core/index.js';
import { emitReleaseActivity, RELEASE_ACTIVITY_EVENTS } from '../../infra/activity.js';
import { isReservedRcCandidateId } from '../../core/candidate-identity.js';
import { verifyPackageTarball } from '../../core/verifier.js';
import { findRepoRoot } from '../../shared/utils';
import { publishPackagesProgrammatic, type PackageToPublish } from '../../shared/publish-programmatic';
import { CandidateBundleError, CandidatePolicyError, verifyCandidateBundle } from '../../shared/candidate-bundle.js';
import { resolveFlowName, type FlowResolvableFlags } from '../../shared/resolve-flow';

const REGISTRY_VERIFY_RETRIES = 5;
const REGISTRY_VISIBILITY_DEADLINE_MS = 15 * 60_000;
const REGISTRY_CHECK_CONCURRENCY = 8;
const REGISTRY_FETCH_TIMEOUT_MS = 30_000;

interface RegistryTarballDigest {
  sha256: string;
  integrity: string;
}

async function fetchRegistryTarballDigest(
  registry: string,
  packageName: string,
  version: string,
): Promise<RegistryTarballDigest> {
  const registryUrl = new URL(registry);
  const baseHref = registryUrl.href.endsWith('/') ? registryUrl.href : `${registryUrl.href}/`;
  const packagePath = packageName.startsWith('@') ? packageName.replace('/', '%2f') : packageName;
  const metadataUrl = new URL(`${packagePath}/${encodeURIComponent(version)}`, baseHref);

  const metadataResponse = await fetch(metadataUrl, { signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS) });
  if (!metadataResponse.ok) {
    throw new Error(`registry metadata returned HTTP ${metadataResponse.status}`);
  }
  const metadata = await metadataResponse.json() as { dist?: { tarball?: unknown } };
  const tarball = metadata?.dist?.tarball;
  if (typeof tarball !== 'string') {
    throw new Error('registry metadata is missing dist.tarball');
  }
  const tarballUrl = new URL(tarball);
  if (tarballUrl.origin !== registryUrl.origin || tarballUrl.username || tarballUrl.password) {
    throw new Error('registry tarball URL is outside the configured registry origin');
  }
  const bytesResponse = await fetch(tarballUrl, { signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS) });
  if (!bytesResponse.ok) {
    throw new Error(`registry tarball download returned HTTP ${bytesResponse.status}`);
  }
  const bytes = Buffer.from(await bytesResponse.arrayBuffer());
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

async function findAlreadyPublishedConflict(
  registry: string,
  alreadyPublished: Array<{ name: string; version: string }>,
  expectedShaByKey: Map<string, string>,
): Promise<{ name: string; version: string; reason: string } | undefined> {
  let conflict: { name: string; version: string; reason: string } | undefined;
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(REGISTRY_CHECK_CONCURRENCY, alreadyPublished.length) },
    async () => {
      while (!conflict) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= alreadyPublished.length) return;
        const entry = alreadyPublished[idx]!;
        const expectedSha = expectedShaByKey.get(`${entry.name}@${entry.version}`);
        if (!expectedSha) {
          conflict = { name: entry.name, version: entry.version, reason: 'missing candidate artifact SHA-256' };
          return;
        }
        try {
          const actual = await fetchRegistryTarballDigest(registry, entry.name, entry.version);
          if (actual.sha256 !== expectedSha.toLowerCase()) {
            conflict = {
              name: entry.name,
              version: entry.version,
              reason: `registry SHA-256 ${actual.sha256} differs from candidate ${expectedSha.toLowerCase()}`,
            };
          }
        } catch (err) {
          conflict = {
            name: entry.name,
            version: entry.version,
            reason: `could not verify existing registry bytes: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    },
  );
  await Promise.all(workers);
  return conflict;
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
  'package-dir'?: string;
  tarball?: string;
  'registry-url'?: string;
  'author-handle'?: string;
  channel?: 'canary' | 'stable';
  'compatibility-matrix'?: string;
  'allow-breaking'?: boolean;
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
      const dryRun = flags['dry-run'];
      const targetName = flags.target;

      // Independent plugin/adapter releases publish ONLY to the Marketplace Registry
      // (never touching `release-index.json` or npm).
      const marketplaceTarget = parseMarketplaceTarget(targetName);
      if (marketplaceTarget) {
        const version = flags.version;
        if (!version) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_INPUT_INVALID',
              message: `Marketplace publish for ${targetName} requires --version.`,
              hint: `Pass --version <semver> with --target ${targetName}.`,
            },
          };
        }
        const registryUrl = flags['registry-url'] ?? useEnv('KB_REGISTRY_URL') ?? '';
        const token = useEnv('KB_REGISTRY_TOKEN') ?? '';
        const signingKey = useEnv('KB_REGISTRY_SIGNING_KEY') ?? undefined;
        const authorHandle = flags['author-handle'] ?? useEnv('KB_REGISTRY_AUTHOR_HANDLE') ?? undefined;

        let compatibilityMatrix: CompatibilityMatrix | undefined;
        if (flags['compatibility-matrix']) {
          try {
            const raw = readFileSync(resolve(repoRoot, flags['compatibility-matrix']), 'utf-8');
            compatibilityMatrix = JSON.parse(raw) as CompatibilityMatrix;
          } catch (err) {
            return {
              ok: false,
              error: {
                code: 'KB_RUNTIME_INPUT_INVALID',
                message: `Failed to read --compatibility-matrix "${flags['compatibility-matrix']}": ${err instanceof Error ? err.message : String(err)}`,
                hint: 'Provide a valid JSON file containing a CompatibilityMatrix object.',
              },
            };
          }
        }

        try {
          const published = await publishToMarketplaceRegistry({
            target: marketplaceTarget,
            version,
            packageDir: flags['package-dir'] ? resolve(repoRoot, flags['package-dir']) : undefined,
            tarballPath: flags.tarball ? resolve(repoRoot, flags.tarball) : undefined,
            registryUrl,
            token,
            authorHandle,
            channel: flags.channel,
            signingKey,
            compatibilityMatrix,
            allowBreaking: Boolean(flags['allow-breaking']),
            dryRun: Boolean(dryRun),
          });

          if (!dryRun) {
            await emitReleaseActivity(
              RELEASE_ACTIVITY_EVENTS.DELIVERED,
              `Delivered ${published.target}@${published.version} to Marketplace Registry`,
              {
                logger: ctx.platform?.logger,
                references: [
                  { kind: marketplaceTarget.kind, id: marketplaceTarget.id, label: published.packageName },
                  { kind: 'version', id: published.version, label: published.version },
                  { kind: 'registry', id: published.registryUrl, label: published.registryUrl },
                ],
              },
            );
          }

          return {
            success: true,
            registry: published.registryUrl,
            published: [{ name: published.packageName, version: published.version }],
          };
        } catch (err) {
          if (err instanceof MarketplacePublishError) {
            return {
              ok: false,
              error: {
                code: 'KB_RUNTIME_COMMAND_FAILED',
                message: `[${err.code}] ${err.message}`,
                ...(err.hint ? { hint: err.hint } : {}),
              },
            };
          }
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_COMMAND_FAILED',
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }

      const flowResult = resolveFlowName(baseConfig, flags);
      if (typeof flowResult !== 'string') {
        const msg = `release:deliver ${flowResult.error}`;
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: msg, hint: 'Check the release flow configuration, then rerun `kb release artifact publish`.' } };
      }
      const config: ReleaseConfig = mergeConfigWithFlow(baseConfig, flowResult);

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

      const alreadyPublished = publishResult.results.filter(result => result.alreadyPublished);
      const expectedShaByKey = new Map(candidate.artifacts.map(a => [`${a.name}@${a.version}`, a.sha256.toLowerCase()]));
      if (alreadyPublished.length > 0 && !dryRun) {
        const conflict = await findAlreadyPublishedConflict(registry, alreadyPublished, expectedShaByKey);
        if (conflict) {
          publishLoader.fail(`Immutable version conflict: ${conflict.name}@${conflict.version} (${conflict.reason})`);
          const error = createErrorEnvelope('KB_RELEASE_VERSION_CONFLICT', {
            message: `Version ${conflict.name}@${conflict.version} already exists on ${registry} with incompatible or unverifiable bytes (${conflict.reason}).`,
            details: { package: conflict.name, version: conflict.version },
            hint: `Build a new higher-version candidate with kb release plan --flow ${flowResult} --channel canary --bump patch --json, then deliver its bundle using the digest and identity values in the hosted build run summary.`,
          });
          return { ok: false, error };
        }
        ctx.platform?.logger?.info?.(
          `${alreadyPublished.length} already-published package(s) matched candidate SHA-256 byte-for-byte — treating as idempotent success`,
        );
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
      const acceptedCount = publishResult.results.filter(r => r.accepted).length;
      if (acceptedCount > 0) {
        publishLoader.succeed(
          `Delivered ${publishResult.results.length} package(s) to ${registry} (${acceptedCount} accepted via HTTP 202 for async processing)`,
        );
      } else {
        publishLoader.succeed(`Delivered ${publishResult.results.length} package(s) to ${registry}`);
      }
      if (dryRun) {
        return { success: true, registry, published: publishResult.results.map(({ name, version }) => ({ name, version })) };
      }

      // Post-delivery verification against the real registry — this is the
      // gap `release stable publish` always had (it never verified anything after
      // publishing). Real npm has propagation lag Verdaccio doesn't, hence
      // the shared bounded-parallel deadline budget here.
      const verifyLoader = useLoader('Verifying delivery against the registry...');
      verifyLoader.start();
      const verifyTargets: PublishablePackage[] = candidate.artifacts.map(a => ({ name: a.name, version: a.version, path: candidate.artifactsDir }));
      const verifyResults = await verifyAgainstRegistry(verifyTargets, {
        registry,
        retries: REGISTRY_VERIFY_RETRIES,
        visibilityDeadlineMs: REGISTRY_VISIBILITY_DEADLINE_MS,
        concurrency: REGISTRY_CHECK_CONCURRENCY,
        expectedDigests: Object.fromEntries(expectedShaByKey),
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
        await emitReleaseActivity(
          RELEASE_ACTIVITY_EVENTS.DELIVERED,
          `Delivered ${publishResult.results.length} package(s) for ${flowResult}@${version} to ${targetName}`,
          {
            logger: ctx.platform?.logger,
            references: [
              { kind: 'release-candidate', id: candidateId, label: `${flowResult}@${version}` },
              { kind: 'target', id: targetName, label: registry },
            ],
          },
        );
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
