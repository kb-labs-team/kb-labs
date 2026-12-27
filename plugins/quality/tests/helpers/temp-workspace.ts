import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { QualityPluginConfig } from '../../src/contracts/index.js';

export interface TempPackageSpec {
  relDir: string;
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  files?: Record<string, string>;
  tsconfig?: Record<string, unknown>;
}

export interface TempWorkspace {
  rootDir: string;
  writeFile: (relPath: string, content: string) => string;
  addPackage: (spec: TempPackageSpec) => string;
  cleanup: () => void;
}

export function createTempWorkspace(prefix = 'kb-quality-test-'): TempWorkspace {
  const rootDir = mkdtempSync(path.join(tmpdir(), prefix));

  const writeRel = (relPath: string, content: string): string => {
    const absPath = path.join(rootDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
    return absPath;
  };

  const addPackage = (spec: TempPackageSpec): string => {
    const pkgDir = path.join(rootDir, spec.relDir);
    mkdirSync(pkgDir, { recursive: true });
    writeRel(
      path.join(spec.relDir, 'package.json'),
      JSON.stringify(
        {
          name: spec.name,
          version: '1.0.0',
          ...(spec.dependencies ? { dependencies: spec.dependencies } : {}),
          ...(spec.devDependencies ? { devDependencies: spec.devDependencies } : {}),
          ...(spec.scripts ? { scripts: spec.scripts } : {}),
        },
        null,
        2,
      ),
    );
    if (spec.tsconfig) {
      writeRel(path.join(spec.relDir, 'tsconfig.json'), JSON.stringify(spec.tsconfig, null, 2));
    }
    if (spec.files) {
      for (const [fileRel, content] of Object.entries(spec.files)) {
        writeRel(path.join(spec.relDir, fileRel), content);
      }
    }
    return pkgDir;
  };

  return {
    rootDir,
    writeFile: writeRel,
    addPackage,
    cleanup: () => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export async function withQualityConfig<T>(
  config: Partial<QualityPluginConfig> | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const g = globalThis as typeof globalThis & {
    __KB_CONFIG_SECTION__?: string;
    __KB_RAW_CONFIG__?: Record<string, unknown>;
    __KB_EFFECTIVE_CONFIG__?: Record<string, unknown>;
  };
  const prevSection = g.__KB_CONFIG_SECTION__;
  const prevRaw = g.__KB_RAW_CONFIG__;
  const prevEffective = g.__KB_EFFECTIVE_CONFIG__;

  g.__KB_CONFIG_SECTION__ = 'quality';
  if (config !== undefined) {
    g.__KB_RAW_CONFIG__ = { plugins: { quality: config } };
    g.__KB_EFFECTIVE_CONFIG__ = undefined;
  } else {
    g.__KB_RAW_CONFIG__ = undefined;
    g.__KB_EFFECTIVE_CONFIG__ = undefined;
  }

  try {
    return await fn();
  } finally {
    g.__KB_CONFIG_SECTION__ = prevSection;
    g.__KB_RAW_CONFIG__ = prevRaw;
    g.__KB_EFFECTIVE_CONFIG__ = prevEffective;
  }
}
