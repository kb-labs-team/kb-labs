import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, withInboxEnv } from './test-utils.js';
import foldersCommand from '../../src/commands/mail-folders.js';

it('returns ACCOUNT_NOT_FOUND when requested account is unknown', async () => {
  type Input = Parameters<typeof foldersCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, account: 'missing' } });
  const result = await withInboxEnv(
    { INBOX_ACCOUNTS: 'work' },
    () => foldersCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID', details: { inboxCode: 'ACCOUNT_NOT_FOUND' } },
  });
});

it('returns IMAP_CONNECT_FAILED when loopback IMAP port refuses connection', async () => {
  const closedPort = await getClosedLoopbackPort();
  type Input = Parameters<typeof foldersCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } });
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
    () => foldersCommand.execute(createMockContext(), input),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_COMMAND_FAILED', details: { inboxCode: 'IMAP_CONNECT_FAILED' } },
  });
});
