'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import {
  KB_CREATE_ERROR_CATEGORIES,
  KB_CREATE_ERRORS,
  type KbCreateErrorEntry,
} from '@/lib/kb-create-errors';
import s from './ErrorCatalog.module.css';

const LOG_PATH = '<dataDir>/logs/kb-create.jsonl';
const DOSSIER_PATH = '<correlationId>.json';

function CopyCommandBlock({ commands }: { commands: string[] }) {
  const [copied, setCopied] = useState(false);
  const t = useTranslations('errors');
  const text = commands.join('\n');

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className={s.commandCard}>
      <div className={s.commandHeader}>
        <span className={s.commandLang}>bash</span>
        <button type="button" className={s.copyBtn} onClick={() => void handleCopy()}>
          {copied ? t('copied') : t('copy')}
        </button>
      </div>
      <pre className={s.commandPre}>
        <code>{text}</code>
      </pre>
    </div>
  );
}

export function ErrorIndexPage({ locale }: { locale: string }) {
  const [query, setQuery] = useState('');
  const t = useTranslations('errors');
  const isRu = locale === 'ru';
  const normalized = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!normalized) return KB_CREATE_ERRORS;
    return KB_CREATE_ERRORS.filter(
      (entry) =>
        entry.code.toLowerCase().includes(normalized) ||
        entry.summary.toLowerCase().includes(normalized) ||
        entry.cause.toLowerCase().includes(normalized) ||
        entry.stage.toLowerCase().includes(normalized),
    );
  }, [normalized]);

  const grouped = useMemo(() => {
    return KB_CREATE_ERROR_CATEGORIES.map((category) => ({
      ...category,
      items: filtered.filter((entry) => entry.category === category.id),
    })).filter((group) => group.items.length > 0);
  }, [filtered]);

  return (
    <div>
      <p>{t('intro')}</p>

      <h2 id="inspect-logs">{t('tocInspectLogs')}</h2>
      <p>
        {t.rich('inspectLogsBody', {
          logPath: LOG_PATH,
          code: (chunks) => <code>{chunks}</code>,
        })}
      </p>

      <CopyCommandBlock
        commands={[
          'tail -n 20 "${XDG_DATA_HOME:-$HOME/.local/share}/kb-create/logs/kb-create.jsonl"',
          'kb-create doctor',
          'kb-create doctor --json',
        ]}
      />

      <div className={s.infoBox}>
        {t.rich('diagnosticDossierNote', {
          dossierPath: DOSSIER_PATH,
          code: (chunks) => <code>{chunks}</code>,
        })}
      </div>

      <h2 id="error-codes">{t('tocErrorCodes')}</h2>

      <div className={s.filterWrap}>
        <input
          type="search"
          className={s.filterInput}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('filterPlaceholder')}
          aria-label={t('filterAriaLabel')}
        />
        <div className={s.filterCount}>
          {t('filterCount', { shown: filtered.length, total: KB_CREATE_ERRORS.length })}
        </div>
      </div>

      {!normalized && (
        <ul className={s.categoryJump}>
          {KB_CREATE_ERROR_CATEGORIES.map((category) => (
            <li key={category.id}>
              <a href={`#${category.id}`} className={s.categoryChip}>
                {isRu ? category.titleRu : category.titleEn}
              </a>
            </li>
          ))}
        </ul>
      )}

      {grouped.length === 0 ? (
        <div className={s.emptyState}>{t('emptyState')}</div>
      ) : (
        grouped.map((group) => (
          <section key={group.id}>
            <h3 id={group.id}>{isRu ? group.titleRu : group.titleEn}</h3>
            <p>{isRu ? group.descriptionRu : group.descriptionEn}</p>
            <div className={s.tableWrap}>
              <table>
                <thead>
                  <tr>
                    <th>{t('colCode')}</th>
                    <th>{t('colStage')}</th>
                    <th>{t('colRetry')}</th>
                    <th>{t('colSummary')}</th>
                  </tr>
                </thead>
                <tbody>
                  {group.items.map((entry) => (
                    <tr key={entry.code}>
                      <td>
                        <Link href={`/${locale}/errors/${entry.code}`} className={s.codeLink}>
                          {entry.code}
                        </Link>
                      </td>
                      <td>
                        <code>{entry.stage}</code>
                      </td>
                      <td>{entry.retryable ? t('retryYes') : t('retryNo')}</td>
                      <td>{entry.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))
      )}

      <p>
        {t.rich('platformErrorsNote', {
          link: (chunks) => <Link href={`/${locale}/reference/errors`}>{chunks}</Link>,
        })}
      </p>
    </div>
  );
}

export function ErrorDetailPage({
  entry,
  related,
  locale,
}: {
  entry: KbCreateErrorEntry;
  related: KbCreateErrorEntry[];
  locale: string;
}) {
  const t = useTranslations('errors');

  return (
    <div>
      <div className={s.metaRow}>
        <span className={s.badge}>area: {entry.area}</span>
        <span className={s.badge}>stage: {entry.stage}</span>
        <span className={s.badge}>http: {entry.httpStatus}</span>
        <span className={`${s.badge} ${entry.retryable ? s.badgeRetry : s.badgeFinal}`}>
          {entry.retryable ? 'retryable' : 'non-retryable'}
        </span>
      </div>

      <h2 id="cause">{t('tocCause')}</h2>
      <p>{entry.cause}</p>

      <h2 id="fix">{t('tocFix')}</h2>
      <ol>
        {entry.fixSteps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <CopyCommandBlock commands={entry.fixCommands} />

      <h2 id="inspect-logs">{t('tocDetailInspectLogs')}</h2>
      <p>
        {t.rich('detailLogBody', {
          logPath: LOG_PATH,
          code: (chunks) => <code>{chunks}</code>,
        })}
      </p>
      <CopyCommandBlock
        commands={[
          `grep "${entry.code}" "\${XDG_DATA_HOME:-$HOME/.local/share}/kb-create/logs/kb-create.jsonl"`,
          'kb-create doctor',
        ]}
      />
      <p>
        {t.rich('detailDossierBody', {
          code: (chunks) => <code>{chunks}</code>,
        })}
      </p>

      {related.length > 0 && (
        <>
          <h2 id="related">{t('tocRelated')}</h2>
          <ul className={s.relatedGrid}>
            {related.map((item) => (
              <li key={item.code} className={s.relatedCard}>
                <Link href={`/${locale}/errors/${item.code}`} className={s.relatedLink}>
                  <span className={s.relatedCode}>{item.code}</span>
                  <span className={s.relatedSummary}>{item.summary}</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}

      <p>
        <Link href={`/${locale}/errors`}>{t('backToAll')}</Link>
      </p>
    </div>
  );
}
