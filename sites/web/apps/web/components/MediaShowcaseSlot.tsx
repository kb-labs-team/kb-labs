'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { Volume2, VolumeX, ArrowUpRight } from 'lucide-react';
import { useRuntimeConfig } from '@/components/RuntimeConfigProvider';
import type { MediaSlotConfig } from '@/lib/media-slots';

export interface MediaShowcaseSlotProps {
  slot: MediaSlotConfig;
  alt: string;
  caption?: string;
  actionLabel?: string;
  actionHref?: string;
  actionExternal?: boolean;
  priority?: boolean;
  className?: string;
}

export function MediaShowcaseSlot({
  slot,
  alt,
  caption,
  actionLabel,
  actionHref,
  actionExternal = false,
  className = '',
}: MediaShowcaseSlotProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [muted, setMuted] = useState(true);
  const runtimeConfig = useRuntimeConfig();
  const override = runtimeConfig.mediaSlots[slot.id];
  const videoSrc = override?.videoSrc ?? slot.videoSrc;
  const poster = override?.poster ?? slot.poster;

  const toggleMute = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = !el.muted;
    setMuted(el.muted);
  };

  return (
    <div
      className={`overflow-hidden rounded-2xl border border-line bg-surface shadow-card-lg ${className}`}
      data-media-slot={slot.id}
    >
      {/* Top Studio window bar */}
      <div className="flex items-center justify-between gap-3 border-b border-line bg-surface px-4 py-2.5">
        <div className="flex items-center gap-1.5 shrink-0" aria-hidden="true">
          <span className="size-2.5 rounded-full bg-[#ff5f57]" />
          <span className="size-2.5 rounded-full bg-[#febc2e]" />
          <span className="size-2.5 rounded-full bg-[#28c840]" />
        </div>
        <span className="truncate font-mono text-[0.68rem] text-muted/85">
          {slot.statusLine}
        </span>
        <span className="hidden shrink-0 rounded-md border border-line bg-bg px-2 py-0.5 font-mono text-[0.6rem] uppercase tracking-wider text-muted/80 sm:inline-flex">
          {slot.label}
        </span>
      </div>

      {/* Media canvas: 16:9 for video, natural aspect ratio for screenshots so nothing crops */}
      <div className={videoSrc ? 'relative aspect-video w-full overflow-hidden bg-[#0a0c10]' : 'relative w-full overflow-hidden bg-[#0a0c10]'}>
        {videoSrc ? (
          <>
            <video
              ref={videoRef}
              src={videoSrc}
              poster={poster}
              autoPlay
              loop
              muted
              playsInline
              className="h-full w-full object-cover"
              aria-label={alt}
            />
            <button
              type="button"
              onClick={toggleMute}
              aria-label={muted ? 'Unmute video' : 'Mute video'}
              data-analytics="media_toggle_mute"
              data-analytics-location={slot.id}
              className="absolute bottom-3 right-3 inline-flex size-8 items-center justify-center rounded-lg border border-white/15 bg-black/60 text-white/90 backdrop-blur-sm transition-colors hover:bg-black/80"
            >
              {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
            </button>
          </>
        ) : (
          <img
            src={poster}
            alt={alt}
            className="block h-auto w-full"
            loading="eager"
          />
        )}

        {/* Subtle bottom caption bar */}
        {(caption || (actionLabel && actionHref)) && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-end justify-between gap-3 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-4 pb-3.5 pt-10 text-left">
            {caption ? (
              <p className="max-w-[54ch] text-xs leading-relaxed text-white/85 sm:text-sm">
                {caption}
              </p>
            ) : (
              <span />
            )}
            {actionLabel && actionHref && (
              actionExternal ? (
                <a
                  href={actionHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-analytics="media_cta"
                  data-analytics-location={slot.id}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm transition-colors hover:bg-white/20"
                >
                  {actionLabel}
                  <ArrowUpRight className="size-3.5" />
                </a>
              ) : (
                <Link
                  href={actionHref}
                  data-analytics="media_cta"
                  data-analytics-location={slot.id}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm transition-colors hover:bg-white/20"
                >
                  {actionLabel}
                  <ArrowUpRight className="size-3.5" />
                </Link>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
