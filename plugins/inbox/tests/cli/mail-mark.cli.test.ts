import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import markCommand from '../../src/commands/mail-mark.js';

it('rejects missing uid or missing action flag', async () => {
  type Input = Parameters<typeof markCommand.execute>[1];
  const missingUid = await markCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, read: true } }));
  expect(missingUid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const missingAction = await markCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true } }));
  expect(missingAction).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
});

it('returns IMAP_CONNECT_FAILED via real core when loopback IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof markCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true, read: true } });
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
    () => markCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
