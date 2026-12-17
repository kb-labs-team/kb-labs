import { describe, it, expect } from 'vitest';
import { combine, combinePresets } from '../combine';
import { minimal, gitWorkflow, npmPublish, kbPlatform } from '../presets';
import type { PermissionPreset } from '../types';
import type { PermissionSpec } from '@kb-labs/plugin-contracts';

describe('combine()', () => {
  it('should return empty spec when nothing added', () => {
    const result = combine().build();
    expect(result).toEqual({});
  });

  it('should add a single preset', () => {
    const result = combine().with(minimal).build();
    expect(result.env?.read).toContain('PATH');
    expect(result.env?.read).toContain('NODE_ENV');
  });

  it('should merge two presets', () => {
    const result = combine()
      .with(minimal)
      .with(gitWorkflow)
      .build();

    const envVars = result.env?.read ?? [];
    // From minimal
    expect(envVars).toContain('PATH');
    expect(envVars).toContain('NODE_ENV');
    // From gitWorkflow
    expect(envVars).toContain('HOME');
    expect(envVars).toContain('USER');
    expect(envVars).toContain('GIT_*');
  });

  it('should deduplicate env vars', () => {
    const result = combine()
      .with(gitWorkflow)
      .with(npmPublish)
      .build();

    const envVars = result.env?.read ?? [];
    // Both have HOME, USER, PATH - should appear once
    const homeCount = envVars.filter(v => v === 'HOME').length;
    expect(homeCount).toBe(1);
  });

  it('should merge fs.allow arrays and convert to runtime format', () => {
    const result = combine()
      .with(gitWorkflow)
      .with(npmPublish)
      .build();

    // After build(), format is runtime (read/write arrays)
    const read = result.fs?.read ?? [];
    // From gitWorkflow
    expect(read).toContain('**/.git/**');
    // From npmPublish
    expect(read).toContain('**/package.json');
  });

  it('should merge network domains', () => {
    const result = combine()
      .with(npmPublish)
      .withNetwork({ fetch: ['api.example.com'] })
      .build();

    const domains = result.network?.fetch ?? [];
    expect(domains).toContain('registry.npmjs.org');
    expect(domains).toContain('api.example.com');
  });

  describe('withEnv()', () => {
    it('should add custom env vars', () => {
      const result = combine()
        .with(minimal)
        .withEnv(['MY_CUSTOM_VAR', 'ANOTHER_VAR'])
        .build();

      const envVars = result.env?.read ?? [];
      expect(envVars).toContain('MY_CUSTOM_VAR');
      expect(envVars).toContain('ANOTHER_VAR');
      expect(envVars).toContain('PATH');
    });
  });

  describe('withFs()', () => {
    it('should add fs permissions and convert to runtime format', () => {
      const result = combine()
        .with(minimal)
        .withFs({ mode: 'readWrite', allow: ['./data/**'] })
        .build();

      // After build(), format is runtime (read/write arrays)
      expect(result.fs?.read).toContain('./data/**');
      expect(result.fs?.write).toContain('./data/**');
    });

    it('should merge with existing fs', () => {
      const result = combine()
        .with(gitWorkflow)
        .withFs({ allow: ['./custom/**'] })
        .build();

      const read = result.fs?.read ?? [];
      expect(read).toContain('**/.git/**');
      expect(read).toContain('./custom/**');
    });
  });

  describe('withShell()', () => {
    it('should merge allow lists across presets', () => {
      const result = combine()
        .withShell({ allow: ['git'] })
        .withShell({ allow: ['pnpm'] })
        .build();

      expect(result.shell?.allow).toContain('git');
      expect(result.shell?.allow).toContain('pnpm');
    });

    it('should preserve maxConcurrent through merges (regression: mergeSpecs used to drop it, ' +
      'silently defaulting the process broker to maxConcurrentRequests=1 and stalling perPackage checks)', () => {
      const result = combine()
        .with(minimal)
        .withShell({ allow: ['bash'] })
        .withShell({ allow: ['git'], maxConcurrent: 8 })
        .build();

      expect(result.shell?.allow).toEqual(expect.arrayContaining(['bash', 'git']));
      expect(result.shell?.maxConcurrent).toBe(8);
    });

    it('should let the later maxConcurrent win when both sides set it', () => {
      const result = combine()
        .withShell({ maxConcurrent: 2 })
        .withShell({ maxConcurrent: 8 })
        .build();

      expect(result.shell?.maxConcurrent).toBe(8);
    });
  });

  describe('withQuotas()', () => {
    it('should add quotas', () => {
      const result = combine()
        .with(minimal)
        .withQuotas({ timeoutMs: 30000, memoryMb: 512 })
        .build();

      expect(result.quotas?.timeoutMs).toBe(30000);
      expect(result.quotas?.memoryMb).toBe(512);
    });

    it('should override quotas (last wins)', () => {
      const result = combine()
        .withQuotas({ timeoutMs: 10000 })
        .withQuotas({ timeoutMs: 30000 })
        .build();

      expect(result.quotas?.timeoutMs).toBe(30000);
    });
  });

  it('preserves the declared analytics read types separately from publishing', () => {
    const result = combine().withPlatform({ analytics: true, analyticsRead: { types: ['llm.completion.completed'] } }).build();
    expect(result.platform?.analytics).toBe(true);
    expect(result.platform?.analyticsRead).toEqual({ types: ['llm.completion.completed'] });
  });

  describe('withPlatform()', () => {
    it('should add platform permissions with booleans', () => {
      const result = combine()
        .with(minimal)
        .withPlatform({
          llm: true,
          cache: true,
          analytics: true,
        })
        .build();

      expect(result.platform?.llm).toBe(true);
      expect(result.platform?.cache).toBe(true);
      expect(result.platform?.analytics).toBe(true);
    });

    it('should add platform permissions with arrays', () => {
      const result = combine()
        .with(minimal)
        .withPlatform({
          cache: ['git-status:', 'workflow:'],
          storage: ['uploads/', 'temp/'],
        })
        .build();

      expect(result.platform?.cache).toEqual({ namespaces: ['git-status:', 'workflow:'] });
      expect(result.platform?.storage).toEqual({ paths: ['uploads/', 'temp/'] });
    });

    it('should add platform permissions with objects', () => {
      const result = combine()
        .with(minimal)
        .withPlatform({
          llm: { models: ['gpt-4', 'claude-3'] },
          vectorStore: { collections: ['docs', 'code'] },
          events: { publish: ['events.*'], subscribe: ['jobs.*'] },
        })
        .build();

      expect(result.platform?.llm).toEqual({ models: ['gpt-4', 'claude-3'] });
      expect(result.platform?.vectorStore).toEqual({ collections: ['docs', 'code'] });
      expect(result.platform?.events).toEqual({ publish: ['events.*'], subscribe: ['jobs.*'] });
    });

    it('should merge platform arrays (union)', () => {
      const result = combine()
        .withPlatform({
          cache: ['git-status:'],
          storage: ['uploads/'],
        })
        .withPlatform({
          cache: ['workflow:'],
          storage: ['temp/'],
        })
        .build();

      // Arrays should be merged (union) and normalized to canonical format
      expect(result.platform?.cache).toEqual({ namespaces: ['git-status:', 'workflow:'] });
      expect(result.platform?.storage).toEqual({ paths: ['uploads/', 'temp/'] });
    });

    it('should merge platform objects (spread)', () => {
      const result = combine()
        .withPlatform({
          llm: { models: ['gpt-4'] },
          vectorStore: { collections: ['docs'] },
        })
        .withPlatform({
          llm: { models: ['claude-3'] },
          vectorStore: { collections: ['code'] },
        })
        .build();

      // Objects should be merged (last wins for same keys)
      expect(result.platform?.llm).toEqual({ models: ['claude-3'] });
      expect(result.platform?.vectorStore).toEqual({ collections: ['code'] });
    });

    it('should override booleans (last wins)', () => {
      const result = combine()
        .withPlatform({ analytics: false })
        .withPlatform({ analytics: true })
        .build();

      expect(result.platform?.analytics).toBe(true);
    });

    it('should merge with existing platform permissions from presets', () => {
      const presetWithPlatform: PermissionPreset = {
        id: 'test-preset',
        description: 'Test preset with platform',
        permissions: {
          platform: {
            llm: true,
            cache: ['preset:'],
          },
        },
      };

      const result = combine()
        .with(presetWithPlatform)
        .withPlatform({
          cache: ['custom:'],
          analytics: true,
        })
        .build();

      expect(result.platform?.llm).toBe(true);
      expect(result.platform?.cache).toEqual({ namespaces: ['preset:', 'custom:'] });
      expect(result.platform?.analytics).toBe(true);
    });

    it('should deduplicate array values in platform permissions', () => {
      const result = combine()
        .withPlatform({
          cache: ['git-status:', 'workflow:'],
        })
        .withPlatform({
          cache: ['git-status:', 'cache:'], // git-status: is duplicate
        })
        .build();

      // Should deduplicate git-status: and normalize to { namespaces }
      const cache = result.platform?.cache as { namespaces?: string[] };
      expect(cache?.namespaces).toHaveLength(3);
      expect(cache?.namespaces).toContain('git-status:');
      expect(cache?.namespaces).toContain('workflow:');
      expect(cache?.namespaces).toContain('cache:');
    });

    it('should handle undefined platform gracefully', () => {
      const result = combine()
        .with(minimal)
        .withPlatform(undefined as any)
        .build();

      expect(result.platform).toBeUndefined();
    });

    it('should pass through platform to runtime format unchanged', () => {
      const result = combine()
        .withPlatform({
          llm: { models: ['gpt-4'] },
          cache: ['git:'],
          analytics: true,
        })
        .build();

      // Platform permissions pass to runtime format; cache normalizes to { namespaces }
      expect(result.platform?.llm).toEqual({ models: ['gpt-4'] });
      expect(result.platform?.cache).toEqual({ namespaces: ['git:'] });
      expect(result.platform?.analytics).toBe(true);
    });
  });

  describe('with raw PermissionSpec', () => {
    it('should accept raw spec without id/description', () => {
      const result = combine()
        .with({ env: { read: ['CUSTOM_VAR'] } })
        .build();

      expect(result.env?.read).toContain('CUSTOM_VAR');
    });
  });
});

