import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import listCommand from '../../src/commands/mail-list.js';

it('returns ENV_MISSING failure via real core env resolution when no accounts exist', async () => {
  type Input = Parameters<typeof listCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } });
  const result = await withInboxEnv({}, () => listCommand.execute(createMockContext(), input));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { inboxCode: 'ENV_MISSING' } },
  });
});

it('returns IMAP_CONNECT_FAILED when connecting to an unreachable loopback IMAP port', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof listCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, folder: 'INBOX', since: '24h' } });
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
    () => listCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
