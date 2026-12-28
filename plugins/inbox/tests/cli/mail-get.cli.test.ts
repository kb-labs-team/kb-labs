import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import getCommand from '../../src/commands/mail-get.js';

it('rejects missing or non-numeric uid before touching IMAP', async () => {
  type Input = Parameters<typeof getCommand.execute>[1];
  const missing = await getCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } }));
  expect(missing).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

  const invalid = await getCommand.execute(createMockContext(), mockCLIInput<Input['flags']>({ argv: ['abc'], flags: { json: true } }));
  expect(invalid).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
});

it('returns IMAP_CONNECT_FAILED via real core when IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof getCommand.execute>[1];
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
    () => getCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
