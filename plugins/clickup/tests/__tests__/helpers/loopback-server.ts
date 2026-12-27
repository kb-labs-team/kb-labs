import http from 'node:http';
import {
  mockComment,
  mockCommentCreateResult,
  mockFolder,
  mockList,
  mockSpaceDetail,
  mockStatuses,
  mockTask,
} from './fixtures.js';

export interface RecordedClickUpRequest {
  method: string;
  pathname: string;
  search: string;
  query: URLSearchParams;
  authorization: string | undefined;
  body: unknown;
}

export interface LoopbackClickUpResponse {
  status?: number;
  body?: unknown;
}

export type ClickUpRouteResponder = (
  req: RecordedClickUpRequest,
) => LoopbackClickUpResponse | undefined;

export interface LoopbackClickUpServer {
  requests: RecordedClickUpRequest[];
  reset: () => void;
  respondWith: (responder: ClickUpRouteResponder) => void;
  failNext: (status: number, err?: string, code?: string) => void;
  stop: () => Promise<void>;
}

const CLICKUP_ORIGIN = 'https://api.clickup.com';

function defaultRespond(req: RecordedClickUpRequest): LoopbackClickUpResponse {
  const { method, pathname } = req;

  if (method === 'GET' && pathname === '/api/v2/team') {
    return { body: { teams: [{ id: 'team-123', name: 'My Workspace' }] } };
  }
  if (method === 'GET' && /^\/api\/v2\/team\/[^/]+\/space$/.test(pathname)) {
    return { body: { spaces: [{ id: 'space-1', name: 'My Space', folders: [], lists: [] }] } };
  }
  if (method === 'POST' && /^\/api\/v2\/team\/[^/]+\/space$/.test(pathname)) {
    return { body: mockSpaceDetail };
  }
  if (method === 'PUT' && /^\/api\/v2\/space\/[^/]+$/.test(pathname)) {
    return { body: { ...mockSpaceDetail, name: 'Updated Space' } };
  }
  if (method === 'DELETE' && /^\/api\/v2\/space\/[^/]+$/.test(pathname)) {
    return { body: {} };
  }
  if (method === 'GET' && /^\/api\/v2\/space\/[^/]+\/folder$/.test(pathname)) {
    return { body: { folders: [{ ...mockFolder, lists: [] }] } };
  }
  if (method === 'POST' && /^\/api\/v2\/space\/[^/]+\/folder$/.test(pathname)) {
    return { body: mockFolder };
  }
  if (method === 'PUT' && /^\/api\/v2\/folder\/[^/]+$/.test(pathname)) {
    return { body: { ...mockFolder, name: 'Updated Folder' } };
  }
  if (method === 'DELETE' && /^\/api\/v2\/folder\/[^/]+$/.test(pathname)) {
    return { body: {} };
  }
  if (method === 'GET' && /^\/api\/v2\/folder\/[^/]+\/list$/.test(pathname)) {
    return { body: { lists: [mockList] } };
  }
  if (method === 'POST' && /^\/api\/v2\/folder\/[^/]+\/list$/.test(pathname)) {
    return { body: mockList };
  }
  if (method === 'GET' && /^\/api\/v2\/space\/[^/]+\/list$/.test(pathname)) {
    return { body: { lists: [] } };
  }
  if (method === 'POST' && /^\/api\/v2\/space\/[^/]+\/list$/.test(pathname)) {
    return { body: mockList };
  }
  if (method === 'GET' && /^\/api\/v2\/list\/[^/]+$/.test(pathname)) {
    return { body: { ...mockList, statuses: mockStatuses } };
  }
  if (method === 'PUT' && /^\/api\/v2\/list\/[^/]+$/.test(pathname)) {
    return { body: { ...mockList, name: 'Updated List' } };
  }
  if (method === 'DELETE' && /^\/api\/v2\/list\/[^/]+$/.test(pathname)) {
    return { body: {} };
  }
  if (method === 'GET' && /^\/api\/v2\/list\/[^/]+\/task$/.test(pathname)) {
    return { body: { tasks: [{ ...mockTask, id: 'task-1', name: 'Task One' }] } };
  }
  if (method === 'POST' && /^\/api\/v2\/list\/[^/]+\/task$/.test(pathname)) {
    return { body: mockTask };
  }
  if (method === 'GET' && /^\/api\/v2\/team\/[^/]+\/task$/.test(pathname)) {
    return { body: { tasks: [{ ...mockTask, id: 'task-001', name: 'Fix bug' }] } };
  }
  if (method === 'GET' && /^\/api\/v2\/task\/[^/]+\/comment$/.test(pathname)) {
    return {
      body: {
        comments: [
          { ...mockComment, id: 'comment-1', comment_text: 'First comment' },
          { ...mockComment, id: 'comment-2', comment_text: 'Second comment', date: '1700001000000' },
        ],
      },
    };
  }
  if (method === 'POST' && /^\/api\/v2\/task\/[^/]+\/comment$/.test(pathname)) {
    return { body: mockCommentCreateResult };
  }
  if (method === 'GET' && /^\/api\/v2\/task\/[^/]+$/.test(pathname)) {
    return { body: mockTask };
  }
  if (method === 'PUT' && /^\/api\/v2\/task\/[^/]+$/.test(pathname)) {
    return { body: { ...mockTask, name: 'Updated Task' } };
  }
  if (method === 'DELETE' && /^\/api\/v2\/task\/[^/]+$/.test(pathname)) {
    return { body: {} };
  }

  return { status: 404, body: { err: `Unhandled route: ${method} ${pathname}`, ECODE: 'NOT_FOUND' } };
}

