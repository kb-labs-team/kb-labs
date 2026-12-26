'use client';

import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import Image from 'next/image';
import { resolveMediaAsset } from '@/lib/media-manifest';
import s from './DocsImage.module.css';

export function DocsImage({ src, alt = '', className, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const safeSrc = typeof src === 'string' ? src : '';
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLoaded(false);
  }, [safeSrc]);

  if (!safeSrc) return null;

  if (safeSrc.startsWith('/images/')) {
    const asset = resolveMediaAsset(safeSrc);
    return (
      <span className={s.wrap}>
        <Image
          src={asset.src}
          alt={alt}
          width={asset.width}
          height={asset.height}
          sizes="(max-width: 640px) 100vw, 760px"
          loading="lazy"
          decoding="async"
          placeholder="blur"
          blurDataURL={asset.blurDataURL}
          onLoad={() => setLoaded(true)}
          className={`${s.img}${loaded ? ` ${s.imgLoaded}` : ''}${className ? ` ${className}` : ''}`}
        />
      </span>
    );
  }

  return (
    <img
      src={safeSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={className}
      {...props}
    />
  );
}
