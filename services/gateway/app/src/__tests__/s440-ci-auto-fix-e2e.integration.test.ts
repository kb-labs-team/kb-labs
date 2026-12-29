/**
 * Zero-mock end-to-end integration test proving the complete Red-CI Auto-Fix
 * trigger loop:
 *   .kb/triggers/ci-failure-auto-fix.yaml (plan/apply)
 *   -> HMAC-signed GitHub workflow_run.completed webhook -> Gateway 202
 *   -> EventInboxStore (normalized commit-SHA correlationKey)
 *   -> TriggerDispatcher (admission filter: same-repo CI (PR) pull_request only)
 *   -> real ci-auto-fix-{diagnose,patch,verify,push}.mjs against bare git remote
 *   -> WaitForwardStore obligations (normalized commit-SHA correlationKey, Docs Bot vs CI (PR))
 */

import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import {
  ConnectionStore,
  EventInboxStore,
  SubscriptionStore,
  WaitForwardStore,
  applyYamlTriggerImport,
  extractEventCorrelationKey,
  planYamlTriggerImport,
} from '@kb-labs/gateway-core';
import { YamlTriggerSpecSchema } from '@kb-labs/gateway-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { WebhookHistoryStore } from '../webhook/history-store.js';
import { registerWebhookRoutes } from '../webhook/router.js';
import { createDurableWebhookBridge } from '../webhook/durable-adapter.js';
import { TriggerDispatcher, type SubmitAutomationInput } from '../triggers/dispatcher.js';

const requireFromHere = createRequire(import.meta.url);
const parseYaml = (requireFromHere('js-yaml') as { load: (src: string) => unknown }).load;

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'KB E2E',
      GIT_AUTHOR_EMAIL: 'e2e@kblabs.local',
      GIT_COMMITTER_NAME: 'KB E2E',
      GIT_COMMITTER_EMAIL: 'e2e@kblabs.local',
    },
  }).trim();
}

function signGithubPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('Red-CI Auto-Fix trigger end-to-end (S-440.6, S-440.8, S-440.9)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupStack() {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'kb-s440-e2e-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const remoteDir = join(tmpRoot, 'remote.git');
    const seedDir = join(tmpRoot, 'seed');
    const cloneRoot = join(tmpRoot, 'clones');
    const ledgerPath = join(tmpRoot, 'ledger.json');
    const logsFile = join(tmpRoot, 'ci-failure.log');
    writeFileSync(logsFile, 'FAIL math.test.mjs\nAssertionError: -1 !== 5\n');

    runGit(tmpRoot, ['init', '--bare', '-b', 'master', remoteDir]);
    runGit(tmpRoot, ['init', '-b', 'master', seedDir]);
    runGit(seedDir, ['remote', 'add', 'origin', remoteDir]);
    writeFileSync(join(seedDir, 'math.mjs'), 'export const add = (a, b) => a - b;\n');
    writeFileSync(
      join(seedDir, 'math.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './math.mjs';\nassert.equal(add(2, 3), 5);\n",
    );
    runGit(seedDir, ['add', '.']);
    runGit(seedDir, ['commit', '-m', 'chore: base']);
    runGit(seedDir, ['push', 'origin', 'HEAD:refs/heads/master']);

    const branch = 'kb/red-ci-e2e';
    runGit(seedDir, ['checkout', '-b', branch]);
    writeFileSync(join(seedDir, 'pr.txt'), 'e2e pr\n');
    runGit(seedDir, ['add', 'pr.txt']);
    runGit(seedDir, ['commit', '-m', 'feat: red ci pr']);
    const failedSha = runGit(seedDir, ['rev-parse', 'HEAD']);
    runGit(seedDir, ['push', 'origin', `HEAD:refs/heads/${branch}`]);

    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const historyStore = new WebhookHistoryStore(docs);
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({ docs, eventBus });
    const subscriptionStore = new SubscriptionStore({ docs });
    const waitForwardStore = new WaitForwardStore({ docs });
    const forwardedObligations: Array<{
      eventId: string;
      eventType: string;
      correlationKey: string;
      payload?: Record<string, unknown>;
    }> = [];

    const secret = 'whsec_s440_e2e';
    await connectionStore.create({
      connectionId: 'github',
      tenantId: 'tenant-1',
      provider: 'github',
      enabled: true,
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: secret,
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      requireBodyHashCheck: true,
      sourceBindings: { repositoryIds: ['777'] },
    });

    // Import real .kb/triggers/ci-failure-auto-fix.yaml through the real YAML import planner/applier
    const triggerYamlPath = resolve(REPO_ROOT, '.kb/triggers/ci-failure-auto-fix.yaml');
    const triggerSpec = YamlTriggerSpecSchema.parse(parseYaml(readFileSync(triggerYamlPath, 'utf8')));
    expect(triggerSpec.enabled).toBe(false);

    const plan = planYamlTriggerImport([], [triggerSpec], 'master');
    const applied = await applyYamlTriggerImport(plan, {
      store: subscriptionStore,
      tenantId: 'tenant-1',
      projectId: 'prj_kb',
    });
    expect(applied.created).toHaveLength(1);
    expect(applied.created[0]?.enabled).toBe(false);

    // Operator explicitly enables the imported trigger
    const createdSub = applied.created[0]!;
    await subscriptionStore.update(
      triggerSpec.subscriptionId,
      { enabled: true },
      { expectedRevision: createdSub.revision ?? 1 },
    );

    const admitted: SubmitAutomationInput[] = [];
    const dispatcher = new TriggerDispatcher({
      eventInbox: eventInboxStore,
      subscriptions: {
        getById: (id) => subscriptionStore.getById(id),
        list: (filter) =>
          subscriptionStore.listByProject(
            filter?.tenantId ?? 'tenant-1',
            filter?.projectId ?? 'prj_kb',
            { includeDeleted: filter?.includeDeleted },
          ),
      },
      workerId: 'dispatcher-e2e',
      leaseMs: 30_000,
      onPersistWaitObligations: async (event, eventId, receivedAtMs) => {
        const correlationKey = extractEventCorrelationKey(event);
        if (!correlationKey) {
          return;
        }
        await waitForwardStore.enqueue({
          tenantId: event.tenantId,
          projectId: 'prj_kb',
          eventId,
          eventType: event.type,
          correlationKey,
          payload: event.data,
          receivedAtMs,
        });
      },
      onEventReconciled: async (_event, eventId) => {
        const obligations = await waitForwardStore.list({ eventId, status: 'pending' });
        for (const obligation of obligations) {
          forwardedObligations.push({
            eventId: obligation.eventId,
            eventType: obligation.eventType,
            correlationKey: obligation.correlationKey,
            payload: obligation.payload,
          });
          await waitForwardStore.markDelivered(obligation.obligationId);
        }
      },
      submitAutomation: async (input) => {
        admitted.push(input);
        return { status: 'admitted', runId: `run_${admitted.length}` };
      },
    });

    const bridge = createDurableWebhookBridge({ connectionStore, eventInboxStore });
    const app = Fastify({ logger: false });
    cleanups.push(async () => {
      await app.close();
    });
    await registerWebhookRoutes(app, {
      cache,
      broker,
      logger,
      manifests: [],
      historyStore,
      connections: bridge.connections,
      eventIngestor: bridge.eventIngestor,
    });
    await app.ready();

    const sendGithubWebhook = async (deliveryId: string, payloadObj: Record<string, unknown>) => {
      const payload = JSON.stringify(payloadObj);
      return app.inject({
        method: 'POST',
        url: '/webhooks/v1/github',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': signGithubPayload(secret, payload),
        },
        payload,
      });
    };

    return {
      remoteDir,
      cloneRoot,
      ledgerPath,
      logsFile,
      branch,
      failedSha,
      eventInboxStore,
      waitForwardStore,
      forwardedObligations,
      dispatcher,
      admitted,
      sendGithubWebhook,
    };
  }

  // case: S-440.8
  // case: S-440.9
  // case: S-440.6
  it('routes only CI (PR) failures through real scripts and settles wait-event on CI (PR) success ignoring Docs Bot', async () => {
    const s = await setupStack();

    // Unrelated workflow and merge_group failures must NOT trigger auto-fix
    expect(
      (
        await s.sendGithubWebhook('deliv-docs-fail', {
          action: 'completed',
          repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
          workflow_run: {
            id: 101,
            run_attempt: 1,
            name: 'Docs Bot',
            event: 'pull_request',
            conclusion: 'failure',
            head_branch: s.branch,
            head_sha: s.failedSha,
            head_repository: { id: 777 },
            pull_requests: [{ number: 42 }],
          },
        })
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await s.sendGithubWebhook('deliv-mq-fail', {
          action: 'completed',
          repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
          workflow_run: {
            id: 102,
            run_attempt: 1,
            name: 'CI (PR)',
            event: 'merge_group',
            conclusion: 'failure',
            head_branch: 'gh-readonly-queue/master/pr-42',
            head_sha: s.failedSha,
            head_repository: { id: 777 },
            pull_requests: [],
          },
        })
      ).statusCode,
    ).toBe(202);

    // Real CI (PR) pull_request failure MUST admit exactly one run
    const failRes = await s.sendGithubWebhook('deliv-ci-fail', {
      action: 'completed',
      repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
      workflow_run: {
        id: 200,
        run_attempt: 1,
        name: 'CI (PR)',
        event: 'pull_request',
        conclusion: 'failure',
        head_branch: s.branch,
        head_sha: s.failedSha,
        head_repository: { id: 777 },
        pull_requests: [{ number: 42 }],
      },
    });
    expect(failRes.statusCode).toBe(202);
    const failEvent = await s.eventInboxStore.getEvent(failRes.json<{ eventId: string }>().eventId);
    expect(failEvent?.event.correlationKey).toBe(s.failedSha);

    await s.dispatcher.tick();
    expect(s.admitted).toHaveLength(1);
    const inputs = s.admitted[0]!.inputs;
    expect(inputs).toMatchObject({
      owner: 'kb-labs-team',
      repo: 'kb-labs',
      branch: s.branch,
      failedSha: s.failedSha,
      workflowRunId: 200,
      runAttempt: 1,
      headRepoId: 777,
      baseRepoId: 777,
      prNumber: 42,
    });

    // Execute real diagnose -> patch -> verify -> push scripts
    const scriptEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'KB E2E',
      GIT_AUTHOR_EMAIL: 'e2e@kblabs.local',
      GIT_COMMITTER_NAME: 'KB E2E',
      GIT_COMMITTER_EMAIL: 'e2e@kblabs.local',
      OWNER: String(inputs.owner),
      REPO: String(inputs.repo),
      BRANCH: String(inputs.branch),
      FAILED_SHA: String(inputs.failedSha),
      PR_NUMBER: String(inputs.prNumber),
      WORKFLOW_RUN_ID: String(inputs.workflowRunId),
      RUN_ATTEMPT: String(inputs.runAttempt),
      HEAD_REPO_ID: String(inputs.headRepoId),
      BASE_REPO_ID: String(inputs.baseRepoId),
      CI_AUTO_FIX_GIT_REMOTE: s.remoteDir,
      CI_AUTO_FIX_CLONE_ROOT: s.cloneRoot,
      CI_AUTO_FIX_LEDGER_PATH: s.ledgerPath,
      CI_AUTO_FIX_SKIP_GH: 'true',
      CI_AUTO_FIX_SKIP_PR_COMMENT: 'true',
      CI_AUTO_FIX_LOGS_FILE: s.logsFile,
    };

    const runStep = (file: string, extraEnv: Record<string, string> = {}) => {
      const stdout = execFileSync(process.execPath, [resolve(REPO_ROOT, `.kb/workflows/scripts/${file}`)], {
        encoding: 'utf8',
        env: { ...scriptEnv, ...extraEnv },
      });
      const marker = stdout.split('\n').reverse().find((line) => line.startsWith('::kb-output::'));
      if (!marker) {
        throw new Error(`Missing ::kb-output:: from ${file}: ${stdout}`);
      }
      return JSON.parse(marker.slice('::kb-output::'.length)) as Record<string, unknown>;
    };

    const diag = runStep('ci-auto-fix-diagnose.mjs');
    expect(diag.status).toBe('diagnose_ok');
    const patch = runStep('ci-auto-fix-patch.mjs', {
      LOGS_FILE: String(diag.logsFile),
      CI_AUTO_FIX_AGENT_CMD: JSON.stringify([
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync("math.mjs", "export const add = (a, b) => a + b;\\n");',
      ]),
    });
    expect(patch.hasChanges).toBe('true');
    const verify = runStep('ci-auto-fix-verify.mjs', {
      PATCH_FILE: String(patch.patchFile),
      CI_AUTO_FIX_VERIFY_CMD: JSON.stringify([process.execPath, 'math.test.mjs']),
    });
    expect(verify.verified).toBe(true);
    const push = runStep('ci-auto-fix-push.mjs', {
      PATCH_FILE: String(patch.patchFile),
      LOGS_FILE: String(diag.logsFile),
    });
    expect(push.publishMode).toBe('pr');
    const publishBranch = String(push.publishBranch);
    expect(publishBranch).toMatch(/^kb\/ci-fix-pr-42-/);
    const newHeadSha = String(push.headSha);
    expect(newHeadSha).toMatch(/^[0-9a-f]{40}$/);
    expect(newHeadSha).not.toBe(s.failedSha);
    // Target PR branch remains untouched at failedSha; stacked repair commit is authored by kb-labs-agent[bot].
    expect(runGit(s.remoteDir, ['rev-parse', `refs/heads/${s.branch}`])).toBe(s.failedSha);
    expect(runGit(s.remoteDir, ['rev-parse', `refs/heads/${publishBranch}`])).toBe(newHeadSha);
    expect(runGit(s.remoteDir, ['rev-parse', `refs/heads/${publishBranch}^`])).toBe(s.failedSha);
    expect(runGit(s.remoteDir, ['log', '-1', '--format=%an', `refs/heads/${publishBranch}`])).toBe('kb-labs-agent[bot]');

    // Clear obligations captured during the initial failing webhooks
    s.forwardedObligations.length = 0;

    // Docs Bot success and CI (PR) success on the stacked publishBranch + repaired SHA both forward with semantic correlationKey = newHeadSha
    await s.sendGithubWebhook('deliv-docs-green', {
      action: 'completed',
      repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
      workflow_run: {
        id: 201,
        run_attempt: 1,
        name: 'Docs Bot',
        event: 'pull_request',
        conclusion: 'success',
        head_branch: publishBranch,
        head_sha: newHeadSha,
        head_repository: { id: 777 },
      },
    });
    await s.sendGithubWebhook('deliv-ci-green', {
      action: 'completed',
      repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
      workflow_run: {
        id: 202,
        run_attempt: 1,
        name: 'CI (PR)',
        event: 'pull_request',
        conclusion: 'success',
        head_branch: publishBranch,
        head_sha: newHeadSha,
        head_repository: { id: 777 },
      },
    });
    await s.dispatcher.tick();
    expect(s.forwardedObligations).toHaveLength(2);
    expect(s.forwardedObligations.every((o) => o.correlationKey === newHeadSha && o.eventType === 'workflow_run.completed')).toBe(true);
    expect(s.forwardedObligations.map((o) => (o.payload?.workflow_run as Record<string, unknown>).name)).toEqual([
      'Docs Bot',
      'CI (PR)',
    ]);
    // Repair-green webhooks MUST NOT admit another repair run
    expect(s.admitted).toHaveLength(1);
  });

  // case: S-440.9
  it('forwards CI (PR) failure conclusion with normalized commit-SHA correlationKey', async () => {
    const s = await setupStack();
    const repairSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    await s.sendGithubWebhook('deliv-repair-failed', {
      action: 'completed',
      repository: { id: 777, name: 'kb-labs', owner: { login: 'kb-labs-team' } },
      workflow_run: {
        id: 300,
        run_attempt: 1,
        name: 'CI (PR)',
        event: 'pull_request',
        conclusion: 'failure',
        head_branch: s.branch,
        head_sha: repairSha,
        head_repository: { id: 777 },
      },
    });
    await s.dispatcher.tick();
    const matching = s.forwardedObligations.filter((o) => o.correlationKey === repairSha);
    expect(matching).toHaveLength(1);
    expect(matching[0]?.eventType).toBe('workflow_run.completed');
    expect((matching[0]?.payload?.workflow_run as Record<string, unknown>).conclusion).toBe('failure');
  });
});
