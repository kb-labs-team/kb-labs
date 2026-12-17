import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerOpenAPI } from '../register-openapi.js';

describe('OpenAPI route transformation', () => {
  // case: S-362.5
  it('omits schema-less and untagged routes while retaining documented routes', async () => {
    const app = Fastify();
    await registerOpenAPI(app, { title: 'Test', version: '1', ui: false });
    app.get('/internal', async () => ({ ok: true }));
    app.get('/untagged', { schema: { summary: 'Internal' } }, async () => ({ ok: true }));
    app.get('/documented', { schema: { tags: ['Test'], summary: 'Documented' } }, async () => ({ ok: true }));

    const response = await app.inject('/openapi.json');
    expect(response.statusCode).toBe(200);
    const paths = response.json().paths;
    expect(paths).toHaveProperty('/documented');
    expect(paths).not.toHaveProperty('/internal');
    expect(paths).not.toHaveProperty('/untagged');
    await app.close();
  });
});