describe('TCP + WebSocket network permissions', () => {
  it('should merge non-overlapping TCP hosts from two presets', () => {
    const result = combine()
      .withNetwork({ tcp: { connect: ['imap.gmail.com:993'] } })
      .withNetwork({ tcp: { connect: ['smtp.mailgun.org:587'] } })
      .build();

    expect(result.network?.tcp?.connect).toContain('imap.gmail.com:993');
    expect(result.network?.tcp?.connect).toContain('smtp.mailgun.org:587');
  });

  it('should deduplicate overlapping TCP hosts', () => {
    const result = combine()
      .withNetwork({ tcp: { connect: ['imap.gmail.com:993', 'smtp.mailgun.org:587'] } })
      .withNetwork({ tcp: { connect: ['imap.gmail.com:993', 'smtp.example.com:465'] } })
      .build();

    const hosts = result.network?.tcp?.connect ?? [];
    const imapCount = hosts.filter(h => h === 'imap.gmail.com:993').length;
    expect(imapCount).toBe(1);
    expect(hosts).toContain('smtp.mailgun.org:587');
    expect(hosts).toContain('smtp.example.com:465');
  });

  it('should merge non-overlapping WebSocket targets from two presets', () => {
    const result = combine()
      .withNetwork({ ws: { connect: ['wss://api.openai.com'] } })
      .withNetwork({ ws: { connect: ['wss://gateway.discord.gg'] } })
      .build();

    expect(result.network?.ws?.connect).toContain('wss://api.openai.com');
    expect(result.network?.ws?.connect).toContain('wss://gateway.discord.gg');
  });

  it('should deduplicate overlapping WebSocket targets', () => {
    const result = combine()
      .withNetwork({ ws: { connect: ['wss://api.openai.com', 'wss://*.slack.com'] } })
      .withNetwork({ ws: { connect: ['wss://api.openai.com', 'wss://gateway.discord.gg'] } })
      .build();

    const targets = result.network?.ws?.connect ?? [];
    const openaiCount = targets.filter(t => t === 'wss://api.openai.com').length;
    expect(openaiCount).toBe(1);
    expect(targets).toContain('wss://*.slack.com');
    expect(targets).toContain('wss://gateway.discord.gg');
  });

  it('should combine tcp and ws via withNetwork builder', () => {
    const result = combine()
      .withNetwork({
        tcp: { connect: ['imap.gmail.com:993'] },
        ws: { connect: ['wss://api.openai.com'] },
      })
      .build();

    expect(result.network?.tcp?.connect).toContain('imap.gmail.com:993');
    expect(result.network?.ws?.connect).toContain('wss://api.openai.com');
  });

  it('should not include ws in output when only tcp is set', () => {
    const result = combine()
      .withNetwork({ tcp: { connect: ['imap.gmail.com:993'] } })
      .build();

    expect(result.network?.tcp?.connect).toContain('imap.gmail.com:993');
    expect(result.network?.ws).toBeUndefined();
  });

  it('should keep fetch alongside tcp and ws', () => {
    const result = combine()
      .withNetwork({
        fetch: ['api.example.com'],
        tcp: { connect: ['smtp.example.com:465'] },
        ws: { connect: ['wss://ws.example.com'] },
      })
      .build();

    expect(result.network?.fetch).toContain('api.example.com');
    expect(result.network?.tcp?.connect).toContain('smtp.example.com:465');
    expect(result.network?.ws?.connect).toContain('wss://ws.example.com');
  });
});

