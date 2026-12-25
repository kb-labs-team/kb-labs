import { defineFlags } from '@kb-labs/sdk';

export const previewStartFlags = defineFlags({
  port: {
    type: 'number',
    description: 'Loopback port to expose as a temporary preview URL',
    required: true,
  },
  ttl: {
    type: 'number',
    description: 'Tunnel lifetime in minutes (5..1440)',
    default: 60,
  },
  name: {
    type: 'string',
    description: 'Optional human-readable label for the preview URL',
  },
  host: {
    type: 'string',
    description: 'Loopback target host (127.0.0.1, localhost, or ::1)',
    default: '127.0.0.1',
  },
  path: {
    type: 'string',
    description: 'Base path forwarded on the target service',
    default: '/',
  },
  domain: {
    type: 'string',
    description: 'Preview domain suffix isolated from the Studio domain',
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type PreviewStartFlags = typeof previewStartFlags.infer;

export const previewListFlags = defineFlags({
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type PreviewListFlags = typeof previewListFlags.infer;

export const previewStopFlags = defineFlags({
  id: {
    type: 'string',
    description: 'Preview tunnel ID to stop',
    required: true,
  },
  json: {
    type: 'boolean',
    description: 'Output JSON',
    default: false,
  },
});
export type PreviewStopFlags = typeof previewStopFlags.infer;
