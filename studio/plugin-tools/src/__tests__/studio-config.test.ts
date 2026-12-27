import { describe, expect, it } from 'vitest';
import { createStudioRemoteConfig } from '../index.js';

describe('createStudioRemoteConfig', () => {
  it('resolves ESM .js imports to TypeScript source files', async () => {
    const config = await createStudioRemoteConfig({
      name: 'testPlugin',
      exposes: {},
      dts: false,
    });

    expect(config.resolve).toMatchObject({
      extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
    });
  });

  it('disables namedExport for CSS Modules so default style imports work with css-loader v7', async () => {
    const config = await createStudioRemoteConfig({
      name: 'testPlugin',
      exposes: {},
      dts: false,
    });

    const rules = (config.module as { rules: Array<Record<string, unknown>> }).rules;
    const cssModuleRule = rules.find((r) => r.test instanceof RegExp && r.test.test('foo.module.css'));
    expect(cssModuleRule).toBeDefined();
    const cssLoader = (cssModuleRule!.use as Array<Record<string, unknown>>).find(
      (entry) => typeof entry === 'object' && entry !== null && 'options' in entry,
    );
    expect(cssLoader?.options).toMatchObject({
      modules: {
        namedExport: false,
        exportLocalsConvention: 'as-is',
      },
    });
  });
});
