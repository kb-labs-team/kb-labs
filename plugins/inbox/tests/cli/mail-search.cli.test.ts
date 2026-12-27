import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import searchCommand from '../../src/commands/mail-search.js';

it('returns ENV_MISSING failure via real core env resolution when unconfigured', async () => {
  type Input = Parameters<typeof searchCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, text: 'invoice' } });
  const result = await withInboxEnv({}, () => searchCommand.execute(createMockContext(), input));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { inboxCode: 'ENV_MISSING' } },
  });
});

it('returns IMAP_CONNECT_FAILED via real core when loopback IMAP port is closed', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof searchCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, text: 'invoice', since: '7d' } });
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
    () => searchCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
