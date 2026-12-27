import React, { useEffect, useRef, useState } from 'react';
import { UIButton, UIDropdown, UIIcon, UIInput, UITypographyText, useData, useMutateData, usePluginI18n, useUIMessage, useUITheme } from '@kb-labs/sdk/studio';
import type { AgentSessionInfo } from '../../contracts/index.js';
import { filterChats } from '../chat-workspace';
import styles from './ChatList.module.css';

type Chat = AgentSessionInfo & { pinned?: boolean; archived?: boolean; unread?: boolean; runStatus?: string };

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
  const [archived, setArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const markingRead = useRef<string | null>(null);
  const { data, isLoading, isError, refetch } = useData<{ sessions: Chat[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { pollingMs: 15000 });
  const organize = useMutateData<{ id: string; changes: { name?: string; pinned?: boolean; archived?: boolean } }, { session: Chat }>(
    input => `/v1/plugins/agents/sessions/${input.id}/organization`, {
      method: 'PATCH', mapBody: input => input.changes,
    });
  const read = useMutateData<{ id: string }, { session: Chat }>(input => `/v1/plugins/agents/sessions/${input.id}/read`, 'POST');

  const change = async (id: string, changes: { name?: string; pinned?: boolean; archived?: boolean }) => {
    try {
      await organize.mutateAsync({ id, changes });
      setRenaming(null);
      if (changes.archived && selected === id) { onNew(); }
      await refetch();
    } catch (error) { messageApi.error(error instanceof Error ? error.message : t('chatList.updateError', undefined, 'Could not update chat')); }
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

  const select = (chat: Chat) => { onSelect(chat.id); };
  const chats = filterChats(data?.sessions ?? [], search, archived);
  const groups = archived ? [{ name: t('chatList.groupArchived', undefined, 'Archived'), chats }] : [
    { name: t('chatList.groupPinned', undefined, 'Pinned'), chats: chats.filter(chat => chat.pinned) },
    { name: t('chatList.groupRecent', undefined, 'Recent'), chats: chats.filter(chat => !chat.pinned) },
  ];
  const navButton: React.CSSProperties = {
    color: token.colorText,
  };
  return (
    <nav aria-label={t('chatList.ariaLabel', undefined, 'Agent chats')} className={styles.nav}>
      {holder}
      <div className={styles.topControls}>
        <UIButton className={styles.navButton} style={navButton} variant="text" icon={<UIIcon name="PlusOutlined" />} onClick={onNew}>{t('chatList.newChat', undefined, 'New chat')}</UIButton>
        <UIInput placeholder={t('chatList.searchPlaceholder', undefined, 'Search chats')} aria-label={t('chatList.searchPlaceholder', undefined, 'Search chats')} value={search} onChange={setSearch}
          prefix={<UIIcon name="SearchOutlined" style={{ color: token.colorTextTertiary }} />} allowClear />
      </div>
      <div className={styles.listScroll}>
      {isLoading && <UITypographyText type="secondary">{t('chatList.loading', undefined, 'Loading chats…')}</UITypographyText>}
      {isError && <UIButton onClick={() => void refetch()}>{t('chatList.retry', undefined, 'Retry chats')}</UIButton>}
      {!isLoading && !isError && !chats.length && <UITypographyText type="secondary">{t('chatList.empty', undefined, 'No chats found')}</UITypographyText>}
      {groups.filter(group => group.chats.length > 0).map((group, groupIndex) => <section key={group.name} className={groupIndex ? styles.groupSection : undefined} aria-label={group.name}>
        <div className={styles.groupLabel} style={{ color: token.colorTextTertiary }}>{group.name}</div>
        {group.chats.map(chat => {
        const label = chat.name || chat.task || t('chatList.untitled', undefined, 'Untitled');
        const statusLabel = chat.runStatus ? t(`chatList.status.${chat.runStatus}`, undefined, chat.runStatus) : '';
        return (
          <div key={chat.id} onMouseEnter={() => setHovered(chat.id)} onMouseLeave={() => setHovered(null)}
            className={styles.chatRow}
            style={{ height: renaming === chat.id ? 'auto' : 32,
              background: !settingsSelected && selected === chat.id ? token.colorFillSecondary : hovered === chat.id ? token.colorFillTertiary : 'transparent' }}>
            {renaming === chat.id ? (
              <div className={styles.renameRow}>
                <UIInput aria-label={t('chatList.chatNameAria', undefined, 'Chat name')} value={name} onChange={setName} />
                <UIButton size="small" aria-label={t('chatList.saveNameAria', undefined, 'Save name')} disabled={!name.trim()} onClick={() => void change(chat.id, { name: name.trim() })}>{t('common.save', undefined, 'Save')}</UIButton>
                <UIButton size="small" variant="text" onClick={() => setRenaming(null)}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
              </div>
            ) : (
              <>
                <UIButton variant="text" aria-label={label} aria-current={!settingsSelected && selected === chat.id ? 'page' : undefined}
                  className={styles.chatButton}
                  style={{
                    color: !settingsSelected && selected === chat.id ? token.colorText : token.colorTextSecondary,
                    fontWeight: !settingsSelected && selected === chat.id ? 500 : 400 }}
                  onClick={() => select(chat)}><span title={label} className={styles.chatLabel}>{label}</span></UIButton>
                {chat.unread && selected !== chat.id && <span title={t('chatList.unread', undefined, 'Unread')} className={styles.unreadLabel} style={{ color: token.colorTextTertiary }}>{t('chatList.unread', undefined, 'Unread')}</span>}
                {chat.runStatus && <span title={statusLabel} aria-label={statusLabel} role="status" className={styles.statusDot}
                  style={{ background: chat.runStatus === 'running' ? token.colorPrimary : chat.runStatus === 'failed' ? token.colorError : token.colorTextTertiary }} />}
                <UIDropdown trigger={['click']} menu={{ items: [
                  { key: 'pin', icon: <UIIcon name="StarOutlined" />, label: chat.pinned ? t('chatList.unpin', undefined, 'Unpin chat') : t('chatList.pin', undefined, 'Pin chat'), onClick: () => void change(chat.id, { pinned: !chat.pinned }) },
                  { key: 'rename', icon: <UIIcon name="EditOutlined" />, label: t('chatList.rename', undefined, 'Rename chat'), onClick: () => { setRenaming(chat.id); setName(label); } },
                  { key: 'archive', icon: <UIIcon name="FolderOutlined" />, label: chat.archived ? t('chatList.restore', undefined, 'Restore chat') : t('chatList.archive', undefined, 'Archive chat'), onClick: () => void change(chat.id, { archived: !chat.archived }) },
                ] }}>
                  <UIButton variant="text" aria-label={t('chatList.actionsAria', { label }, `Chat actions for ${label}`)} icon={<UIIcon name="MoreOutlined" />}
                    className={styles.actionsButton}
                    style={{ color: token.colorTextTertiary }} />
                </UIDropdown>
              </>
            )}
          </div>
        );
      })}</section>)}
      </div>
      <div className={styles.footer} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
        <UIButton className={styles.navButton} style={navButton} variant="text" icon={<UIIcon name="FolderOutlined" />} onClick={() => setArchived(value => !value)}>
          {archived ? t('chatList.activeChats', undefined, 'Active chats') : t('chatList.archivedChats', undefined, 'Archived chats')}
        </UIButton>
        <UIButton className={styles.navButton} style={{ ...navButton, background: settingsSelected ? token.colorFillSecondary : undefined }}
          aria-current={settingsSelected ? 'page' : undefined} variant="text" icon={<UIIcon name="SettingOutlined" />} onClick={onSettings}>{t('chatList.settings', undefined, 'Agent settings')}</UIButton>
      </div>
    </nav>
  );
}
