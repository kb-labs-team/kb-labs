import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_RUNTIME_SETTINGS } from '../../src/contracts/index.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/runtime-io — runtime settings normalization and platform capability wiring', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('normalizes valid runtime settings and falls back cleanly on invalid or blank config fields', async () => {
    const validWs = await createTempQualityWorkspace({
      envVars: { KB_WORKSPACE_READONLY: '1' },
      config: {
        devkitPath: '  ./tools/kb-devkit/kb-devkit  ',
        knipMode: 'manual',
        defaultWindow: '90d',
      },
    });
    workspaces.push(validWs);

    const validEnv = await createExecutionEnv(validWs.ctx);
    expect(validEnv.cwd).toBe(validWs.dir);
    expect(validEnv.env('KB_WORKSPACE_READONLY')).toBe('1');
    expect(validEnv.env('NON_EXISTENT_VAR')).toBeUndefined();
    expect(validEnv.cache).toBe(validWs.cache);
    expect(validEnv.documentDatabase).toBe(validWs.documentDatabase);
    expect(validEnv.runtimeSettings).toEqual({
      devkitPath: './tools/kb-devkit/kb-devkit',
      knipMode: 'manual',
      defaultWindow: '90d',
    });

    const invalidWs = await createTempQualityWorkspace({
      config: {
        devkitPath: '   ',
        knipMode: 'invalid-mode',
        defaultWindow: '365d',
      },
    });
    workspaces.push(invalidWs);

    const fallbackEnv = await createExecutionEnv(invalidWs.ctx);
    expect(fallbackEnv.runtimeSettings).toEqual(DEFAULT_QUALITY_RUNTIME_SETTINGS);
    expect('devkitPath' in fallbackEnv.runtimeSettings).toBe(false);
  });

  // case: S-475.7
  it('wires optional Activity client when available and leaves activity undefined when absent', async () => {
    const withActivityWs = await createTempQualityWorkspace({ enableActivity: true });
    workspaces.push(withActivityWs);
    const activeEnv = await createExecutionEnv(withActivityWs.ctx);
    expect(activeEnv.activity).toBeDefined();
    expect(typeof activeEnv.activity?.publishEvent).toBe('function');

    const withoutActivityWs = await createTempQualityWorkspace({ enableActivity: false });
    workspaces.push(withoutActivityWs);
    const offlineEnv = await createExecutionEnv(withoutActivityWs.ctx);
    expect(offlineEnv.activity).toBeUndefined();
  });
});
