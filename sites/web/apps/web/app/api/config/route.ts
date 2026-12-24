import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { DEFAULT_RUNTIME_CONFIG, mergeRuntimeConfig, type RuntimeConfig } from '@/lib/runtime-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface CachedConfig {
  filePath: string;
  mtimeMs: number;
  config: RuntimeConfig;
}

let cached: CachedConfig | null = null;

function resolveConfigPath(): string {
  return process.env.KB_RUNTIME_CONFIG_PATH || path.join(process.cwd(), 'public', 'config.json');
}

async function readRuntimeConfig(): Promise<RuntimeConfig> {
  const filePath = resolveConfigPath();
  try {
    const stat = await fs.stat(filePath);
    if (cached && cached.filePath === filePath && cached.mtimeMs === stat.mtimeMs) {
      return cached.config;
    }

    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const merged = mergeRuntimeConfig(parsed);
    cached = { filePath, mtimeMs: stat.mtimeMs, config: merged };
    return merged;
  } catch {
    return DEFAULT_RUNTIME_CONFIG;
  }
}

export async function GET(): Promise<NextResponse> {
  const config = await readRuntimeConfig();
  return NextResponse.json(config, {
    headers: {
      'Cache-Control': 'public, max-age=30, stale-while-revalidate=60',
    },
  });
}
