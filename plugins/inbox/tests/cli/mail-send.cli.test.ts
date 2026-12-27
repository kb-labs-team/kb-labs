import { expect, it } from 'vitest';
import { createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { getClosedLoopbackPort, startLoopbackSmtpServer, withInboxEnv } from './test-utils.js';
import sendCommand from '../../src/commands/mail-send.js';

it('returns validation error when required send flags are missing', async () => {
  type Input = Parameters<typeof sendCommand.execute>[1];
  const input = mockCLIInput<Input['flags']>({ argv: [], flags: { json: true, subject: 'Hello', body: 'Message' } });
  const result = await sendCommand.execute(createMockContext(), input);
  expect(result).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: expect.stringContaining('--to') } });
});

it('sends a real SMTP message to a loopback server and returns its message id', async () => {
  const smtp = await startLoopbackSmtpServer();
  const imapPort = await getClosedLoopbackPort();
  try {
    type Input = Parameters<typeof sendCommand.execute>[1];
    const input = mockCLIInput<Input['flags']>({
      argv: [],
      flags: { json: true, to: 'user@example.com', cc: 'cc@example.com', subject: 'Hello Loopback', body: 'Message body' },
    });
    const result = await withInboxEnv(
      {
        INBOX_ACCOUNTS: 'work',
        INBOX_ACCOUNT_WORK_USER: 'sender@example.com',
        INBOX_ACCOUNT_WORK_PASS: 'fixture-smtp-pass',
        INBOX_ACCOUNT_WORK_IMAP_HOST: '127.0.0.1',
        INBOX_ACCOUNT_WORK_IMAP_PORT: String(imapPort),
        INBOX_ACCOUNT_WORK_SMTP_HOST: smtp.host,
        INBOX_ACCOUNT_WORK_SMTP_PORT: String(smtp.port),
      },
      () => sendCommand.execute(createMockContext(), input),
    );

    expect(result).toMatchObject({ messageId: expect.stringContaining('@') });
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]?.authenticated).toBe(true);
    expect(smtp.messages[0]?.mailFrom).toContain('sender@example.com');
    expect(smtp.messages[0]?.rcptTo).toEqual(
      expect.arrayContaining([expect.stringContaining('user@example.com'), expect.stringContaining('cc@example.com')]),
    );
    expect(smtp.messages[0]?.data).toContain('Subject: Hello Loopback');
    expect(smtp.messages[0]?.data).toContain('Message body');
  } finally {
    await smtp.close();
  }
});
