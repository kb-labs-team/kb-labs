import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import replyCommand from '../../src/commands/mail-reply.js';

it('rejects missing uid, missing --body, or non-numeric uid', async () => {
  type Input = Parameters<typeof replyCommand.execute>[1];
  const missingUid = await replyCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, body: 'Reply' } }));
  expect(missingUid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const missingBody = await replyCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true } }));
  expect(missingBody).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const invalidUid = await replyCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['xyz'], flags: { json: true, body: 'Reply' } }));
  expect(invalidUid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
});

it('returns IMAP_CONNECT_FAILED via real core when loopback IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof replyCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true, body: 'Reply' } });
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
    () => replyCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
