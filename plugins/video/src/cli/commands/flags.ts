import { z } from 'zod';

const DESC_REEL_ID = 'Reel slug identifier';
const DESC_REEL_ID_EXAMPLE = 'Reel slug identifier (e.g. release-1-0-teaser)';
const DESC_OUTPUT_JSON = 'Output JSON';
const DESC_EXPECTED_REV = 'Optimistic concurrency expected revision';

export const projectCreateFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID_EXAMPLE, required: true },
    title: { type: 'string', description: 'Human-readable reel title', required: true },
    brief: { type: 'string', description: 'Release goal or creative brief' },
    aspect: {
      type: 'string',
      description: 'Default stage aspect ratio',
      choices: ['16:9', '9:16', '1:1'],
    },
    theme: {
      type: 'string',
      description: 'Stage palette',
      choices: ['obsidian', 'paper'],
    },
    fps: { type: 'number', description: 'Frame rate (30 or 60)' },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID_EXAMPLE),
    title: z.string().describe('Human-readable reel title'),
    brief: z.string().optional().describe('Release goal or creative brief'),
    aspect: z.enum(['16:9', '9:16', '1:1']).optional().describe('Default stage aspect ratio'),
    theme: z.enum(['obsidian', 'paper']).optional().describe('Stage palette'),
    fps: z.coerce.number().optional().describe('Frame rate (30 or 60)'),
    json: z.boolean().optional(),
  }),
};

export const projectIdFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    revision: { type: 'number', description: 'Optional historical revision number' },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    revision: z.coerce.number().optional().describe('Optional historical revision number'),
    json: z.boolean().optional(),
  }),
};

export const projectListFlags = {
  decl: {
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    json: z.boolean().optional(),
  }),
};

export const scriptUpdateFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    'beats-json': { type: 'string', description: 'JSON array of { id, sceneId, text } script beats' },
    'sync-captions': { type: 'boolean', description: 'Sync scene captions to updated beats (default true)' },
    'expected-revision': { type: 'number', description: DESC_EXPECTED_REV },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    beatsJson: z.string().optional(),
    syncCaptions: z.boolean().optional(),
    expectedRevision: z.coerce.number().optional(),
    'beats-json': z.string().optional().describe('JSON array of { id, sceneId, text } script beats'),
    'sync-captions': z.boolean().optional().describe('Sync scene captions to updated beats (default true)'),
    'expected-revision': z.coerce.number().optional().describe(DESC_EXPECTED_REV),
    json: z.boolean().optional(),
  }),
};

export const storyboardPatchFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    'scene-json': { type: 'string', description: 'JSON object of a single SceneSpec to upsert' },
    'scenes-json': { type: 'string', description: 'JSON array of SceneSpec to replace storyboard' },
    'remove-scene': { type: 'string', description: 'Scene ID to remove' },
    'reorder-ids': { type: 'string', description: 'Comma-separated scene IDs in new order' },
    theme: {
      type: 'string',
      description: 'Stage palette',
      choices: ['obsidian', 'paper'],
    },
    title: { type: 'string', description: 'Updated reel title' },
    brief: { type: 'string', description: 'Updated creative brief' },
    'expected-revision': { type: 'number', description: DESC_EXPECTED_REV },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    sceneJson: z.string().optional(),
    scenesJson: z.string().optional(),
    removeScene: z.string().optional(),
    reorderIds: z.string().optional(),
    'scene-json': z.string().optional().describe('JSON object of a single SceneSpec to upsert'),
    'scenes-json': z.string().optional().describe('JSON array of SceneSpec to replace storyboard'),
    'remove-scene': z.string().optional().describe('Scene ID to remove'),
    'reorder-ids': z.string().optional().describe('Comma-separated scene IDs in new order'),
    theme: z.enum(['obsidian', 'paper']).optional(),
    title: z.string().optional(),
    brief: z.string().optional(),
    expectedRevision: z.coerce.number().optional(),
    'expected-revision': z.coerce.number().optional().describe(DESC_EXPECTED_REV),
    json: z.boolean().optional(),
  }),
};

