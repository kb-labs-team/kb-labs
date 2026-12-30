import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  defaultQAConfig,
  type QAPluginConfig,
  type QAReleaseProfileConfig,
} from '../../contracts/index.js';

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Strip single-line `//` and block comments from JSONC without mutating string literals.
 */
export function stripJsonComments(source: string): string {
  let out = '';
  let inString = false;
  let index = 0;

  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        index += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const newline = source.indexOf('\n', index + 2);
      if (newline < 0) {
        break;
      }
      index = newline;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }

    out += ch;
    index += 1;
  }

  // Also strip trailing commas before `}` or `]` in JSONC
  return out.replace(/,\s*([}\]])/g, '$1');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readLocalConfigQASection(cwd: string): Partial<QAPluginConfig> | undefined {
  const candidates = [
    join(cwd, '.kb', 'kb.config.local.jsonc'),
    join(cwd, '.kb', 'kb.config.jsonc'),
    join(cwd, '.kb', 'kb.config.json'),
    join(cwd, 'kb.config.jsonc'),
    join(cwd, 'kb.config.json'),
  ];

  const merged: Record<string, unknown> = {};
  // Read base before local override so `.kb/kb.config.local.jsonc` wins over `.kb/kb.config.jsonc`
  for (const filePath of [...candidates].reverse()) {
    if (!existsSync(filePath)) {
      continue;
    }
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(filePath, 'utf8'))) as unknown;
      if (!isPlainObject(parsed)) {
        continue;
      }
      const legacyTopLevel = isPlainObject(parsed.qa) ? parsed.qa : undefined;
      const pluginsSection = isPlainObject(parsed.plugins) && isPlainObject(parsed.plugins.qa)
        ? parsed.plugins.qa
        : undefined;
      for (const section of [legacyTopLevel, pluginsSection]) {
        if (!section) {
          continue;
        }
        Object.assign(merged, section);
      }
    } catch {
      // Malformed optional workspace JSONC does not crash read-only fallback.
    }
  }

  return Object.keys(merged).length > 0 ? (merged as Partial<QAPluginConfig>) : undefined;
}

function normalizeProfiles(
  raw: Record<string, QAReleaseProfileConfig> | undefined,
): Record<string, QAReleaseProfileConfig> {
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    return { ...defaultQAConfig.profiles };
  }
  const normalized: Record<string, QAReleaseProfileConfig> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const mode = entry.mode === 'secured' ? 'secured' : entry.mode === 'local' ? 'local' : null;
    const os = entry.os === 'macos' ? 'macos' : entry.os === 'linux' ? 'linux' : null;
    const topology =
      entry.topology === 'self-hosted'
        ? 'self-hosted'
        : entry.topology === 'local'
          ? 'local'
          : null;
    if (!mode || !os || !topology || typeof entry.required !== 'boolean') {
      continue;
    }
    normalized[id] = { mode, os, topology, required: entry.required };
  }
  return Object.keys(normalized).length > 0 ? normalized : { ...defaultQAConfig.profiles };
}

export function resolveEffectiveQAConfig(
  cwd: string,
  runtimeConfig?: Partial<QAPluginConfig> | null,
): { config: QAPluginConfig; policyDigest: string } {
  const diskFallback = runtimeConfig ? undefined : readLocalConfigQASection(cwd);
  const layer = runtimeConfig ?? diskFallback ?? {};

  const config: QAPluginConfig = {
    casesPath:
      typeof layer.casesPath === 'string' && layer.casesPath.trim().length > 0
        ? layer.casesPath.trim()
        : defaultQAConfig.casesPath,
    profiles: normalizeProfiles(layer.profiles),
    executionModels:
      Array.isArray(layer.executionModels) && layer.executionModels.length > 0
        ? [...layer.executionModels]
        : [...defaultQAConfig.executionModels],
    gates: {
      requireCaseForNewSurfaces:
        typeof layer.gates?.requireCaseForNewSurfaces === 'boolean'
          ? layer.gates.requireCaseForNewSurfaces
          : defaultQAConfig.gates.requireCaseForNewSurfaces,
      requireFailureProofForNewE2e:
        typeof layer.gates?.requireFailureProofForNewE2e === 'boolean'
          ? layer.gates.requireFailureProofForNewE2e
          : defaultQAConfig.gates.requireFailureProofForNewE2e,
      autoAllowTestAdditions:
        typeof layer.gates?.autoAllowTestAdditions === 'boolean'
          ? layer.gates.autoAllowTestAdditions
          : defaultQAConfig.gates.autoAllowTestAdditions,
    },
    ...(isPlainObject(layer.ci) ? { ci: { ...layer.ci } } : {}),
    historyMaxEntries:
      typeof layer.historyMaxEntries === 'number' && layer.historyMaxEntries >= 10
        ? Math.min(1000, Math.floor(layer.historyMaxEntries))
        : defaultQAConfig.historyMaxEntries,
    defaultScope:
      layer.defaultScope === 'all' || layer.defaultScope === 'release'
        ? layer.defaultScope
        : defaultQAConfig.defaultScope,
    attentionMode:
      layer.attentionMode === 'pending' ||
      layer.attentionMode === 'pending_and_failures' ||
      layer.attentionMode === 'off'
        ? layer.attentionMode
        : defaultQAConfig.attentionMode,
  };

  const canonicalPolicy = JSON.stringify({
    casesPath: config.casesPath,
    profiles: Object.fromEntries(
      Object.entries(config.profiles).sort(([a], [b]) => a.localeCompare(b)),
    ),
    executionModels: [...config.executionModels].sort(),
    gates: config.gates,
    failOnSkipped: true,
  });

  return {
    config,
    policyDigest: sha256Hex(canonicalPolicy).slice(0, 16),
  };
}
