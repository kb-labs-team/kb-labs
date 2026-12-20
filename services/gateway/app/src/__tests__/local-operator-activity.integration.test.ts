import { request as httpRequest, type IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ActivityService, type ActivityContext } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { activityIdentity, readForwardedIdentity } from '@kb-labs/gateway-contracts';
import { createAuthMiddleware } from '../auth/middleware.js';

const SECRET = 'local-operator-integration-secret';

function sendRaw(
  port: number,
  path: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(raw)),
        ...headers,
      },
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      }));
    });
    outgoing.on('error', reject);
    outgoing.write(raw);
    outgoing.end();
  });
}

describe('local operator Activity boundary', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // case: S-369.11
  it('accepts same-origin local Studio for operator-only requests while rejecting cross-origin, machine, and human-only calls', async () => {
    const docs = new InMemoryDocumentDatabase();
    const activity = new ActivityService(docs);
    const publisher: ActivityContext = {
      tenantId: 'local',
      projectId: 'project-a',
      actorId: 'agents',
      actorType: 'machine',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    };
    const root = await activity.execute(publisher, 'activity.create', {
      source: 'agents',
      title: 'Agent turn',
      requestKey: 'root-local-op',
    });
    const operatorReq = await activity.execute(publisher, 'activity.interaction.open', {
      activityId: root.id,
      kind: 'choice',
      prompt: 'Allow command?',
      choices: ['approve', 'decline'],
      inputSchema: { type: 'string', enum: ['approve', 'decline'] },
      operatorOnly: true,
      requestKey: 'open-operator-only',
    });
    const humanReq = await activity.execute(publisher, 'activity.interaction.open', {
      activityId: root.id,
      kind: 'acknowledgement',
      prompt: 'Human-only approval',
      inputSchema: { type: 'boolean' },
      humanOnly: true,
      operatorOnly: true,
      requestKey: 'open-human-only',
    });

    app = Fastify();
    app.addHook('preHandler', createAuthMiddleware(new InMemoryCache(), {
      secret: 'test-jwt-secret-0123456789abcdef',
      accessTtl: '1h',
      refreshTtl: '1d',
      issuer: 'kb-test',
    }, { authEnabled: false, internalSecret: SECRET }));

    let seq = 0;
    app.post<{ Params: { id: string } }>('/api/v1/test/answer/:id', async (request, reply) => {
      const forwarded = readForwardedIdentity(request.headers, SECRET);
      if (forwarded.kind !== 'identity') {
        return reply.code(401).send({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
      }
      const identity = activityIdentity(forwarded.auth, 'project-a');
      seq += 1;
      try {
        const receipt = await activity.execute(identity, 'activity.interaction.answer', {
          id: request.params.id,
          expectedVersion: 1,
          answer: (request.body as { answer: unknown }).answer,
          requestKey: `answer-${request.params.id}-${seq}`,
        });
        return reply.send({ ok: true, localOperator: Boolean(identity.localOperator), actorType: identity.actorType, receipt });
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
        return reply.code(403).send({ ok: false, code, localOperator: Boolean(identity.localOperator), actorType: identity.actorType });
      }
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') { throw new Error('Expected TCP listener'); }
    const origin = `http://127.0.0.1:${address.port}`;

    // Cross-origin request in local mode must NOT receive localOperator authority.
    const crossOrigin = await sendRaw(address.port, `/api/v1/test/answer/${operatorReq.id}`, {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    }, { answer: 'approve' });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body).toMatchObject({ ok: false, code: 'FORBIDDEN', localOperator: false, actorType: 'machine' });

    // Ordinary machine request carrying an Authorization header must NOT receive localOperator authority.
    const machine = await sendRaw(address.port, `/api/v1/test/answer/${operatorReq.id}`, {
      origin,
      'sec-fetch-site': 'same-origin',
      authorization: 'Bearer ordinary-machine-token',
    }, { answer: 'approve' });
    expect(machine.status).toBe(403);
    expect(machine.body).toMatchObject({ ok: false, code: 'FORBIDDEN', localOperator: false, actorType: 'machine' });

    // Cross-origin request spoofing sec-fetch-site: same-origin must still be rejected.
    const forgedOrigin = await sendRaw(address.port, `/api/v1/test/answer/${operatorReq.id}`, {
      origin: 'https://evil.example',
      'sec-fetch-site': 'same-origin',
    }, { answer: 'approve' });
    expect(forgedOrigin.status).toBe(403);
    expect(forgedOrigin.body).toMatchObject({ ok: false, code: 'FORBIDDEN', localOperator: false, actorType: 'machine' });

    // Same-origin local Studio receives localOperator without claiming human identity and succeeds for operatorOnly.
    const sameOrigin = await sendRaw(address.port, `/api/v1/test/answer/${operatorReq.id}`, {
      origin,
      'sec-fetch-site': 'same-origin',
    }, { answer: 'approve' });
    expect(sameOrigin.status).toBe(200);
    expect(sameOrigin.body).toMatchObject({ ok: true, localOperator: true, actorType: 'machine' });

    // Even same-origin local Studio CANNOT satisfy a humanOnly Activity request.
    const humanOnlyAttempt = await sendRaw(address.port, `/api/v1/test/answer/${humanReq.id}`, {
      origin,
      'sec-fetch-site': 'same-origin',
    }, { answer: true });
    expect(humanOnlyAttempt.status).toBe(403);
    expect(humanOnlyAttempt.body).toMatchObject({ ok: false, code: 'FORBIDDEN', localOperator: true, actorType: 'machine' });
  });
});