export const audioSetFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    preset: {
      type: 'string',
      description: 'BGM preset',
      choices: ['obsidian-pulse', 'minimal-grid', 'launch-drive', 'custom'],
    },
    'volume-db': { type: 'number', description: 'BGM gain in dB [-36, 0]' },
    'ducking-db': { type: 'number', description: 'Auto-ducking attenuation in dB [-24, 0]' },
    enabled: { type: 'boolean', description: 'Enable background music' },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    preset: z.enum(['obsidian-pulse', 'minimal-grid', 'launch-drive', 'custom']).optional(),
    volumeDb: z.coerce.number().optional(),
    duckingDb: z.coerce.number().optional(),
    'volume-db': z.coerce.number().optional().describe('BGM gain in dB [-36, 0]'),
    'ducking-db': z.coerce.number().optional().describe('Auto-ducking attenuation in dB [-24, 0]'),
    enabled: z.boolean().optional(),
    json: z.boolean().optional(),
  }),
};

export const assetImportFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    'asset-id': { type: 'string', description: 'Optional explicit asset ID' },
    label: { type: 'string', description: 'Human label for the asset', required: true },
    file: { type: 'string', description: 'Local file path inside workspace or AgentDesk directory (local mode only)' },
    base64: { type: 'string', description: 'Base64-encoded PNG/JPEG/WebP/WAV/MP3 payload' },
    'focus-rect': { type: 'string', description: 'Optional JSON {x,y,w,h} normalized spotlight rect from AgentDesk' },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    assetId: z.string().optional(),
    'asset-id': z.string().optional().describe('Optional explicit asset ID'),
    label: z.string().describe('Human label for the asset'),
    file: z.string().optional().describe('Local file path inside workspace or AgentDesk directory (local mode only)'),
    base64: z.string().optional().describe('Base64-encoded PNG/JPEG/WebP/WAV/MP3 payload'),
    focusRect: z.string().optional(),
    'focus-rect': z.string().optional().describe('Optional JSON {x,y,w,h} normalized spotlight rect from AgentDesk'),
    json: z.boolean().optional(),
  }),
};

export const pinInspectFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    'pin-id': { type: 'string', description: 'Pin ID (e.g. pin_a1b2c3)', required: true },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    pinId: z.string().optional(),
    'pin-id': z.string().optional().describe('Pin ID (e.g. pin_a1b2c3)'),
    json: z.boolean().optional(),
  }),
};

export const previewOpenFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    scene: { type: 'string', description: 'Optional scene ID to focus' },
    'time-ms': { type: 'number', description: 'Optional timestamp in ms to focus' },
    aspect: {
      type: 'string',
      description: 'Stage aspect ratio',
      choices: ['16:9', '9:16', '1:1'],
    },
    placement: {
      type: 'string',
      description: 'Surface placement',
      choices: ['inline', 'inspector'],
    },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    scene: z.string().optional().describe('Optional scene ID to focus'),
    timeMs: z.coerce.number().optional(),
    'time-ms': z.coerce.number().optional().describe('Optional timestamp in ms to focus'),
    aspect: z.enum(['16:9', '9:16', '1:1']).optional(),
    placement: z.enum(['inline', 'inspector']).optional(),
    json: z.boolean().optional(),
  }),
};

export const renderStartFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    aspect: {
      type: 'string',
      description: 'Target aspect ratio',
      choices: ['16:9', '9:16', '1:1'],
    },
    fps: { type: 'number', description: 'Target frame rate (30 or 60)' },
    scale: { type: 'number', description: 'Resolution scale (0.5 or 1)' },
    wait: { type: 'boolean', description: 'Wait synchronously for MP4 export completion', default: false },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    aspect: z.enum(['16:9', '9:16', '1:1']).optional(),
    fps: z.coerce.number().optional(),
    scale: z.coerce.number().optional(),
    wait: z.boolean().optional(),
    json: z.boolean().optional(),
  }),
};

export const rollbackFlags = {
  decl: {
    id: { type: 'string', description: DESC_REEL_ID, required: true },
    'target-revision': { type: 'number', description: 'Target revision number to restore', required: true },
    json: { type: 'boolean', description: DESC_OUTPUT_JSON, default: false },
  } as const,
  schema: z.object({
    id: z.string().describe(DESC_REEL_ID),
    targetRevision: z.coerce.number().optional(),
    'target-revision': z.coerce.number().optional().describe('Target revision number to restore'),
    json: z.boolean().optional(),
  }),
};