export async function startClickUpLoopbackServer(
  env: { apiKey?: string; teamId?: string } = {},
): Promise<LoopbackClickUpServer> {
  const apiKey = env.apiKey ?? 'test-api-key';
  const teamId = env.teamId ?? 'team-123';
  const requests: RecordedClickUpRequest[] = [];
  let customResponder: ClickUpRouteResponder | null = null;
  let queuedFailure: LoopbackClickUpResponse | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = undefined;
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const recorded: RecordedClickUpRequest = {
        method: req.method ?? 'GET',
        pathname: url.pathname,
        search: url.search,
        query: url.searchParams,
        authorization: req.headers.authorization,
        body: parsedBody,
      };
      requests.push(recorded);

      let response: LoopbackClickUpResponse;
      if (queuedFailure) {
        response = queuedFailure;
        queuedFailure = null;
      } else {
        response = customResponder?.(recorded) ?? defaultRespond(recorded);
      }

      const status = response.status ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(response.body === undefined ? '' : JSON.stringify(response.body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ClickUp loopback HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const prevApiKey = process.env.CLICKUP_API_KEY;
  const prevTeamId = process.env.CLICKUP_TEAM_ID;
  const originalFetch = globalThis.fetch;

  process.env.CLICKUP_API_KEY = apiKey;
  process.env.CLICKUP_TEAM_ID = teamId;

  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof input === 'string' && input.startsWith(CLICKUP_ORIGIN)) {
      return originalFetch(baseUrl + input.slice(CLICKUP_ORIGIN.length), init);
    }
    if (input instanceof URL && input.origin === CLICKUP_ORIGIN) {
      return originalFetch(new URL(input.pathname + input.search, baseUrl), init);
    }
    if (input instanceof Request && input.url.startsWith(CLICKUP_ORIGIN)) {
      const redirected = new Request(baseUrl + input.url.slice(CLICKUP_ORIGIN.length), input);
      return originalFetch(redirected, init);
    }
    return originalFetch(input, init);
  };

  return {
    requests,
    reset: () => {
      requests.length = 0;
      customResponder = null;
      queuedFailure = null;
    },
    respondWith: (responder) => {
      customResponder = responder;
    },
    failNext: (status, err = 'API error', code = 'API_ERROR') => {
      queuedFailure = { status, body: { err, ECODE: code } };
    },
    stop: async () => {
      globalThis.fetch = originalFetch;
      if (prevApiKey === undefined) delete process.env.CLICKUP_API_KEY;
      else process.env.CLICKUP_API_KEY = prevApiKey;
      if (prevTeamId === undefined) delete process.env.CLICKUP_TEAM_ID;
      else process.env.CLICKUP_TEAM_ID = prevTeamId;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
