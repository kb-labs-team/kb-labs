'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  KB_CREATE_ERROR_CATEGORIES,
  KB_CREATE_ERRORS,
  type KbCreateErrorEntry,
} from '@/lib/kb-create-errors';
import s from './ErrorCatalog.module.css';

function CopyCommandBlock({ commands, locale }: { commands: string[]; locale: string }) {
  const [copied, setCopied] = useState(false);
  const text = commands.join('\n');
  const isRu = locale === 'ru';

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
          {copied ? (isRu ? 'Скопировано' : 'Copied') : isRu ? 'Копировать' : 'Copy'}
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
      <p>
        {isRu
          ? 'Ниже собраны коды ошибок kb-create, которые печатаются в терминале и записываются в структурированный журнал операций. Нажмите на код, чтобы открыть причину и команды для исправления.'
          : 'This index lists every error code emitted by kb-create in terminal output and structured logs. Open any code for its cause and exact recovery commands.'}
      </p>

      <h2 id="inspect-logs">
        {isRu ? 'Как смотреть логи и запускать doctor' : 'Inspect logs and run doctor'}
      </h2>
      <p>
        {isRu ? (
          <>
            Каждая операция <code>kb-create</code> дописывает одну JSON-строку в{' '}
            <code>&lt;dataDir&gt;/logs/kb-create.jsonl</code> с правами <code>0600</code>. Секреты
            автоматически заменяются на <code>[REDACTED]</code>. По умолчанию <code>dataDir</code> —
            это <code>~/.local/share/kb-create</code> (или <code>$XDG_DATA_HOME/kb-create</code>,
            если переменная задана).
          </>
        ) : (
          <>
            Every <code>kb-create</code> operation appends one JSON line to{' '}
            <code>&lt;dataDir&gt;/logs/kb-create.jsonl</code> with mode <code>0600</code>. Secrets
            are redacted automatically before write. By default <code>dataDir</code> is{' '}
            <code>~/.local/share/kb-create</code> (or <code>$XDG_DATA_HOME/kb-create</code> when
            set).
          </>
        )}
      </p>

      <CopyCommandBlock
        locale={locale}
        commands={[
          'tail -n 20 "${XDG_DATA_HOME:-$HOME/.local/share}/kb-create/logs/kb-create.jsonl"',
          'kb-create doctor',
          'kb-create doctor --json',
        ]}
      />

      <div className={s.infoBox}>
        {isRu ? (
          <>
            При сбое установки может создаваться файл диагностики{' '}
            <code>&lt;correlationId&gt;.json</code> (права <code>0600</code>, секреты скрыты). Путь к
            нему печатается в подсказке ошибки и хранится в поле <code>diagnosticPath</code>. Чтобы
            направить ссылки из CLI на свой сервер документации, задайте{' '}
            <code>KB_DOCS_BASE_URL</code>.
          </>
        ) : (
          <>
            Failed install operations may also write a diagnostic dossier{' '}
            <code>&lt;correlationId&gt;.json</code> (mode <code>0600</code>, secret-redacted). Its
            path appears in the error hint and in the <code>diagnosticPath</code> field of{' '}
            <code>kb-create.jsonl</code>. Set <code>KB_DOCS_BASE_URL</code> to override the default{' '}
            <code>https://docs.kblabs.ru</code> link base.
          </>
        )}
      </div>

      <h2 id="error-codes">{isRu ? 'Коды ошибок' : 'Error codes'}</h2>

      <div className={s.filterWrap}>
        <input
          type="search"
          className={s.filterInput}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={
            isRu
              ? 'Фильтр по коду, стадии или описанию (например, PORT_IN_USE)'
              : 'Filter by code, stage, or description (for example, PORT_IN_USE)'
          }
          aria-label={isRu ? 'Фильтр кодов ошибок' : 'Filter error codes'}
        />
        <div className={s.filterCount}>
          {isRu
            ? `Показано ${filtered.length} из ${KB_CREATE_ERRORS.length} кодов`
            : `Showing ${filtered.length} of ${KB_CREATE_ERRORS.length} codes`}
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
        <div className={s.emptyState}>
          {isRu ? 'По этому запросу коды не найдены.' : 'No error codes match this filter.'}
        </div>
      ) : (
        grouped.map((group) => (
          <section key={group.id}>
            <h3 id={group.id}>{isRu ? group.titleRu : group.titleEn}</h3>
            <p>{isRu ? group.descriptionRu : group.descriptionEn}</p>
            <div className={s.tableWrap}>
              <table>
                <thead>
                  <tr>
                    <th>{isRu ? 'Код' : 'Code'}</th>
                    <th>{isRu ? 'Стадия' : 'Stage'}</th>
                    <th>{isRu ? 'Повтор' : 'Retry'}</th>
                    <th>{isRu ? 'Описание' : 'Summary'}</th>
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
                      <td>{entry.retryable ? (isRu ? 'да' : 'yes') : isRu ? 'нет' : 'no'}</td>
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
        {isRu ? (
          <>
            Общие коды ошибок платформы (CLI, REST API, плагины, workflow) описаны в{' '}
            <Link href={`/${locale}/reference/errors`}>справочнике кодов ошибок</Link>.
          </>
        ) : (
          <>
            For general platform error codes (CLI, REST API, plugins, workflows), see{' '}
            <Link href={`/${locale}/reference/errors`}>Reference: Error Codes</Link>.
          </>
        )}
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
  const isRu = locale === 'ru';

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

      <h2 id="cause">{isRu ? 'Причина' : 'Cause'}</h2>
      <p>{entry.cause}</p>

      <h2 id="fix">{isRu ? 'Как исправить' : 'Fix'}</h2>
      <ol>
        {entry.fixSteps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <CopyCommandBlock locale={locale} commands={entry.fixCommands} />

      <h2 id="inspect-logs">{isRu ? 'Проверка логов и doctor' : 'Inspect logs and doctor'}</h2>
      <p>
        {isRu ? (
          <>
            Найдите эту ошибку в локальном журнале{' '}
            <code>&lt;dataDir&gt;/logs/kb-create.jsonl</code> (права <code>0600</code>, секреты
            скрыты) и проверьте состояние установки командой <code>kb-create doctor</code>.
          </>
        ) : (
          <>
            Filter your local log at <code>&lt;dataDir&gt;/logs/kb-create.jsonl</code> (mode{' '}
            <code>0600</code>, secret-redacted) for this code, then inspect the installation with{' '}
            <code>kb-create doctor</code>.
          </>
        )}
      </p>
      <CopyCommandBlock
        locale={locale}
        commands={[
          `grep "${entry.code}" "\${XDG_DATA_HOME:-$HOME/.local/share}/kb-create/logs/kb-create.jsonl"`,
          'kb-create doctor',
        ]}
      />
      <p>
        {isRu ? (
          <>
            Если в записи журнала есть поле <code>diagnosticPath</code>, откройте этот JSON-файл
            (права <code>0600</code>, секреты заменены на <code>[REDACTED]</code>) перед тем, как
            прикладывать <code>correlationId</code> к отчёту.
          </>
        ) : (
          <>
            If the log line includes a <code>diagnosticPath</code> field, inspect that JSON dossier
            (mode <code>0600</code>, secrets replaced with <code>[REDACTED]</code>) and include its{' '}
            <code>correlationId</code> when filing a bug report.
          </>
        )}
      </p>

      {related.length > 0 && (
        <>
          <h2 id="related">{isRu ? 'Связанные коды' : 'Related error codes'}</h2>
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
        <Link href={`/${locale}/errors`}>
          {isRu ? '← Все коды ошибок kb-create' : '← All kb-create error codes'}
        </Link>
      </p>
    </div>
  );
}
