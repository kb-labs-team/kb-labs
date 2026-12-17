import { describe, expect, it } from 'vitest';
import { draftKey, filterChats, attachmentKind } from '../../src/studio/chat-workspace';

describe('chat workspace', () => {
  // case: S-364.1, S-364.5, S-364.7
  it('isolates drafts by project and session', () => {
    expect(draftKey('a', 'one')).not.toBe(draftKey('b', 'one'));
    expect(draftKey('a', 'one')).not.toBe(draftKey('a', 'two'));
  });
  // case: S-364.2
  it('filters archive and search while keeping pinned chats first', () => {
    const chats = [
      { name: 'Alpha', pinned: false, archived: false },
      { name: 'Beta', pinned: true, archived: false },
      { name: 'Archive', pinned: false, archived: true },
    ];
    expect(filterChats(chats, '', false).map(c => c.name)).toEqual(['Beta', 'Alpha']);
    expect(filterChats(chats, 'arch', true).map(c => c.name)).toEqual(['Archive']);
  });
  // case: S-364.5
  it('identifies supported text and preview-only images', () => {
    expect(attachmentKind('text/plain')).toBe('text');
    expect(attachmentKind('image/png')).toBe('image');
    expect(attachmentKind('application/octet-stream')).toBe('unsupported');
  });
});
