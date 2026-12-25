import { describe, expect, it } from 'vitest';
import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { DEFAULT_PERMISSIONS } from '@kb-labs/plugin-contracts';
import { assertContainerNetworkPermissionsSupported, createContainerExecutionSpec } from '../container-spec.js';

describe('PermissionSpec container mapping', () => {
  // case: S-244.1
  it('maps static filesystem prefixes and environment grants without implicit access', () => {
    const permissions: PermissionSpec = {
      fs: { read: ['src/**/*.ts'], write: ['/workspace/out'] },
      env: { read: ['PUBLIC_*', 'TOKEN'] },
    };

    expect(createContainerExecutionSpec(permissions, {
      environment: {
        PUBLIC_REGION: 'eu',
        TOKEN: 'secret',
        PRIVATE_KEY: 'hidden',
      },
    })).toEqual({
      mounts: [
        { path: '/workspace/out', access: 'read-write' },
        { path: 'src', access: 'read-only' },
      ],
      environment: { PUBLIC_REGION: 'eu', TOKEN: 'secret' },
    });
  });

  // case: S-244.7
  it('denies filesystem, network, and environment access when omitted', () => {
    expect(createContainerExecutionSpec({}, {
      environment: { SECRET: 'hidden' },
    })).toEqual({ mounts: [], environment: {} });
  });

  // case: S-244.7
  it('refuses every declared network permission before provisioning', () => {
    const cases: PermissionSpec[] = [
      { network: { fetch: ['https://api.example.test'] } },
      { network: { tcp: { connect: ['api.example.test:443'] } } },
      { network: { ws: { connect: ['wss://api.example.test/*'] } } },
    ];

    for (const permissions of cases) {
      expect(() => assertContainerNetworkPermissionsSupported(permissions)).toThrow(
        expect.objectContaining({
          envelope: expect.objectContaining({ code: 'KB_RUNTIME_CONTAINER_NETWORK_UNSUPPORTED' }),
        }),
      );
    }
  });

  it('accepts shipped default permissions', () => {
    expect(() => assertContainerNetworkPermissionsSupported(DEFAULT_PERMISSIONS)).not.toThrow();
  });

  // case: S-385.2
  it('rejects parent traversal and absolute host mounts outside /workspace', () => {
    expect(() => createContainerExecutionSpec({
      fs: { read: ['../sibling-workspace/**'] },
    }, { environment: {} })).toThrow('Disallowed container mount traversal');

    expect(() => createContainerExecutionSpec({
      fs: { read: ['/srv/tenants/other-tenant/**'] },
    }, { environment: {} })).toThrow('Disallowed container mount outside /workspace');
  });

  // case: S-420.2
  it('rejects unrepresentable leading-wildcard mounts and traversal before normalization', () => {
    for (const pattern of [
      '**/*.php',
      '**/.git/**',
      '*.json',
      './*.php',
      './**/*.php',
      '/workspace/*.php',
      '/workspace/./*.php',
      '/workspace/.//**/*.php',
      '/workspace/./**/*.php',
      '/workspace/./**',
      '/workspace/**/.git/**',
    ]) {
      expect(() => createContainerExecutionSpec({
        fs: { write: [pattern] },
      }, { environment: {} })).toThrow('Disallowed unrepresentable root wildcard container mount');
    }

    expect(() => createContainerExecutionSpec({
      fs: { read: ['src/../**/*.php'] },
    }, { environment: {} })).toThrow('Disallowed container mount traversal');
  });

  // case: S-420.2
  it('preserves explicit root mounts and emits protectedPaths overlays narrowed only by explicit grants', () => {
    for (const rootPattern of ['.', './', '**', '**/*', './**', './**/*']) {
      expect(createContainerExecutionSpec({
        fs: { write: [rootPattern] },
      }, { environment: {} })).toEqual({
        mounts: [{ path: '.', access: 'read-write' }],
        environment: {},
        protectedPaths: ['.git', '.git/config', '.git/hooks', '.kb'],
      });
    }

    for (const absRoot of ['/workspace', '/workspace/', '/workspace/**', '/workspace/**/*']) {
      expect(createContainerExecutionSpec({
        fs: { write: [absRoot] },
      }, { environment: {} })).toEqual({
        mounts: [{ path: '/workspace', access: 'read-write' }],
        environment: {},
        protectedPaths: ['.git', '.git/config', '.git/hooks', '.kb'],
      });
    }

    expect(createContainerExecutionSpec({
      fs: { write: ['**/*', '.git/objects/**'] },
    }, { environment: {} })).toEqual({
      mounts: [
        { path: '.', access: 'read-write' },
        { path: '.git/objects', access: 'read-write' },
      ],
      environment: {},
      protectedPaths: ['.git', '.git/config', '.git/hooks', '.kb'],
    });

    expect(createContainerExecutionSpec({
      fs: { write: ['**/*', '.git/**'] },
    }, { environment: {} })).toEqual({
      mounts: [
        { path: '.', access: 'read-write' },
        { path: '.git', access: 'read-write' },
      ],
      environment: {},
      protectedPaths: ['.git/config', '.git/hooks', '.kb'],
    });

    expect(createContainerExecutionSpec({
      fs: { write: ['/workspace/**', '.kb/**'] },
    }, { environment: {} })).toEqual({
      mounts: [
        { path: '.kb', access: 'read-write' },
        { path: '/workspace', access: 'read-write' },
      ],
      environment: {},
      protectedPaths: ['.git', '.git/config', '.git/hooks'],
    });
  });

  // case: S-420.2
  it('protects .git/config and .git/hooks for writable .git sub-mounts without root while leaving src/** and .kb/** free of protectedPaths', () => {
    expect(createContainerExecutionSpec({
      fs: { write: ['.git/**'] },
    }, { environment: {} })).toEqual({
      mounts: [{ path: '.git', access: 'read-write' }],
      environment: {},
      protectedPaths: ['.git/config', '.git/hooks'],
    });

    expect(createContainerExecutionSpec({
      fs: { write: ['/workspace/.git/**'] },
    }, { environment: {} })).toEqual({
      mounts: [{ path: '/workspace/.git', access: 'read-write' }],
      environment: {},
      protectedPaths: ['.git/config', '.git/hooks'],
    });

    expect(createContainerExecutionSpec({
      fs: { write: ['.git/hooks/**'] },
    }, { environment: {} })).toEqual({
      mounts: [{ path: '.git/hooks', access: 'read-write' }],
      environment: {},
      protectedPaths: ['.git/config', '.git/hooks'],
    });

    const srcSpec = createContainerExecutionSpec({
      fs: { write: ['src/**'] },
    }, { environment: {} });
    expect(srcSpec).toEqual({
      mounts: [{ path: 'src', access: 'read-write' }],
      environment: {},
    });
    expect(srcSpec).not.toHaveProperty('protectedPaths');

    const kbSpec = createContainerExecutionSpec({
      fs: { write: ['.kb/**'] },
    }, { environment: {} });
    expect(kbSpec).toEqual({
      mounts: [{ path: '.kb', access: 'read-write' }],
      environment: {},
    });
    expect(kbSpec).not.toHaveProperty('protectedPaths');
  });
});
