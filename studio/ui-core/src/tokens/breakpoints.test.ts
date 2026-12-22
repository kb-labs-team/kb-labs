import { describe, expect, it } from 'vitest';
import {
  breakpoints,
  containerBreakpoints,
  MEDIA_QUERIES,
  resolveContainerTier,
  resolveViewportTier,
} from './breakpoints';

describe('breakpoints tokens', () => {
  it('defines canonical viewport and container breakpoints', () => {
    expect(breakpoints).toEqual({ sm: 640, md: 768, lg: 1024, xl: 1280 });
    expect(containerBreakpoints).toEqual({ xs: 320, sm: 540, md: 768, lg: 960 });
    expect(MEDIA_QUERIES.mobile).toBe('(max-width: 767px)');
    expect(MEDIA_QUERIES.tablet).toBe('(min-width: 768px) and (max-width: 1023px)');
    expect(MEDIA_QUERIES.desktop).toBe('(min-width: 1024px)');
    expect(MEDIA_QUERIES.wide).toBe('(min-width: 1280px)');
    expect(MEDIA_QUERIES.touch).toBe('(pointer: coarse)');
  });

  it('resolves viewport tiers at exact boundaries', () => {
    expect(resolveViewportTier(390)).toBe('mobile');
    expect(resolveViewportTier(767)).toBe('mobile');
    expect(resolveViewportTier(768)).toBe('tablet');
    expect(resolveViewportTier(1023)).toBe('tablet');
    expect(resolveViewportTier(1024)).toBe('desktop');
    expect(resolveViewportTier(1279)).toBe('desktop');
    expect(resolveViewportTier(1280)).toBe('wide');
  });

  it('resolves container tiers at exact boundaries', () => {
    expect(resolveContainerTier(300)).toBe('xs');
    expect(resolveContainerTier(539)).toBe('xs');
    expect(resolveContainerTier(540)).toBe('sm');
    expect(resolveContainerTier(767)).toBe('sm');
    expect(resolveContainerTier(768)).toBe('md');
    expect(resolveContainerTier(959)).toBe('md');
    expect(resolveContainerTier(960)).toBe('lg');
  });
});
