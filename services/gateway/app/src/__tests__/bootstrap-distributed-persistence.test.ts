import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryCache, createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { ServiceContext } from '@kb-labs/shared-daemon';

const originalEnv = { ...process.env };

vi.mock('../config.js', () => ({
  loadGatewayConfig: vi.fn().mockResolvedValue({
    port: 0,
    host: '127.0.0.1',
    upstreams: {},
    staticTokens: {},
  }),
}));

vi.mock('../server.js', () => ({
  createServer: vi.fn().mockResolvedValue({
    listen: vi.fn().mockResolvedValue('http://127.0.0.1:0'),
    close: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('../hosts/registry.js', () => ({
  HostRegistry: class {
    restore = vi.fn().mockResolvedValue(0);
  },
}));

vi.mock('@kb-labs/gateway-core', () => ({
  HostStore: vi.fn(),
  ExecutionLeaseQueue: vi.fn(),
  ExecutionMeteringJournal: vi.fn(),
}));

vi.mock('@kb-labs/core-platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/core-platform')>()),
  readInstalledPlatformIdentity: vi.fn().mockResolvedValue(undefined),
  logDiagnosticEvent: vi.fn(),
}));

function makeServiceContext(docsAdapter?: IDocumentDatabase): ServiceContext {
  const logger = new NoOpLogger() as unknown as ServiceContext['logger'];
  logger.forComponent = () => logger;
  logger.forOperation = () => logger;

  const serviceTransport = mockServiceTransport({
    call: async () => ({ ok: true, statusCode: 200, payload: null }),
  });

  return {
    platform: {
      logger,
      cache: new InMemoryCache(),
      eventBus: { publish: vi.fn(), subscribe: vi.fn() },
      getAdapter: (name: string) => {
        if (name === 'serviceTransport') {
          return serviceTransport;
        }
        if (name === 'documentDatabase') {
          return docsAdapter;
        }
        return undefined;
      },
      hasResourceBroker: false,
    } as unknown as ServiceContext['platform'],
    projectRoot: '/tmp/kb-project',
    platformRoot: '/tmp/kb-platform',
    port: 0,
    host: '127.0.0.1',
    logger,
    activeWork: { count: 0, track: (fn: unknown) => fn } as unknown as ServiceContext['activeWork'],
    publishListenAddress: async () => {},
    runtime: {
      effectiveConfig: { platform: { deployment: { topology: 'local' } } },
      catalog: {
        snapshot: () => ({ manifests: [] }),
      },
    } as unknown as ServiceContext['runtime'],
    netOffset: 0,
  };
}

describe('startGateway — distributed execution persistence provenance (P2-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.KB_DISTRIBUTED_EXECUTION = 'true';
    delete process.env.KB_ALLOW_EPHEMERAL_DISTRIBUTED_QUEUE;
    process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // case: S-422.2
  it('refuses KB_DISTRIBUTED_EXECUTION=true when injected documentDatabase is InMemoryDocumentDatabase', async () => {
    const { startGateway } = await import('../bootstrap.js');
    const inMem = createInMemoryDocumentDatabase();

    await expect(
      startGateway(makeServiceContext(), {
        documentDatabase: inMem,
      }),
    ).rejects.toThrow(/persistent documentDatabase/i);
  });

  // case: S-422.2
  it('refuses KB_DISTRIBUTED_EXECUTION=true when persistentDocumentDatabase is explicitly false even for a non-InMemory wrapper', async () => {
    const { startGateway } = await import('../bootstrap.js');
    const wrapped = Object.create(Object.prototype) as IDocumentDatabase;

    await expect(
      startGateway(makeServiceContext(), {
        documentDatabase: wrapped,
        persistentDocumentDatabase: false,
      }),
    ).rejects.toThrow(/persistent documentDatabase/i);
  });
});
