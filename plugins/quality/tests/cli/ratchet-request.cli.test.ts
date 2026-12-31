import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { ActivityService, mockCLIInput, type ActivityContext } from '@kb-labs/sdk/testing';
import ratchetRequestCommand from '../../src/cli/commands/ratchet-request.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ACTIVITY_CHOICES,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_ERROR_CODES,
  type CreateRatchetExceptionResponse,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.6 — CLI `kb quality ratchet request`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.6
  it('allows `developer` to open an `operatorOnly` Activity Inbox exception request while leaving project debt ceilings untouched', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/legacy-parser.ts', makeTsCodeLines(52, 'export const p_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed breached prod standard']);

    const reqRes = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'Parser split blocked on AST contract freeze' } }),
    )) as CreateRatchetExceptionResponse;

    expect(reqRes).toMatchObject({
      ok: true,
      standardId: 'budgets:prod-file-error',
      standardRefId: 'budgets--prod-file-error',
      proposedCeiling: 1,
      status: 'pending',
    });
    expect(ws.cliCtx.ui.success).toHaveBeenCalledTimes(1);
    expect((await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy.ratchets).toEqual({});
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const inbox = await ws.ctx.platform.activity!.snapshot({ view: 'inbox' });
    const interaction = inbox.records.find((r) => r.recordType === 'interaction' && r.id === reqRes.interactionId);
    expect(interaction).toMatchObject({
      recordType: 'interaction',
      activityId: reqRes.activityId,
      kind: 'choice',
      operatorOnly: true,
      status: 'open',
      choices: [...QUALITY_ACTIVITY_CHOICES],
    });

    const live = await ws.ctx.platform.activity!.snapshot({ view: 'live' });
    const activity = live.records.find((r) => r.recordType === 'activity' && r.id === reqRes.activityId);
    expect(activity).toMatchObject({
      recordType: 'activity',
      status: 'waiting',
      references: [expect.objectContaining({ entityRef: { kind: QUALITY_ACTIVITY_REF_KIND, id: 'budgets--prod-file-error' } })],
    });

    const machineCtx: ActivityContext = {
      tenantId: 'local',
      projectId: 'proj-quality-test',
      actorId: 'autonomous-machine-agent',
      actorType: 'machine',
      localOperator: false,
      permissions: ['activity.read', 'activity.answer'],
    };
    await expect(
      new ActivityService(ws.activityDocs).execute(machineCtx, 'activity.interaction.answer', {
        id: reqRes.interactionId,
        expectedVersion: 1,
        answer: 'approve-freeze',
        requestKey: 'machine-self-approve',
      }),
    ).rejects.toThrow();
  });

  // case: S-475.6
  it('rejects `viewer` with `KB_AUTH_FORBIDDEN` and rejects clean standards or short reasons with `KB_RUNTIME_INPUT_INVALID`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(48));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed repo']);

    const viewer = ws.withRole('viewer');
    const viewerFail = (await ratchetRequestCommand.execute(
      viewer.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'Viewer attempt', json: true } }),
    )) as CommandFailure;
    expect(viewerFail.ok).toBe(false);
    expect(viewerFail.error.code).toBe('KB_AUTH_FORBIDDEN');

    const cleanFail = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:test-file-error', reason: 'No test breaches exist', json: true } }),
    )) as CommandFailure;
    expect(cleanFail.ok).toBe(false);
    expect(cleanFail.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);

    const shortReasonFail = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'no', json: true } }),
    )) as CommandFailure;
    expect(shortReasonFail.ok).toBe(false);
    expect(shortReasonFail.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'inbox' })).records).toHaveLength(0);
  });
});
