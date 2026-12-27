import net from 'node:net';

export interface CapturedSmtpMessage {
  mailFrom: string;
  rcptTo: string[];
  data: string;
  authenticated: boolean;
}

export interface LoopbackSmtpServer {
  host: string;
  port: number;
  messages: CapturedSmtpMessage[];
  close: () => Promise<void>;
}

const INBOX_ENV_KEYS = [
  'INBOX_ACCOUNTS',
  'INBOX_ACCOUNT_WORK_USER',
  'INBOX_ACCOUNT_WORK_PASS',
  'INBOX_ACCOUNT_WORK_IMAP_HOST',
  'INBOX_ACCOUNT_WORK_IMAP_PORT',
  'INBOX_ACCOUNT_WORK_SMTP_HOST',
  'INBOX_ACCOUNT_WORK_SMTP_PORT',
  'INBOX_ACCOUNT_PERSONAL_USER',
  'INBOX_ACCOUNT_PERSONAL_PASS',
  'INBOX_ACCOUNT_PERSONAL_IMAP_HOST',
  'INBOX_ACCOUNT_PERSONAL_IMAP_PORT',
  'INBOX_ACCOUNT_PERSONAL_SMTP_HOST',
  'INBOX_ACCOUNT_PERSONAL_SMTP_PORT',
] as const;

export async function withInboxEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const keys = new Set<string>([...INBOX_ENV_KEYS, ...Object.keys(overrides)]);
  const previous = new Map<string, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export async function getClosedLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to obtain ephemeral TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function startLoopbackSmtpServer(): Promise<LoopbackSmtpServer> {
  const messages: CapturedSmtpMessage[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let buffer = '';
    let inData = false;
    let authStage: 'none' | 'plain' | 'login-user' | 'login-pass' = 'none';
    let current: CapturedSmtpMessage = {
      mailFrom: '',
      rcptTo: [],
      data: '',
      authenticated: false,
    };

    socket.write('220 127.0.0.1 ESMTP loopback ready\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');

      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) {
            return;
          }
          current.data = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          messages.push(current);
          current = { mailFrom: '', rcptTo: [], data: '', authenticated: current.authenticated };
          socket.write('250 2.0.0 Ok: queued as loopback-msg\r\n');
          continue;
        }

        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd === -1) {
          return;
        }
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);

        if (authStage === 'plain') {
          authStage = 'none';
          current.authenticated = true;
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }
        if (authStage === 'login-user') {
          authStage = 'login-pass';
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authStage === 'login-pass') {
          authStage = 'none';
          current.authenticated = true;
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-127.0.0.1\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          current.authenticated = true;
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper === 'AUTH PLAIN') {
          authStage = 'plain';
          socket.write('334 \r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          authStage = 'login-user';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.mailFrom = line.slice('MAIL FROM:'.length).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.rcptTo.push(line.slice('RCPT TO:'.length).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'RSET') {
          current = { mailFrom: '', rcptTo: [], data: '', authenticated: current.authenticated };
          socket.write('250 2.0.0 OK\r\n');
        } else if (upper === 'NOOP') {
          socket.write('250 2.0.0 OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind loopback SMTP server');
  }

  return {
    host: '127.0.0.1',
    port: address.port,
    messages,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
