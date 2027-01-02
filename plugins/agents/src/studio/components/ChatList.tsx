import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  UIButton,
  UIDropdown,
  UIIcon,
  UIInput,
  UIModal,
  UISkeleton,
  UITag,
  UITooltip,
  UITypographyText,
  useData,
  useMutateData,
  usePluginI18n,
  useUIMessage,
  useUITheme,
} from '@kb-labs/sdk/studio';
import type { AgentSessionInfo, SearchSessionsResponse } from '../../contracts/index.js';
import { filterChats } from '../chat-workspace';
import styles from './ChatList.module.css';

function renderHighlightedSnippet(text: string, query: string): React.ReactNode {
  const needle = query.trim();
  if (!needle) { return text; }
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIdx = lowerText.indexOf(lowerNeedle, cursor);
  let key = 0;
  while (matchIdx >= 0) {
    if (matchIdx > cursor) {
      parts.push(text.slice(cursor, matchIdx));
    }
    parts.push(
      <mark key={key++} className={styles.searchMark}>
        {text.slice(matchIdx, matchIdx + needle.length)}
      </mark>,
    );
    cursor = matchIdx + needle.length;
    matchIdx = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

type Chat = AgentSessionInfo & { pinned?: boolean; archived?: boolean; unread?: boolean; runStatus?: string };
type HubFilter = 'all' | 'mine' | 'automations' | 'attention';

function needsAction(chat: Chat): boolean {
  return Boolean(
    chat.waitingApproval
    || chat.runStatus === 'failed'
    || chat.runStatus === 'interrupted',
  );
}

function isAutomation(chat: Chat): boolean {
  return chat.origin?.kind === 'workflow' || chat.origin?.kind === 'trigger';
}

function isMine(chat: Chat): boolean {
  if (!chat.origin) { return true; }
  return chat.origin.kind === 'studio' || chat.origin.kind === 'cli';
}

function dateBucket(iso: string | undefined): 'today' | 'yesterday' | 'earlier' {
  if (!iso) { return 'earlier'; }
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) { return 'earlier'; }
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (time >= startOfToday) { return 'today'; }
  if (time >= startOfYesterday) { return 'yesterday'; }
  return 'earlier';
}

function formatDiffStats(stats: Chat['diffStats']): string | null {
  if (!stats || (stats.added === 0 && stats.removed === 0)) { return null; }
  return `+${stats.added} -${stats.removed}`;
}

export function ChatList({ selected, settingsSelected, onSelect, onNew, onSettings }: {
  selected: string | null;
  settingsSelected: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSettings: () => void;
}) {
  const { token } = useUITheme();
  const { t } = usePluginI18n('@kb-labs/agents');
  const [hovered, setHovered] = useState<string | null>(null);
  const [messageApi, holder] = useUIMessage();
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filter, setFilter] = useState<HubFilter>('all');
  const [archived, setArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [renameError, setRenameError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Chat | null>(null);
  const markingRead = useRef<string | null>(null);

  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed.length < 2) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  const useServerSearch = debouncedSearch.length >= 2;
  const searchQuery = useData<SearchSessionsResponse>(
    useServerSearch
      ? `/v1/plugins/agents/sessions/search?q=${encodeURIComponent(debouncedSearch)}&archived=${archived}&limit=30`
      : '',
    { enabled: useServerSearch, staleTime: 10_000 },
  );

  const { data, isLoading, isError, refetch } = useData<{ sessions: Chat[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { pollingMs: 15000 });
  const organize = useMutateData<{ id: string; changes: { name?: string; pinned?: boolean; archived?: boolean } }, { session: Chat }>(
    input => `/v1/plugins/agents/sessions/${input.id}/organization`, {
      method: 'PATCH', mapBody: input => input.changes,
    });
  const deleteSession = useMutateData<{ id: string }, { deleted: boolean }>(
    input => `/v1/plugins/agents/sessions/${input.id}`,
    { method: 'DELETE' },
  );
  const read = useMutateData<{ id: string }, { session: Chat }>(input => `/v1/plugins/agents/sessions/${input.id}/read`, 'POST');

  const notifyTabs = (type: 'updated' | 'deleted', sessionId: string) => {
    try {
      if (typeof BroadcastChannel === 'undefined') { return; }
      const ch = new BroadcastChannel('kb-agents-sessions');
      ch.postMessage({ type, sessionId });
      ch.close();
    } catch { /* ignore */ }
  };

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') { return; }
    const ch = new BroadcastChannel('kb-agents-sessions');
    ch.onmessage = () => { void refetch(); };
    return () => ch.close();
  }, [refetch]);

  const change = async (id: string, changes: { name?: string; pinned?: boolean; archived?: boolean }) => {
    try {
      await organize.mutateAsync({ id, changes });
      setRenaming(null);
      setRenameError('');
      notifyTabs('updated', id);
      if (changes.archived && selected === id) { onNew(); }
      await refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('chatList.updateError', undefined, 'Could not update chat'));
    }
  };

  const commitRename = (id: string) => {
    const trimmed = name.trim();
    if (!trimmed) {
      setRenameError(t('chatList.renameEmptyError', undefined, 'Enter a chat name'));
      return;
    }
    void change(id, { name: trimmed });
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete) { return; }
    const targetId = confirmDelete.id;
    try {
      await deleteSession.mutateAsync({ id: targetId });
      setConfirmDelete(null);
      notifyTabs('deleted', targetId);
      if (selected === targetId) { onNew(); }
      await refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('chatList.deleteError', undefined, 'Could not delete chat'));
    }
  };

  useEffect(() => {
    const chat = data?.sessions.find(item => item.id === selected);
    if (!chat?.unread) { markingRead.current = null; return; }
    if (markingRead.current === chat.id) { return; }
    markingRead.current = chat.id;
    void read.mutateAsync({ id: chat.id }).then(() => refetch()).catch(() => {
      markingRead.current = null;
      messageApi.error(t('chatList.markReadError', undefined, 'Could not mark chat as read'));
    });
  }, [selected, data, read.mutateAsync, refetch, messageApi]);

  const rawSessions = data?.sessions ?? [];
  const sessionsById = useMemo(() => new Map(rawSessions.map((item) => [item.id, item])), [rawSessions]);
  const visibleSearchMatches = useMemo(() => {
    const matches = searchQuery.data?.matches ?? [];
    if (archived || filter === 'all') { return matches; }
    return matches.filter((match) => {
      const chat = sessionsById.get(match.sessionId);
      if (!chat) { return false; }
      if (filter === 'mine') { return isMine(chat); }
      if (filter === 'automations') { return isAutomation(chat); }
      return needsAction(chat);
    });
  }, [searchQuery.data?.matches, archived, filter, sessionsById]);
  const chats = useMemo(() => {
    const searched = filterChats(rawSessions, search, archived);
    if (archived) { return searched; }
    if (filter === 'mine') { return searched.filter(isMine); }
    if (filter === 'automations') { return searched.filter(isAutomation); }
    if (filter === 'attention') { return searched.filter(needsAction); }
    return searched;
  }, [rawSessions, search, archived, filter]);

  const groups = useMemo(() => {
    if (archived) {
      return [{ key: 'archived', name: t('chatList.groupArchived', undefined, 'Archived'), chats }];
    }
    const attention = chats.filter(needsAction);
    const rest = chats.filter(chat => !needsAction(chat));
    const pinned = rest.filter(chat => chat.pinned);
    const unpinned = rest.filter(chat => !chat.pinned);
    const hasTimestamps = unpinned.some(chat => Boolean(chat.lastActivityAt));
    if (!hasTimestamps) {
      return [
        { key: 'attention', name: t('chatList.groupAttention', undefined, 'Needs attention'), chats: attention },
        { key: 'pinned', name: t('chatList.groupPinned', undefined, 'Pinned'), chats: pinned },
        { key: 'recent', name: t('chatList.groupRecent', undefined, 'Recent'), chats: unpinned },
      ];
    }
    return [
      { key: 'attention', name: t('chatList.groupAttention', undefined, 'Needs attention'), chats: attention },
      { key: 'pinned', name: t('chatList.groupPinned', undefined, 'Pinned'), chats: pinned },
      { key: 'today', name: t('chatList.groupToday', undefined, 'Today'), chats: unpinned.filter(c => dateBucket(c.lastActivityAt) === 'today') },
      { key: 'yesterday', name: t('chatList.groupYesterday', undefined, 'Yesterday'), chats: unpinned.filter(c => dateBucket(c.lastActivityAt) === 'yesterday') },
      { key: 'earlier', name: t('chatList.groupEarlier', undefined, 'Earlier'), chats: unpinned.filter(c => dateBucket(c.lastActivityAt) === 'earlier') },
    ];
  }, [archived, chats, t]);

  const activeSessions = useMemo(
    () => (archived ? [] : filterChats(rawSessions, '', false)),
    [rawSessions, archived],
  );
  const filterCounts = useMemo<Record<HubFilter, number>>(() => ({
    all: activeSessions.length,
    mine: activeSessions.filter(isMine).length,
    automations: activeSessions.filter(isAutomation).length,
    attention: activeSessions.filter(needsAction).length,
  }), [activeSessions]);

  const filterItems: Array<{ id: HubFilter; label: string; count: number }> = [
    { id: 'all', label: t('chatList.filterAll', undefined, 'All chats'), count: filterCounts.all },
    { id: 'mine', label: t('chatList.filterMine', undefined, 'My chats'), count: filterCounts.mine },
    { id: 'automations', label: t('chatList.filterAutomations', undefined, 'Automations'), count: filterCounts.automations },
    { id: 'attention', label: t('chatList.filterAttention', undefined, 'Needs attention'), count: filterCounts.attention },
  ];
  const activeFilterItem = filterItems.find((item) => item.id === filter) ?? filterItems[0]!;
  const hasAttention = filterCounts.attention > 0;

  const navButton: React.CSSProperties = {
    color: token.colorText,
  };
  const showSkeleton = Boolean(isLoading) && !rawSessions.length;

  return (
    <nav aria-label={t('chatList.ariaLabel', undefined, 'Agent chats')} className={styles.nav}>
      {holder}
      <div className={styles.topControls}>
        <UIButton className={styles.navButton} style={navButton} variant="text" icon={<UIIcon name="PlusOutlined" />} onClick={onNew}>
          {t('chatList.newChat', undefined, 'New chat')}
        </UIButton>
        <div className={styles.searchRow}>
          <UIInput
            className={styles.searchInput}
            placeholder={t('chatList.searchPlaceholder', undefined, 'Search chats')}
            aria-label={t('chatList.searchPlaceholder', undefined, 'Search chats')}
            value={search}
            onChange={setSearch}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && search) {
                event.preventDefault();
                event.stopPropagation();
                setSearch('');
              }
            }}
            prefix={<UIIcon name="SearchOutlined" style={{ color: token.colorTextTertiary }} />}
            allowClear
          />
          {!archived && (
            <UIDropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                selectedKeys: [filter],
                onClick: ({ key }) => setFilter(String(key) as HubFilter),
                items: filterItems.map((item) => ({
                  key: item.id,
                  label: (
                    <span className={styles.filterMenuItem}>
                      <span>{item.label}</span>
                      <span className={styles.filterMenuCount}>{item.count}</span>
                    </span>
                  ),
                })),
              }}
            >
              <UITooltip title={filter === 'all' ? t('chatList.filtersAria', undefined, 'Session filters') : activeFilterItem.label}>
                <UIButton
                  variant={filter === 'all' ? 'text' : 'default'}
                  className={styles.filterTrigger}
                  aria-label={t('chatList.filtersAria', undefined, 'Session filters')}
                  icon={<UIIcon name="FilterOutlined" size="sm" />}
                >
                  {hasAttention && filter === 'all' && <span className={styles.filterAttentionDot} aria-hidden="true" />}
                </UIButton>
              </UITooltip>
            </UIDropdown>
          )}
        </div>
        {!archived && filter !== 'all' && (
          <div className={styles.activeFilterRow}>
            <UITag
              variant={filter === 'attention' ? 'warning' : 'default'}
              closable
              className={styles.activeFilterTag}
              onClose={(e) => {
                e.preventDefault();
                setFilter('all');
              }}
            >
              {activeFilterItem.label}
            </UITag>
          </div>
        )}
      </div>

      <div className={styles.listScroll}>
        {isError && rawSessions.length > 0 && (
          <div className={styles.degradedBanner} role="status">
            <UITypographyText type="secondary" className={styles.degradedText}>
              {t('chatList.refreshError', undefined, 'Could not refresh chats')}
            </UITypographyText>
            <UIButton size="small" variant="link" onClick={() => void refetch()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          </div>
        )}
        {showSkeleton && (
          <div className={styles.skeletonWrap} aria-label={t('chatList.loading', undefined, 'Loading chats…')}>
            <UISkeleton active lines={5} />
          </div>
        )}
        {isError && !rawSessions.length && (
          <div className={styles.emptyWrap}>
            <UIButton size="small" onClick={() => void refetch()}>{t('chatList.retry', undefined, 'Retry chats')}</UIButton>
          </div>
        )}
        {useServerSearch ? (
          <div className={styles.searchResults} aria-label={t('chatList.searchResultsAria', undefined, 'Search results')}>
            {searchQuery.isLoading && (
              <div className={styles.skeletonWrap} aria-label={t('chatList.searching', undefined, 'Searching chats…')}>
                <UISkeleton active lines={3} />
              </div>
            )}
            {searchQuery.isError && (
              <div className={styles.emptyWrap}>
                <UITypographyText type="secondary">
                  {t('chatList.searchError', undefined, 'Search failed')}
                </UITypographyText>
                <UIButton size="small" variant="link" onClick={() => void searchQuery.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              </div>
            )}
            {!searchQuery.isLoading && !searchQuery.isError && !visibleSearchMatches.length && (
              <div className={styles.emptyWrap}>
                <UITypographyText type="secondary">
                  {t('chatList.emptySearch', undefined, 'No chats match your search')}
                </UITypographyText>
                <UIButton size="small" variant="link" onClick={() => setSearch('')}>
                  {t('chatList.clearSearch', undefined, 'Clear search')}
                </UIButton>
              </div>
            )}
            {!searchQuery.isLoading && !searchQuery.isError && visibleSearchMatches.map((match) => {
              const title = match.name || match.task || t('chatList.untitled', undefined, 'Untitled');
              const isSelected = !settingsSelected && selected === match.sessionId;
              const matchFieldLabel = match.matchField === 'title'
                ? t('chatList.matchTitle', undefined, 'Title')
                : match.matchField === 'task'
                  ? t('chatList.matchTask', undefined, 'Task')
                  : t('chatList.matchMessage', undefined, 'Message');
              return (
                <button
                  key={`${match.sessionId}:${match.turnId ?? match.matchField}`}
                  type="button"
                  className={styles.searchResultItem}
                  style={{
                    background: isSelected ? token.colorFillSecondary : undefined,
                  }}
                  onClick={() => onSelect(match.sessionId)}
                >
                  <div className={styles.searchResultHead}>
                    <span className={styles.searchResultTitle}>{title}</span>
                    <span className={styles.searchResultField}>{matchFieldLabel}</span>
                  </div>
                  <div className={styles.searchResultSnippet}>
                    {renderHighlightedSnippet(match.matchSnippet, debouncedSearch)}
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
        <>
        {!showSkeleton && !(isError && !rawSessions.length) && !chats.length && (
          <div className={styles.emptyWrap}>
            <UITypographyText type="secondary">
              {search.trim()
                ? t('chatList.emptySearch', undefined, 'No chats match your search')
                : t('chatList.empty', undefined, 'No chats found')}
            </UITypographyText>
            {search.trim() && (
              <UIButton size="small" variant="link" onClick={() => setSearch('')}>
                {t('chatList.clearSearch', undefined, 'Clear search')}
              </UIButton>
            )}
          </div>
        )}
        {groups.filter(group => group.chats.length > 0).map((group, groupIndex) => (
          <section key={group.key} className={groupIndex ? styles.groupSection : undefined} aria-label={group.name}>
            <div className={styles.groupLabel} style={{ color: token.colorTextTertiary }}>{group.name}</div>
            {group.chats.map(chat => {
              const label = chat.name || chat.task || t('chatList.untitled', undefined, 'Untitled');
              const isSelected = !settingsSelected && selected === chat.id;
              const isUnread = Boolean(chat.unread && selected !== chat.id);
              const showStatusDot = Boolean(
                chat.waitingApproval
                || chat.runStatus === 'running'
                || chat.runStatus === 'stopping'
                || chat.runStatus === 'failed'
                || chat.runStatus === 'interrupted',
              );
              const statusKey = chat.waitingApproval ? 'waitingApproval' : chat.runStatus;
              const statusLabel = statusKey ? t(`chatList.status.${statusKey}`, undefined, statusKey) : '';
              const statusColor = (chat.runStatus === 'failed' || chat.runStatus === 'interrupted')
                ? token.colorError
                : chat.waitingApproval
                  ? token.colorWarning
                  : token.colorPrimary;
              const originKind = chat.origin?.kind && chat.origin.kind !== 'studio' ? chat.origin.kind : null;
              const diffText = formatDiffStats(chat.diffStats);
              const canDelete = !isAutomation(chat);

              return (
                <div
                  key={chat.id}
                  onMouseEnter={() => setHovered(chat.id)}
                  onMouseLeave={() => setHovered(null)}
                  className={styles.chatRow}
                  style={{
                    height: renaming === chat.id ? 'auto' : 32,
                    background: isSelected ? token.colorFillSecondary : hovered === chat.id ? token.colorFillTertiary : 'transparent',
                  }}
                >
                  {renaming === chat.id ? (
                    <div className={styles.renameRow}>
                      <UIInput
                        aria-label={t('chatList.chatNameAria', undefined, 'Chat name')}
                        value={name}
                        autoFocus
                        onChange={(val) => { setName(val); if (renameError) { setRenameError(''); } }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            commitRename(chat.id);
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            event.stopPropagation();
                            setRenaming(null);
                            setRenameError('');
                          }
                        }}
                      />
                      {renameError && (
                        <UITypographyText type="danger" role="alert" className={styles.renameError}>
                          {renameError}
                        </UITypographyText>
                      )}
                      <div className={styles.renameActions}>
                        <UIButton
                          size="small"
                          aria-label={t('chatList.saveNameAria', undefined, 'Save name')}
                          disabled={!name.trim()}
                          onClick={() => commitRename(chat.id)}
                        >
                          {t('common.save', undefined, 'Save')}
                        </UIButton>
                        <UIButton size="small" variant="text" onClick={() => { setRenaming(null); setRenameError(''); }}>
                          {t('common.cancel', undefined, 'Cancel')}
                        </UIButton>
                      </div>
                    </div>
                  ) : (
                    <>
                      <UIButton
                        variant="text"
                        aria-label={label}
                        aria-current={isSelected ? 'page' : undefined}
                        className={styles.chatButton}
                        style={{
                          color: isSelected ? token.colorText : token.colorTextSecondary,
                          fontWeight: isUnread ? 600 : isSelected ? 500 : 400,
                        }}
                        onClick={() => onSelect(chat.id)}
                      >
                        <span title={label} className={styles.chatLabel}>{label}</span>
                      </UIButton>
                      {originKind && (
                        <span className={styles.originBadge} style={{ color: token.colorTextTertiary, borderColor: token.colorBorderSecondary }}>
                          {t(`chatList.origin.${originKind}`, undefined, originKind)}
                        </span>
                      )}
                      {diffText && (
                        <span className={styles.diffStats} style={{ color: token.colorTextTertiary }}>
                          {diffText}
                        </span>
                      )}
                      {isUnread && (
                        <>
                          <span className={styles.srOnly}>{t('chatList.unread', undefined, 'Unread')}</span>
                          <span
                            aria-hidden="true"
                            className={styles.unreadDot}
                            style={{ background: token.colorPrimary }}
                          />
                        </>
                      )}
                      {!isUnread && showStatusDot && (
                        <span
                          title={statusLabel}
                          aria-label={statusLabel}
                          role="status"
                          className={styles.statusDot}
                          style={{ background: statusColor }}
                        />
                      )}
                      <UIDropdown trigger={['click']} menu={{
                        items: [
                          { key: 'pin', icon: <UIIcon name="StarOutlined" />, label: chat.pinned ? t('chatList.unpin', undefined, 'Unpin chat') : t('chatList.pin', undefined, 'Pin chat'), onClick: () => void change(chat.id, { pinned: !chat.pinned }) },
                          { key: 'rename', icon: <UIIcon name="EditOutlined" />, label: t('chatList.rename', undefined, 'Rename chat'), onClick: () => { setRenaming(chat.id); setName(label); setRenameError(''); } },
                          { key: 'archive', icon: <UIIcon name="FolderOutlined" />, label: chat.archived ? t('chatList.restore', undefined, 'Restore chat') : t('chatList.archive', undefined, 'Archive chat'), onClick: () => void change(chat.id, { archived: !chat.archived }) },
                          ...(canDelete ? [{
                            key: 'delete',
                            danger: true,
                            icon: <UIIcon name="DeleteOutlined" />,
                            label: t('chatList.delete', undefined, 'Delete chat'),
                            onClick: () => setConfirmDelete(chat),
                          }] : []),
                        ],
                      }}>
                        <UIButton
                          variant="text"
                          aria-label={t('chatList.actionsAria', { label }, `Chat actions for ${label}`)}
                          icon={<UIIcon name="MoreOutlined" />}
                          className={styles.actionsButton}
                          style={{ color: token.colorTextTertiary }}
                        />
                      </UIDropdown>
                    </>
                  )}
                </div>
              );
            })}
          </section>
        ))}
        </>
        )}
      </div>

      <div className={styles.footer} style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, background: token.colorBgContainer }}>
        <UIButton className={styles.navButton} style={navButton} variant="text" icon={<UIIcon name="FolderOutlined" />} onClick={() => setArchived(value => !value)}>
          {archived ? t('chatList.activeChats', undefined, 'Active chats') : t('chatList.archivedChats', undefined, 'Archived chats')}
        </UIButton>
        <UIButton
          className={styles.navButton}
          style={{ ...navButton, background: settingsSelected ? token.colorFillSecondary : undefined }}
          aria-current={settingsSelected ? 'page' : undefined}
          variant="text"
          icon={<UIIcon name="SettingOutlined" />}
          onClick={onSettings}
        >
          {t('chatList.settings', undefined, 'Agent settings')}
        </UIButton>
      </div>

      <UIModal
        open={Boolean(confirmDelete)}
        title={t('chatList.deleteConfirmTitle', undefined, 'Delete chat?')}
        onCancel={() => setConfirmDelete(null)}
        footer={
          <div className={styles.confirmFooter}>
            <UIButton size="small" onClick={() => setConfirmDelete(null)}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              size="small"
              variant="primary"
              danger
              loading={deleteSession.isLoading}
              onClick={() => void handleConfirmDelete()}
            >
              {t('common.delete', undefined, 'Delete')}
            </UIButton>
          </div>
        }
      >
        <UITypographyText type="secondary">
          {t(
            'chatList.deleteConfirmBody',
            { label: confirmDelete?.name || confirmDelete?.task || t('chatList.untitled', undefined, 'Untitled') },
            'This permanently removes the chat, its draft, and thread profile state.',
          )}
        </UITypographyText>
      </UIModal>
    </nav>
  );
}
