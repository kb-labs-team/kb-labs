import * as React from 'react';
import { Modal } from 'antd';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UICommandPalette.module.css';

export interface UICommandPaletteItem {
  id: string;
  label: string;
  section: string;
  description?: string;
  keywords?: string[];
  icon?: React.ReactNode;
  context?: string;
  shortcut?: string;
  onSelect: () => void;
}

export interface UICommandPaletteProps {
  open: boolean;
  onClose: () => void;
  items: UICommandPaletteItem[];
  placeholder?: string;
}

function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.5 15.5 5 5" />
    </svg>
  );
}

function relevance(item: UICommandPaletteItem, query: string): number {
  const label = item.label.toLowerCase();
  if (label === query) { return 0; }
  if (label.startsWith(query)) { return 1; }
  if (label.includes(query)) { return 2; }
  if ([item.context, item.section, ...(item.keywords ?? [])].some(value => value?.toLowerCase().includes(query))) { return 3; }
  if (item.description?.toLowerCase().includes(query)) { return 4; }
  return -1;
}

/** Searchable, keyboard-accessible command dialog for Studio surfaces. */
export function UICommandPalette({ open, onClose, items, placeholder }: UICommandPaletteProps) {
  const { messages } = useUIKitLocale();
  const [query, setQuery] = React.useState('');
  const [active, setActive] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const id = React.useId();

  const groups = React.useMemo(() => {
    const term = query.trim().toLowerCase();
    const matches = term
      ? items.map(item => ({ item, rank: relevance(item, term) }))
        .filter(match => match.rank >= 0)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 50)
        .map(match => match.item)
      : items.slice(0, 10);
    const sections = new Map<string, UICommandPaletteItem[]>();
    for (const item of matches) {
      const entries = sections.get(item.section) ?? [];
      entries.push(item);
      sections.set(item.section, entries);
    }
    return Array.from(sections, ([section, entries]) => ({ section, entries }));
  }, [items, query]);
  const visible = React.useMemo(() => groups.flatMap(group => group.entries), [groups]);

  React.useEffect(() => {
    setActive(0);
  }, [items]);

  React.useEffect(() => {
    if (!open) {
      setQuery('');
      setActive(0);
      return;
    }
    // The modal focuses its dialog container while opening. Restore focus to
    // the search field after that initial focus management has completed.
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    // Guarantee Escape dismisses the palette even before the combobox input receives focus.
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleWindowKeyDown);
    };
  }, [open, onClose]);
  React.useEffect(() => {
    if (open) {
      listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [active, open, query]);

  const select = (item: UICommandPaletteItem) => {
    item.onSelect();
    onClose();
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      setActive(index => Math.max(0, Math.min(visible.length - 1, index + direction)));
    } else if (event.key === 'Enter' && visible[active]) {
      event.preventDefault();
      select(visible[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  let index = 0;
  return (
    <Modal open={open} onCancel={onClose} footer={null} closable={false} width={600} zIndex={900}
      rootClassName={styles.root}
      title={<span>{messages.commandPalette.title}</span>} className={styles.modal}
      afterOpenChange={shown => { if (shown) { inputRef.current?.focus(); } }}>
      <div className={styles.search}>
        <SearchIcon />
        <input ref={inputRef} autoFocus role="combobox" aria-label={messages.commandPalette.ariaLabel}
          aria-expanded={open} aria-controls={`${id}-list`} aria-autocomplete="list"
          aria-activedescendant={visible[active] ? `${id}-option-${active}` : undefined}
          placeholder={placeholder ?? messages.commandPalette.placeholder} value={query} onKeyDown={onKeyDown}
          onChange={event => { setQuery(event.target.value); setActive(0); }} />
        <kbd>Esc</kbd>
      </div>
      <div ref={listRef} className={styles.list} id={`${id}-list`} role="listbox" aria-label={messages.commandPalette.listLabel}>
        {groups.map(({ section, entries }, sectionIndex) => (
          <div className={styles.section} role="group" aria-labelledby={`${id}-section-${sectionIndex}`} key={section}>
            <div className={styles.sectionLabel} id={`${id}-section-${sectionIndex}`}>{section}</div>
            {entries.map(item => {
              const rowIndex = index++;
              return (
                <div key={item.id} id={`${id}-option-${rowIndex}`} role="option"
                  aria-selected={rowIndex === active} className={styles.row}
                  onMouseMove={() => setActive(rowIndex)} onMouseDown={event => event.preventDefault()}
                  onClick={() => select(item)}>
                  {item.icon && <span className={styles.icon} aria-hidden="true">{item.icon}</span>}
                  <span className={styles.label}>{item.label}</span>
                  {(item.context || item.shortcut) && <span className={styles.context}>{item.shortcut ?? item.context}</span>}
                </div>
              );
            })}
          </div>
        ))}
        {visible.length === 0 && <div className={styles.empty}>{messages.commandPalette.empty(query)}</div>}
      </div>
      <div className={styles.footer} aria-hidden="true">
        <span><kbd>↑</kbd><kbd>↓</kbd> {messages.commandPalette.navigateHint}</span>
        <span><kbd>↵</kbd> {messages.commandPalette.selectHint}</span>
      </div>
    </Modal>
  );
}
