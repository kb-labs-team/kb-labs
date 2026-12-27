import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import deleteCommand from '../../src/commands/mail-delete.js';

it('rejects missing or invalid uid', async () => {
  type Input = Parameters<typeof deleteCommand.execute>[1];
  const missing = await deleteCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } }));
  expect(missing).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const invalid = await deleteCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['NaN'], flags: { json: true } }));
  expect(invalid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
});

it('returns IMAP_CONNECT_FAILED via real core when loopback IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof deleteCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: ['1'], flags: { json: true } });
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
    () => deleteCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
