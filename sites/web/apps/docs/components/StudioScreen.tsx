'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import Image from 'next/image';
import { useTranslations } from 'next-intl';
import { Maximize2, X } from 'lucide-react';
import { resolveMediaAsset } from '@/lib/media-manifest';
import s from './StudioScreen.module.css';

export type StudioScreenLayout = 'table' | 'cards' | 'drawer' | 'split' | 'chat';

export interface StudioScreenProps {
  id: string;
  route: string;
  title: string;
  caption?: string;
  src?: string;
  lightSrc?: string;
  layout?: StudioScreenLayout;
  highlights?: string;
  todo?: string;
  priority?: boolean;
}

function WireframeBody({ layout }: { layout: StudioScreenLayout }) {
  if (layout === 'cards') {
    return (
      <div className={s.wfContent}>
        <div className={s.wfHeaderBar} />
        <div className={s.wfCardsGrid}>
          <div className={s.wfCard}><span className={s.wfLineSm} /><span className={s.wfLineLg} /></div>
          <div className={s.wfCard}><span className={s.wfLineSm} /><span className={s.wfLineLg} /></div>
          <div className={s.wfCard}><span className={s.wfLineSm} /><span className={s.wfLineLg} /></div>
        </div>
        <div className={s.wfBlock} />
      </div>
    );
  }

  if (layout === 'drawer') {
    return (
      <div className={s.wfDrawerWrap}>
        <div className={s.wfContent}>
          <div className={s.wfHeaderBar} />
          <div className={s.wfRow} />
          <div className={s.wfRow} />
          <div className={s.wfRow} />
          <div className={s.wfRow} />
        </div>
        <div className={s.wfDrawer}>
          <span className={s.wfLineMd} />
          <div className={s.wfInput} />
          <div className={s.wfInput} />
          <div className={s.wfInput} />
          <div className={s.wfBtn} />
        </div>
      </div>
    );
  }

  if (layout === 'split') {
    return (
      <div className={s.wfSplit}>
        <div className={s.wfPane}>
          <div className={s.wfHeaderBar} />
          <div className={s.wfRow} />
          <div className={s.wfRow} />
          <div className={s.wfRow} />
        </div>
        <div className={s.wfPane}>
          <div className={s.wfHeaderBar} />
          <div className={s.wfBlock} />
          <div className={s.wfBtn} />
        </div>
      </div>
    );
  }

  if (layout === 'chat') {
    return (
      <div className={s.wfContent}>
        <div className={s.wfHeaderBar} />
        <div className={s.wfMsgLeft} />
        <div className={s.wfMsgRight} />
        <div className={s.wfMsgLeftWide} />
        <div className={s.wfComposer} />
      </div>
    );
  }

  return (
    <div className={s.wfContent}>
      <div className={s.wfHeaderBar} />
      <div className={s.wfTableHead} />
      <div className={s.wfRow} />
      <div className={s.wfRow} />
      <div className={s.wfRow} />
      <div className={s.wfRow} />
    </div>
  );
}

export function StudioScreen({
  id: _id,
  route,
  title,
  caption,
  src,
  lightSrc,
  layout = 'table',
  highlights,
  todo: _todo,
  priority = false,
}: StudioScreenProps) {
  const t = useTranslations('studioScreen');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const read = () => {
      const attr = document.documentElement.getAttribute('data-theme');
      setTheme(attr === 'light' ? 'light' : 'dark');
    };
    read();
    const obs = new MutationObserver(read);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [expanded]);

  const highlightItems = useMemo(
    () => (highlights ? highlights.split('|').map((x) => x.trim()).filter(Boolean) : []),
    [highlights],
  );

  const activeSrc = theme === 'light' && lightSrc ? lightSrc : src;
  const asset = activeSrc ? resolveMediaAsset(activeSrc) : null;

  useEffect(() => {
    setLoaded(false);
  }, [asset?.src]);

  const lightbox =
    expanded && asset && typeof document !== 'undefined'
      ? createPortal(
          <div
            className={s.lightboxBackdrop}
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget) setExpanded(false);
            }}
          >
            <div className={s.lightboxDialog} role="dialog" aria-modal="true" aria-label={title}>
              <div className={s.lightboxHeader}>
                <div className={s.chromeLeft}>
                  <span className={s.studioPill}>Studio</span>
                  <code className={s.route}>{route}</code>
                  <span className={s.lightboxTitle}>{title}</span>
                </div>
                <button
                  type="button"
                  className={s.iconBtn}
                  onClick={() => setExpanded(false)}
                  aria-label={t('close')}
                >
                  <X size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
              <div className={s.lightboxBody}>
                <Image
                  src={asset.src}
                  alt={title}
                  width={asset.width}
                  height={asset.height}
                  sizes="95vw"
                  quality={92}
                  placeholder="blur"
                  blurDataURL={asset.blurDataURL}
                  className={s.lightboxImg}
                />
              </div>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <figure className={s.figure} aria-label={title}>
        <div className={s.frame}>
          <div className={s.chrome}>
            <div className={s.chromeLeft}>
              <span className={s.dots} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className={s.studioPill}>Studio</span>
              <code className={s.route}>{route}</code>
            </div>
            {activeSrc ? (
              <button
                type="button"
                className={s.expandBtn}
                onClick={() => setExpanded(true)}
                aria-label={t('expandAria')}
              >
                <Maximize2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{t('expand')}</span>
              </button>
            ) : (
              <span className={s.previewMeta}>{t('previewLabel')}</span>
            )}
          </div>

          {asset ? (
            <button
              type="button"
              className={s.imgButton}
              onClick={() => setExpanded(true)}
              aria-label={t('openFullscreenAria', { title })}
            >
              <Image
                src={asset.src}
                alt={title}
                width={asset.width}
                height={asset.height}
                sizes="(max-width: 640px) 100vw, (max-width: 1024px) 92vw, 920px"
                loading={priority ? undefined : 'lazy'}
                priority={priority}
                decoding="async"
                placeholder="blur"
                blurDataURL={asset.blurDataURL}
                onLoad={() => setLoaded(true)}
                className={`${s.img}${loaded ? ` ${s.imgLoaded}` : ''}`}
              />
            </button>
          ) : (
            <div className={s.schematicGrid}>
              <div className={s.schematicInfo}>
                <div className={s.schematicTitle}>{title}</div>
                {highlightItems.length > 0 && (
                  <ul className={s.schematicList}>
                    {highlightItems.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div className={s.schematicWireframe} aria-hidden="true">
                <WireframeBody layout={layout} />
              </div>
            </div>
          )}
        </div>

        {caption && <figcaption className={s.caption}>{caption}</figcaption>}
      </figure>
      {lightbox}
    </>
  );
}
