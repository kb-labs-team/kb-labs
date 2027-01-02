import 'fastify';
import type { AuthorizationScope } from '@kb-labs/core-contracts';

declare module 'fastify' {
  interface FastifyContextConfig {
    authScope?: AuthorizationScope;
  }
}
