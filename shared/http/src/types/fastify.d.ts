import 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    ux?: 'raw';
    uxFixture?: { validResult: 'error-envelope' };
  }
}
