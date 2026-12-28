import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { withInboxEnv } from './test-utils.js';
import accountsCommand from '../../src/commands/mail-accounts.js';

it('returns empty list when no accounts are configured', async () => {
  type Input = Parameters<typeof accountsCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } });
  await withInboxEnv({}, async () => {
    await expect(accountsCommand.execute(createMockContext(), input)).resolves.toEqual([]);
  });
});

it('returns configured accounts as JSON without leaking passwords', async () => {
  type Input = Parameters<typeof accountsCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true } });
  await withInboxEnv(
    {
      INBOX_ACCOUNTS: 'work,personal',
      INBOX_ACCOUNT_WORK_USER: 'work@example.com',
      INBOX_ACCOUNT_WORK_PASS: 'fixture-pass-work',
      INBOX_ACCOUNT_WORK_IMAP_HOST: 'imap.work.example',
      INBOX_ACCOUNT_WORK_IMAP_PORT: '993',
      INBOX_ACCOUNT_PERSONAL_USER: 'me@example.com',
      INBOX_ACCOUNT_PERSONAL_IMAP_HOST: 'imap.personal.example',
    },
    async () => {
      const result = await accountsCommand.execute(createMockContext(), input);
      expect(result).toEqual([
        { name: 'work', user: 'work@example.com', imapHost: 'imap.work.example', imapPort: 993, _index: 0 },
        { name: 'personal', user: 'me@example.com', imapHost: 'imap.personal.example', imapPort: 993, _index: 1 },
      ]);
      expect(JSON.stringify(result)).not.toContain('fixture-pass-work');
    },
  );
});