describe('combinePresets()', () => {
  it('should combine multiple presets at once', () => {
    const result = combinePresets(minimal, gitWorkflow, kbPlatform);

    const envVars = result.env?.read ?? [];
    expect(envVars).toContain('PATH');
    expect(envVars).toContain('HOME');
    expect(envVars).toContain('KB_*');
  });

  it('should work with single preset', () => {
    const result = combinePresets(gitWorkflow);
    expect(result.env?.read).toContain('HOME');
  });

  it('should return empty spec with no presets', () => {
    const result = combinePresets();
    expect(result).toEqual({});
  });
});

describe('Real-world scenarios', () => {
  it('should create commit-plugin permissions (git + kb-platform)', () => {
    const result = combine()
      .with(gitWorkflow)
      .with(kbPlatform)
      .withEnv(['OPENAI_API_KEY'])
      .build();

    const envVars = result.env?.read ?? [];
    // Git needs
    expect(envVars).toContain('HOME');
    expect(envVars).toContain('USER');
    expect(envVars).toContain('GIT_*');
    // KB platform needs
    expect(envVars).toContain('KB_*');
    // Custom
    expect(envVars).toContain('OPENAI_API_KEY');
  });

  it('should create release-plugin permissions (git + npm + kb-platform)', () => {
    const result = combine()
      .with(gitWorkflow)
      .with(npmPublish)
      .with(kbPlatform)
      .withQuotas({ timeoutMs: 300000 })
      .build();

    const envVars = result.env?.read ?? [];
    expect(envVars).toContain('HOME');
    expect(envVars).toContain('GIT_*');
    expect(envVars).toContain('NPM_TOKEN');
    expect(envVars).toContain('KB_*');

    const domains = result.network?.fetch ?? [];
    expect(domains).toContain('registry.npmjs.org');

    expect(result.quotas?.timeoutMs).toBe(300000);
  });

  it('should create commit-plugin with platform permissions (git + kb + llm + cache)', () => {
    const result = combine()
      .with(gitWorkflow)
      .with(kbPlatform)
      .withEnv(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])
      .withFs({
        mode: 'readWrite',
        allow: ['.kb/commit/**'],
      })
      .withPlatform({
        llm: true,
        cache: ['git-status:'],
        analytics: true,
      })
      .withQuotas({
        timeoutMs: 600000,
        memoryMb: 512,
      })
      .build();

    // Env vars
    const envVars = result.env?.read ?? [];
    expect(envVars).toContain('HOME');
    expect(envVars).toContain('USER');
    expect(envVars).toContain('GIT_*');
    expect(envVars).toContain('KB_*');
    expect(envVars).toContain('OPENAI_API_KEY');
    expect(envVars).toContain('ANTHROPIC_API_KEY');

    // File system (runtime format)
    const read = result.fs?.read ?? [];
    const write = result.fs?.write ?? [];
    expect(read).toContain('**/.git/**');
    expect(read).toContain('.kb/**');
    expect(read).toContain('.kb/commit/**');
    expect(write).toContain('.kb/**');
    expect(write).toContain('.kb/commit/**');

    // Platform services
    expect(result.platform?.llm).toBe(true);
    expect(result.platform?.cache).toEqual({ namespaces: ['git-status:'] });
    expect(result.platform?.analytics).toBe(true);

    // Quotas
    expect(result.quotas?.timeoutMs).toBe(600000);
    expect(result.quotas?.memoryMb).toBe(512);
  });
});

describe('build() output type alignment', () => {
  it('should return value assignable to plugin-contracts PermissionSpec without cast', () => {
    const result = combine()
      .withFs({ mode: 'readWrite', allow: ['src/**'] })
      .withPlatform({ cache: ['agent:'] })
      .build();
    const spec: PermissionSpec = result;
    expect(spec.fs?.read).toEqual(['src/**']);
    expect(spec.fs?.write).toEqual(['src/**']);
    expect(spec.platform?.cache).toEqual({ namespaces: ['agent:'] });
  });

  it('withPlatform cache string[] should produce { namespaces } in build output', () => {
    const result = combine().withPlatform({ cache: ['agent:', 'llm:'] }).build();
    expect(result.platform?.cache).toEqual({ namespaces: ['agent:', 'llm:'] });
  });

  it('withPlatform storage string[] should produce { paths } in build output', () => {
    const result = combine().withPlatform({ storage: ['uploads/', 'temp/'] }).build();
    expect(result.platform?.storage).toEqual({ paths: ['uploads/', 'temp/'] });
  });
});
