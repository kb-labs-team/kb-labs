import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  entry: {
    index: 'src/index.ts',
    'service-transport': 'src/service-transport.ts',
  },
  tsconfig: 'tsconfig.build.json',
  dts: {
    resolve: true,
    entry: {
      index: 'src/index.ts',
      'service-transport': 'src/service-transport.ts',
    },
  },
  external: [
    /^@kb-labs\/.*/,
    'fastify',
    '@fastify/swagger',
    '@fastify/swagger-ui',
    'fastify-type-provider-zod',
  ],
});
