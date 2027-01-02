'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, Search, X } from 'lucide-react';
import { sdkEntrypointId, sdkImportPath } from '@/lib/sdk-helpers';
import s from './ReferenceCatalogs.module.css';

/* ─── Types ─────────────────────────────────────────────────────────── */

export type CliFlag = {
  name: string;
  type: string;
  description?: string;
};

export type CliCommand = {
  name: string;
  description: string;
  flags: CliFlag[];
  examples: string[];
};

export type CliGroup = {
  group: string;
  commands: CliCommand[];
};

export type ErrorEntry = {
  code: string;
  httpStatus?: number | null;
  retryable: boolean;
  message: string;
  hint?: string;
};

export type ErrorArea = {
  area: string;
  codes: ErrorEntry[];
};

export type SdkSymbol = {
  name: string;
  kind: 'value' | 'type' | string;
};

export type SdkEntrypoint = {
  subpath: string;
  exports: SdkSymbol[];
};

export type SdkPackage = {
  name: string;
  entrypoints: SdkEntrypoint[];
};

/* ─── Tiny copy helper ──────────────────────────────────────────────── */

function CopyTextButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <button
      type="button"
      className={`${s.copyIconBtn}${copied ? ` ${s.copyIconBtnDone}` : ''}`}
      onClick={onCopy}
      title={label}
      aria-label={label}
    >
      {copied ? <Check size={14} strokeWidth={1.75} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
    </button>
  );
}

/* ─── 1. CLI Reference Catalog ──────────────────────────────────────── */

