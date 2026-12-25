'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import {
  CONSENT_EVENT,
  CONVERSION_EVENTS,
  captureLandingAttribution,
  clearConsentedStorage,
  flushAnalytics,
  isConsentGiven,
  isSessionConverted,
  markSessionConverted,
  track,
  trackOutbound,
  trackPageExit,
  trackPageView,
  trackScrollDepth,
  trackSectionView,
  upgradeToConsentedSession,
} from '@/lib/analytics';

interface Props {
  locale: string;
}

const SCROLL_MILESTONES: Array<25 | 50 | 75 | 100> = [25, 50, 75, 100];

/**
 * Root product-analytics component. Mount once in the locale layout.
 *
 * Tracks:
 *   • page_view          — initial + SPA route changes
 *   • section_view       — IntersectionObserver (35% threshold) over [data-analytics-section]
 *   • scroll_depth       — 25 / 50 / 75 / 100% milestones per pageview
 *   • <name>_click       — delegated clicks on [data-analytics] (+ location & meta)
 *   • outbound_click     — delegated clicks on external links
 *   • page_exit          — maxScrollPct, lastSection, activeSeconds, converted on leave
 */
export function Analytics({ locale }: Props) {
  const pathname = usePathname();
  const trackedPathRef = useRef<string | null>(null);
  const exitSentForRef = useRef<string | null>(null);
  const pageStateRef = useRef({
    path: pathname,
    locale,
    enteredAt: 0,
    activeMs: 0,
    visibleSince: 0,
    maxScrollPct: 0,
    lastSection: '',
    seenSections: new Set<string>(),
    seenDepths: new Set<number>(),
  });

  const emitExit = (force = false) => {
    const s = pageStateRef.current;
    if (!s.enteredAt) return;
    if (!force && exitSentForRef.current === `${s.path}:${s.enteredAt}`) return;

    const now = performance.now();
    const totalActiveMs =
      s.activeMs + (document.visibilityState === 'visible' && s.visibleSince > 0 ? now - s.visibleSince : 0);

    exitSentForRef.current = `${s.path}:${s.enteredAt}`;
    trackPageExit({
      path: s.path,
      locale: s.locale,
      maxScrollPct: s.maxScrollPct,
      lastSection: s.lastSection,
      activeSeconds: Math.max(0, totalActiveMs / 1000),
      converted: isSessionConverted(),
    });
  };

  // Track route changes: flush previous page_exit, reset funnel state, emit page_view.
  useEffect(() => {
    if (trackedPathRef.current && trackedPathRef.current !== pathname) {
      emitExit(true);
      void flushAnalytics();
    }

    const now = performance.now();
    pageStateRef.current = {
      path: pathname,
      locale,
      enteredAt: now,
      activeMs: 0,
      visibleSince: document.visibilityState === 'visible' ? now : 0,
      maxScrollPct: 0,
      lastSection: '',
      seenSections: new Set<string>(),
      seenDepths: new Set<number>(),
    };
    exitSentForRef.current = null;

    captureLandingAttribution();

    if (trackedPathRef.current !== pathname) {
      trackedPathRef.current = pathname;
      trackPageView(pathname, locale);
    }
  }, [pathname, locale]);

  // Upgrade or clear Tier 2 storage when user responds to the cookie banner.
  useEffect(() => {
    function onConsent() {
      if (isConsentGiven()) {
        upgradeToConsentedSession();
      } else {
        clearConsentedStorage();
      }
    }
    window.addEventListener(CONSENT_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_EVENT, onConsent);
  }, []);

  // Section reach observer over [data-analytics-section].
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const elements = Array.from(document.querySelectorAll<HTMLElement>('[data-analytics-section]'));
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const s = pageStateRef.current;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const section = (entry.target as HTMLElement).dataset.analyticsSection;
          if (!section) continue;
          s.lastSection = section;
          if (!s.seenSections.has(section)) {
            s.seenSections.add(section);
            trackSectionView(section, s.path, s.locale, performance.now() - s.enteredAt);
          }
        }
      },
      { threshold: 0.35 },
    );

    elements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [pathname, locale]);

  // Scroll depth milestones (25 / 50 / 75 / 100%).
  useEffect(() => {
    let ticking = false;

    const measure = () => {
      ticking = false;
      const doc = document.documentElement;
      const scrollable = Math.max(0, doc.scrollHeight - window.innerHeight);
      const pct = scrollable === 0 ? 100 : Math.min(100, Math.round((window.scrollY / scrollable) * 100));
      const s = pageStateRef.current;
      if (pct > s.maxScrollPct) s.maxScrollPct = pct;

      for (const milestone of SCROLL_MILESTONES) {
        if (pct >= milestone && !s.seenDepths.has(milestone)) {
          s.seenDepths.add(milestone);
          trackScrollDepth(milestone, s.path, s.locale);
        }
      }
    };

    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(measure);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [pathname, locale]);

  // Delegated click tracking for [data-analytics] and outbound links.
  useEffect(() => {
    function onDocumentClick(e: MouseEvent) {
      const el = e.target as Element | null;
      if (!el) return;

      const tracked = el.closest('[data-analytics]');
      if (tracked) {
        const eventName = tracked.getAttribute('data-analytics');
        if (eventName) {
          const location = tracked.getAttribute('data-analytics-location') ?? undefined;
          const meta = tracked.getAttribute('data-analytics-meta') ?? undefined;
          if (CONVERSION_EVENTS.has(eventName)) {
            markSessionConverted();
          }
          track(`${eventName}_click`, { location, meta });
        }
      }

      const anchor = el.closest('a') as HTMLAnchorElement | null;
      if (anchor && anchor.hostname && anchor.hostname !== window.location.hostname) {
        const label = anchor.textContent?.trim().slice(0, 80) || undefined;
        trackOutbound(anchor.href, label);
      }
    }
    document.addEventListener('click', onDocumentClick);
    return () => document.removeEventListener('click', onDocumentClick);
  }, []);

  // Active dwell time + exit summary + flush on tab hide / pagehide.
  useEffect(() => {
    function onVisibilityChange() {
      const s = pageStateRef.current;
      const now = performance.now();
      if (document.visibilityState === 'hidden') {
        if (s.visibleSince > 0) {
          s.activeMs += now - s.visibleSince;
          s.visibleSince = 0;
        }
        emitExit();
        void flushAnalytics(true);
      } else if (document.visibilityState === 'visible') {
        s.visibleSince = now;
        exitSentForRef.current = null;
      }
    }

    function onPageHide() {
      emitExit();
      void flushAnalytics(true);
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, []);

  return null;
}
