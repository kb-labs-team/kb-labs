import type { MediaSlotConfig } from '@/lib/media-slots';

export interface LocalizedText {
  en: string;
  ru: string;
}

export interface AnnouncementConfig {
  enabled: boolean;
  id: string;
  badge: string;
  text: LocalizedText;
  ctaLabel: LocalizedText;
  href: string;
  external: boolean;
}

export interface MediaSlotOverride {
  videoSrc: string | null;
  poster: string | null;
}

export type RuntimeMediaSlots = Record<MediaSlotConfig['id'], MediaSlotOverride>;

export interface RuntimeLinks {
  codespacesUrl: string | null;
  demoUrl: string | null;
  discordUrl: string | null;
}

export interface RuntimeFeatures {
  analyticsEnabled: boolean;
  anonymousAnalyticsEnabled: boolean;
  aiAssistantEnabled: boolean;
  cookieBannerEnabled: boolean;
}

export interface RuntimeConfig {
  announcement: AnnouncementConfig;
  mediaSlots: RuntimeMediaSlots;
  links: RuntimeLinks;
  features: RuntimeFeatures;
}

const MEDIA_SLOT_IDS: Array<MediaSlotConfig['id']> = [
  'heroTrailer',
  'mcpHub',
  'worktreeAgent',
  'releaseActivity',
];

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  announcement: {
    enabled: false,
    id: 'launch-v1',
    badge: 'NEW',
    text: {
      en: 'KB Labs v1.0 is live — self-hosted Studio, auto-MCP plugins, and worktree agents.',
      ru: 'KB Labs v1.0 is live — self-hosted Studio, auto-MCP plugins, and worktree agents.',
    },
    ctaLabel: {
      en: 'Read release notes',
      ru: 'Read release notes',
    },
    href: '/{locale}/changelog',
    external: false,
  },
  mediaSlots: {
    heroTrailer: { videoSrc: null, poster: null },
    mcpHub: { videoSrc: null, poster: null },
    worktreeAgent: { videoSrc: null, poster: null },
    releaseActivity: { videoSrc: null, poster: null },
  },
  links: {
    codespacesUrl: null,
    demoUrl: null,
    discordUrl: null,
  },
  features: {
    analyticsEnabled: true,
    anonymousAnalyticsEnabled: true,
    aiAssistantEnabled: true,
    cookieBannerEnabled: true,
  },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asSafeUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  ) {
    return trimmed;
  }
  return null;
}

function asNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asLocalizedText(value: unknown, fallback: LocalizedText): LocalizedText {
  if (!isObject(value)) return fallback;
  return {
    en: asNonEmptyString(value.en, fallback.en),
    ru: asNonEmptyString(value.ru, fallback.ru),
  };
}

export function mergeRuntimeConfig(raw: unknown): RuntimeConfig {
  if (!isObject(raw)) return DEFAULT_RUNTIME_CONFIG;

  const ann = isObject(raw.announcement) ? raw.announcement : {};
  const media = isObject(raw.mediaSlots) ? raw.mediaSlots : {};
  const links = isObject(raw.links) ? raw.links : {};
  const features = isObject(raw.features) ? raw.features : {};

  const mediaSlots: RuntimeMediaSlots = {
    heroTrailer: { ...DEFAULT_RUNTIME_CONFIG.mediaSlots.heroTrailer },
    mcpHub: { ...DEFAULT_RUNTIME_CONFIG.mediaSlots.mcpHub },
    worktreeAgent: { ...DEFAULT_RUNTIME_CONFIG.mediaSlots.worktreeAgent },
    releaseActivity: { ...DEFAULT_RUNTIME_CONFIG.mediaSlots.releaseActivity },
  };

  for (const id of MEDIA_SLOT_IDS) {
    const slot = media[id];
    if (!isObject(slot)) continue;
    mediaSlots[id] = {
      videoSrc: slot.videoSrc === null ? null : (asSafeUrl(slot.videoSrc) ?? mediaSlots[id].videoSrc),
      poster: slot.poster === null ? null : (asSafeUrl(slot.poster) ?? mediaSlots[id].poster),
    };
  }

  return {
    announcement: {
      enabled: asBoolean(ann.enabled, DEFAULT_RUNTIME_CONFIG.announcement.enabled),
      id: asNonEmptyString(ann.id, DEFAULT_RUNTIME_CONFIG.announcement.id),
      badge: typeof ann.badge === 'string' ? ann.badge.trim() : DEFAULT_RUNTIME_CONFIG.announcement.badge,
      text: asLocalizedText(ann.text, DEFAULT_RUNTIME_CONFIG.announcement.text),
      ctaLabel: asLocalizedText(ann.ctaLabel, DEFAULT_RUNTIME_CONFIG.announcement.ctaLabel),
      href: asSafeUrl(ann.href) ?? DEFAULT_RUNTIME_CONFIG.announcement.href,
      external: asBoolean(ann.external, DEFAULT_RUNTIME_CONFIG.announcement.external),
    },
    mediaSlots,
    links: {
      codespacesUrl:
        links.codespacesUrl === null ? null : (asSafeUrl(links.codespacesUrl) ?? DEFAULT_RUNTIME_CONFIG.links.codespacesUrl),
      demoUrl:
        links.demoUrl === null ? null : (asSafeUrl(links.demoUrl) ?? DEFAULT_RUNTIME_CONFIG.links.demoUrl),
      discordUrl:
        links.discordUrl === null ? null : (asSafeUrl(links.discordUrl) ?? DEFAULT_RUNTIME_CONFIG.links.discordUrl),
    },
    features: {
      analyticsEnabled: asBoolean(features.analyticsEnabled, DEFAULT_RUNTIME_CONFIG.features.analyticsEnabled),
      anonymousAnalyticsEnabled: asBoolean(
        features.anonymousAnalyticsEnabled,
        DEFAULT_RUNTIME_CONFIG.features.anonymousAnalyticsEnabled,
      ),
      aiAssistantEnabled: asBoolean(features.aiAssistantEnabled, DEFAULT_RUNTIME_CONFIG.features.aiAssistantEnabled),
      cookieBannerEnabled: asBoolean(features.cookieBannerEnabled, DEFAULT_RUNTIME_CONFIG.features.cookieBannerEnabled),
    },
  };
}