export function CliReferenceCatalog({ groups }: { groups: CliGroup[] }) {
  const t = useTranslations('referenceCatalog');
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<string>('all');

  const totalCommands = useMemo(
    () => groups.reduce((sum, g) => sum + g.commands.length, 0),
    [groups],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groups
      .filter((g) => activeGroup === 'all' || g.group === activeGroup)
      .map((g) => {
        if (!q) return g;
        const matched = g.commands.filter((cmd) => {
          if (cmd.name.toLowerCase().includes(q)) return true;
          if (g.group.toLowerCase().includes(q)) return true;
          if (cmd.description.toLowerCase().includes(q)) return true;
          return cmd.flags.some((f) => f.name.toLowerCase().includes(q) || f.type.toLowerCase().includes(q));
        });
        return { ...g, commands: matched };
      })
      .filter((g) => g.commands.length > 0);
  }, [groups, query, activeGroup]);

  const shownCommands = useMemo(
    () => filtered.reduce((sum, g) => sum + g.commands.length, 0),
    [filtered],
  );

  return (
    <div className={s.root}>
      <p className={s.lead}>
        {t('cliSummary', { commands: totalCommands, groups: groups.length })}{' '}
        {t.rich('cliHelpHint', {
          code: (chunks) => <code className={s.inlineCode}>{chunks}</code>,
          groupHelp: 'kb <group> --help',
        })}
      </p>

      <div className={s.toolbar}>
        <div className={s.searchBox}>
          <Search size={14} strokeWidth={1.75} className={s.searchIcon} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('cliSearchPlaceholder')}
            aria-label={t('cliSearchPlaceholder')}
            className={s.searchInput}
          />
          {query && (
            <button type="button" className={s.clearBtn} onClick={() => setQuery('')} aria-label={t('clearFilter')}>
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
        <span className={s.counter}>
          {t('cliCount', { shown: shownCommands, total: totalCommands })}
        </span>
      </div>

      <div className={s.chips} role="tablist" aria-label={t('filterByGroup')}>
        <button
          type="button"
          className={`${s.chip}${activeGroup === 'all' ? ` ${s.chipActive}` : ''}`}
          onClick={() => setActiveGroup('all')}
        >
          {t('allGroups')}
          <span className={s.chipCount}>{totalCommands}</span>
        </button>
        {groups.map((g) => (
          <button
            key={g.group}
            type="button"
            className={`${s.chip}${activeGroup === g.group ? ` ${s.chipActive}` : ''}`}
            onClick={() => setActiveGroup(activeGroup === g.group ? 'all' : g.group)}
          >
            <span className={s.chipMono}>kb {g.group}</span>
            <span className={s.chipCount}>{g.commands.length}</span>
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className={s.empty}>{t('noMatches')}</div>
      ) : (
        <div className={s.sections}>
          {filtered.map((group) => {
            const examples = group.commands.flatMap((cmd) => cmd.examples.slice(0, 2));
            return (
              <section key={group.group} id={group.group} className={s.section}>
                <header className={s.sectionHeader}>
                  <h2 className={s.sectionTitle}>
                    <code className={s.groupPrefix}>kb {group.group}</code>
                  </h2>
                  <span className={s.sectionCount}>{group.commands.length}</span>
                </header>

                <div className={s.list}>
                  {group.commands.map((cmd) => {
                    const fullCmd = `kb ${cmd.name}`;
                    return (
                      <div key={cmd.name} className={s.cmdRow}>
                        <div className={s.cmdTop}>
                          <code className={s.cmdSig}>{fullCmd}</code>
                          <CopyTextButton text={fullCmd} label={t('copyCommand', { cmd: fullCmd })} />
                        </div>
                        {cmd.description && <p className={s.cmdDesc}>{cmd.description}</p>}
                        {cmd.flags.length > 0 && (
                          <div className={s.flagsRow}>
                            {cmd.flags.map((flag) => (
                              <span key={flag.name} className={s.flagPill} title={flag.description || undefined}>
                                <code className={s.flagName}>--{flag.name}</code>
                                <span className={s.flagType}>{flag.type}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {examples.length > 0 && (
                  <details className={s.examples}>
                    <summary className={s.examplesSummary}>
                      <span>{t('examplesLabel')}</span>
                      <span className={s.examplesCount}>{examples.length}</span>
                    </summary>
                    <div className={s.examplesBody}>
                      <pre className={s.examplesPre}>
                        <code>{examples.join('\n')}</code>
                      </pre>
                      <CopyTextButton text={examples.join('\n')} label={t('copyExamples')} />
                    </div>
                  </details>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ─── 2. Platform Error Catalog ─────────────────────────────────────── */

export function PlatformErrorCatalog({ areas }: { areas: ErrorArea[] }) {
  const t = useTranslations('referenceCatalog');
  const [query, setQuery] = useState('');
  const [activeArea, setActiveArea] = useState<string>('all');

  const totalCodes = useMemo(
    () => areas.reduce((sum, a) => sum + a.codes.length, 0),
    [areas],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return areas
      .filter((a) => activeArea === 'all' || a.area === activeArea)
      .map((a) => {
        if (!q) return a;
        const matched = a.codes.filter((e) => {
          if (e.code.toLowerCase().includes(q)) return true;
          if (a.area.toLowerCase().includes(q)) return true;
          if (e.httpStatus && String(e.httpStatus).includes(q)) return true;
          if (e.message.toLowerCase().includes(q)) return true;
          if (e.hint?.toLowerCase().includes(q)) return true;
          return false;
        });
        return { ...a, codes: matched };
      })
      .filter((a) => a.codes.length > 0);
  }, [areas, query, activeArea]);

  const shownCodes = useMemo(
    () => filtered.reduce((sum, a) => sum + a.codes.length, 0),
    [filtered],
  );

  return (
    <div className={s.root}>
      <p className={s.lead}>
        {t('errorsSummary', { codes: totalCodes, areas: areas.length })}
      </p>

      <div className={s.toolbar}>
        <div className={s.searchBox}>
          <Search size={14} strokeWidth={1.75} className={s.searchIcon} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('errorsSearchPlaceholder')}
            aria-label={t('errorsSearchPlaceholder')}
            className={s.searchInput}
          />
          {query && (
            <button type="button" className={s.clearBtn} onClick={() => setQuery('')} aria-label={t('clearFilter')}>
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
        <span className={s.counter}>
          {t('errorsCount', { shown: shownCodes, total: totalCodes })}
        </span>
      </div>

      <div className={s.chips} role="tablist" aria-label={t('filterByArea')}>
        <button
          type="button"
          className={`${s.chip}${activeArea === 'all' ? ` ${s.chipActive}` : ''}`}
          onClick={() => setActiveArea('all')}
        >
          {t('allAreas')}
          <span className={s.chipCount}>{totalCodes}</span>
        </button>
        {areas.map((a) => (
          <button
            key={a.area}
            type="button"
            className={`${s.chip}${activeArea === a.area ? ` ${s.chipActive}` : ''}`}
            onClick={() => setActiveArea(activeArea === a.area ? 'all' : a.area)}
          >
            <span>{a.area}</span>
            <span className={s.chipCount}>{a.codes.length}</span>
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className={s.empty}>{t('noMatches')}</div>
      ) : (
        <div className={s.sections}>
          {filtered.map((area) => (
            <section key={area.area} id={area.area} className={s.section}>
              <header className={s.sectionHeader}>
                <h2 className={s.sectionTitle}>{area.area}</h2>
                <span className={s.sectionCount}>{area.codes.length}</span>
              </header>

              <div className={s.list}>
                {area.codes.map((entry) => (
                  <div key={entry.code} className={s.errRow}>
                    <div className={s.errTop}>
                      <div className={s.errMetaLeft}>
                        <code className={s.errCode}>{entry.code}</code>
                        {entry.httpStatus != null && (
                          <span className={s.httpBadge}>HTTP {entry.httpStatus}</span>
                        )}
                        <span className={`${s.retryBadge}${entry.retryable ? ` ${s.retryYes}` : ''}`}>
                          {entry.retryable ? t('retryableYes') : t('retryableNo')}
                        </span>
                      </div>
                      <CopyTextButton text={entry.code} label={t('copyCode', { code: entry.code })} />
                    </div>
                    <p className={s.errMsg}>{entry.message}</p>
                    {entry.hint && (
                      <p className={s.errHint}>
                        <span className={s.hintLabel}>{t('hintLabel')}:</span> {entry.hint}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/* ─── 3. SDK Exports Catalog ────────────────────────────────────────── */

export function SdkExportsCatalog({ packages }: { packages: SdkPackage[] }) {
  const t = useTranslations('referenceCatalog');
  const [query, setQuery] = useState('');
  const [activeEntry, setActiveEntry] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<'all' | 'value' | 'type'>('all');

  const entrypoints = useMemo(
    () =>
      packages.flatMap((pkg) =>
        pkg.entrypoints.map((ep) => ({
          id: sdkEntrypointId(pkg.name, ep.subpath),
          label: sdkImportPath(pkg.name, ep.subpath),
          exports: ep.exports,
        })),
      ),
    [packages],
  );

  const totalExports = useMemo(
    () => entrypoints.reduce((sum, ep) => sum + ep.exports.length, 0),
    [entrypoints],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entrypoints
      .filter((ep) => activeEntry === 'all' || ep.id === activeEntry)
      .map((ep) => {
        const matched = ep.exports.filter((sym) => {
          if (kindFilter !== 'all' && sym.kind !== kindFilter) return false;
          if (!q) return true;
          return sym.name.toLowerCase().includes(q)
            || ep.label.toLowerCase().includes(q)
            || sym.kind.toLowerCase().includes(q);
        });
        return { ...ep, exports: matched };
      })
      .filter((ep) => ep.exports.length > 0);
  }, [entrypoints, query, activeEntry, kindFilter]);

  const shownExports = useMemo(
    () => filtered.reduce((sum, ep) => sum + ep.exports.length, 0),
    [filtered],
  );

  return (
    <div className={s.root}>
      <p className={s.lead}>
        {t('sdkSummary', { exports: totalExports, entrypoints: entrypoints.length })}
      </p>

      <div className={s.toolbar}>
        <div className={s.searchBox}>
          <Search size={14} strokeWidth={1.75} className={s.searchIcon} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('sdkSearchPlaceholder')}
            aria-label={t('sdkSearchPlaceholder')}
            className={s.searchInput}
          />
          {query && (
            <button type="button" className={s.clearBtn} onClick={() => setQuery('')} aria-label={t('clearFilter')}>
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className={s.segmented} role="group" aria-label={t('filterByKind')}>
          {(['all', 'value', 'type'] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              className={`${s.segBtn}${kindFilter === kind ? ` ${s.segBtnActive}` : ''}`}
              onClick={() => setKindFilter(kind)}
            >
              {t(`kind_${kind}`)}
            </button>
          ))}
        </div>
        <span className={s.counter}>
          {t('sdkCount', { shown: shownExports, total: totalExports })}
        </span>
      </div>

      <div className={s.chips} role="tablist" aria-label={t('filterByPackage')}>
        <button
          type="button"
          className={`${s.chip}${activeEntry === 'all' ? ` ${s.chipActive}` : ''}`}
          onClick={() => setActiveEntry('all')}
        >
          {t('allPackages')}
          <span className={s.chipCount}>{totalExports}</span>
        </button>
        {entrypoints.map((ep) => (
          <button
            key={ep.id}
            type="button"
            className={`${s.chip}${activeEntry === ep.id ? ` ${s.chipActive}` : ''}`}
            onClick={() => setActiveEntry(activeEntry === ep.id ? 'all' : ep.id)}
          >
            <span className={s.chipMono}>{ep.label}</span>
            <span className={s.chipCount}>{ep.exports.length}</span>
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className={s.empty}>{t('noMatches')}</div>
      ) : (
        <div className={s.sections}>
          {filtered.map((ep) => (
            <section key={ep.id} id={ep.id} className={s.section}>
              <header className={s.sectionHeader}>
                <h2 className={s.sectionTitle}>
                  <code className={s.groupPrefix}>{ep.label}</code>
                </h2>
                <span className={s.sectionCount}>{ep.exports.length}</span>
              </header>

              <div className={s.sdkGrid}>
                {ep.exports.map((sym) => {
                  const snippet = sym.kind === 'type'
                    ? `import type { ${sym.name} } from '${ep.label}';`
                    : `import { ${sym.name} } from '${ep.label}';`;
                  return (
                    <div key={`${ep.id}-${sym.kind}-${sym.name}`} className={s.sdkCard}>
                      <code className={s.sdkName}>{sym.name}</code>
                      <div className={s.sdkRight}>
                        <span className={`${s.kindBadge}${sym.kind === 'type' ? ` ${s.kindType}` : ''}`}>
                          {sym.kind}
                        </span>
                        <CopyTextButton text={snippet} label={t('copyImport', { symbol: sym.name })} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
