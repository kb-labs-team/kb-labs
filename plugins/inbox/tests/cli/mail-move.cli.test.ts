import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import moveCommand from '../../src/commands/mail-move.js';

it('rejects missing uid, invalid uid, or missing --folder', async () => {
  type Input = Parameters<typeof moveCommand.execute>[1];
  const missingUid = await moveCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, folder: 'Archive' } }));
  expect(missingUid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const missingFolder = await moveCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true } }));
  expect(missingFolder).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const invalidUid = await moveCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['bad'], flags: { json: true, folder: 'Archive' } }));
  expect(invalidUid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
});

it('returns IMAP_CONNECT_FAILED via real core when loopback IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof moveCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true, folder: 'Archive' } });
  const result = await withInboxEnv(
    {
      INBOX_ACCOUNTS: 'work',
      INBOX_ACCOUNT_WORK_USER: 'user@example.com',
      INBOX_ACCOUNT_WORK_PASS: 'fixture-pass',
      INBOX_ACCOUNT_WORK_IMAP_HOST: '127.0.0.1',
      INBOX_ACCOUNT_WORK_IMAP_PORT: String(closedPort),
      INBOX_ACCOUNT_WORK_SMTP_HOST: '127.0.0.1',
      INBOX_ACCOUNT_WORK_SMTP_PORT: String(closedPort),
    },
    () => moveCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
