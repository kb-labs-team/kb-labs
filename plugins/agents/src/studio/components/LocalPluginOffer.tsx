import React, { useEffect, useRef, useState } from 'react';
import { studioFetch, UIButton, usePluginI18n } from '@kb-labs/sdk/studio';
import type { Turn } from '../../contracts/turn.js';
import { builtPlugin } from '../built-plugin.js';
import styles from './LocalPluginOffer.module.css';

interface Review {
  id: string;
  version: string;
  route: string;
  path: string;
  linked: boolean;
  builtAt: number;
  finishedAt: number;
  permissions: Record<string, unknown>;
}

function inTurn(item: Review, start: number, end: number) {
  return item.builtAt >= start && item.builtAt <= item.finishedAt && item.finishedAt <= end;
}

export function LocalPluginOffer({ projectId, slug, turn }: {
  projectId: string;
  slug: string;
  turn: Turn;
}) {
  const start = Date.parse(turn.startedAt);
  const end = Date.parse(turn.completedAt ?? '');
  const { t } = usePluginI18n('@kb-labs/agents');
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const endpoint = '/v1/plugins/local-review?' + new URLSearchParams({ projectId, slug });
  const registry = '/v1/projects/' + encodeURIComponent(projectId) + '/rest/studio/registry';

  async function visible(item: Review, signal: AbortSignal) {
    const data = await studioFetch<{ plugins: { pluginId: string; pages?: { route: string }[] }[] }>(registry, { signal, cache: 'no-store' });
    return data.plugins.some(p => p.pluginId === item.id && p.pages?.some(page => page.route === item.route));
  }

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    void studioFetch<Review>(endpoint, { signal }).then(async item => {
      if (signal.aborted || !inTurn(item, start, end)) { return; }
      setReview(item);
      if (item.linked && await visible(item, signal)) { setReady(true); }
    }).catch(() => { /* An incomplete or conflicting build is not eligible. */ });
    return () => controller.abort();
  }, [endpoint, registry, start, end]);

  if (!review || dismissed || builtPlugin(turn, review.path) !== slug) { return null; }
  async function connect(shown: Review) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || busy) { return; }
    setBusy(true);
    setError('');
    try {
      const current = await studioFetch<Review>(endpoint, { signal });
      if (JSON.stringify(shown) !== JSON.stringify(current)) {
        if (inTurn(current, start, end)) { setReview(current); }
        throw new Error(t('local.changed', undefined, 'Plugin changed. Review it again before connecting.'));
      }
      if (!current.linked) {
        const linked = await studioFetch<{ id: string }>('/v1/plugins/link', {
          method: 'POST', signal, body: JSON.stringify({ projectId, path: current.path }),
        });
        if (linked.id !== current.id) { throw new Error(t('local.mismatch', undefined, 'Unexpected package identity')); }
        setReview({ ...current, linked: true });
      }
      await studioFetch('/v1/marketplace/trust/grant', {
        method: 'POST', signal,
        body: JSON.stringify({ id: current.id, version: current.version, permissions: current.permissions,
          kind: 'plugin', scope: 'project', projectId, source: 'local', mode: 'live-dev-path',
          isLinked: true, resolvedPath: current.path }),
      });
      for (let n = 0; n < 16 && !signal.aborted; n++) {
        if (await visible(current, signal)) { setReady(true); return; }
        await new Promise(resolve => setTimeout(resolve, 750));
      }
      throw new Error(t('local.missing', undefined, 'The plugin page is not in the project registry yet.'));
    } catch (reason) {
      if (!signal.aborted) { setError(reason instanceof Error ? reason.message : String(reason)); }
    } finally { setBusy(false); }
  }

  return <section className={styles.offer} aria-label={t('local.title', undefined, 'Plugin activation')}>
    <div className={styles.row}>
      <strong>{review.id}</strong>
      <span className={styles.meta}>v{review.version} · {projectId}</span>
      {ready && <a className={styles.actions} href={review.route}>{t('local.open', undefined, 'Open plugin')}</a>}
    </div>
    {!ready && <>
      <code className={styles.meta}>{review.path}</code>
      <div className={styles.row}>
        <strong>{t('local.permissions', undefined, 'Permissions')}</strong>
        {Object.entries(review.permissions).map(([name, value]) => (
          <span key={name}>
            {name}{' '}
            <code>{value && typeof value === 'object' && !Array.isArray(value)
              ? Object.entries(value).map(([action, targets]) =>
                action + ' ' + (Array.isArray(targets) ? targets.join(', ') : JSON.stringify(targets))).join(' · ')
              : JSON.stringify(value)}</code>
          </span>
        ))}
      </div>
      {error && <div role="alert" className={styles.error}>{error}</div>}
      <div className={styles.row}>
        <span>{t('local.trust', undefined, 'Trust this folder and future changes in this project only.')}</span>
        <div className={styles.actions}>
          <UIButton disabled={busy} onClick={() => dismiss(true)}>{t('local.dismiss', undefined, 'Dismiss')}</UIButton>
          <UIButton variant="primary" disabled={busy} onClick={() => void connect(review)}>
            {busy ? t('local.connecting', undefined, 'Connecting…') : t('local.connect', undefined, 'Connect plugin')}
          </UIButton>
        </div>
      </div>
    </>}
  </section>;
}
