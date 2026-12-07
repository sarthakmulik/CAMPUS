import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { extractChatSharedContent } from './chatSharedExtract'
import {
  CHAT_THEMES,
  CHAT_WALLPAPERS,
  normalizeNickname,
  normalizeThemeId,
  normalizeWallpaperId,
  resolvePresetWallpaperUrl,
} from './chatCustomPrefs'
import type { ChatMessage } from './db'

function msg(partial: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    conversationId: 'c1',
    senderId: 'peer-1',
    senderName: 'Test 3',
    senderUsername: 'test3',
    senderAvatarUrl: null,
    body: '',
    createdAt: '2026-12-06T12:00:00Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    parentAuthorName: null,
    parentExcerpt: null,
    attachments: [],
    reactions: {},
    pinnedAt: null,
    replyCount: 0,
    isSystem: false,
    sharedKind: null,
    sharedId: null,
    sharedTitle: null,
    sharedSubtitle: null,
    sharedAuthor: null,
    sharedImage: null,
    sharedSlug: null,
    sharedAvailable: true,
    seenAt: null,
    seenCount: 0,
    ...partial,
  }
}

test('extractChatSharedContent segregates media, reels, shared cards, links, and files while hiding view-once & unsent rows', () => {
  const rows: ChatMessage[] = [
    msg({ id: 'm1', senderId: 'peer-1', body: 'Check https://campus.app/events?id=1 and www.google.com.' }),
    msg({
      id: 'm2',
      senderId: 'me-1',
      attachments: [
        { path: 'a.jpg', mime: 'image/jpeg', name: 'pic.jpg', size: 100 },
        { path: 'vo.jpg', mime: 'image/jpeg', name: 'secret.jpg', size: 100, viewOnce: true },
        { path: 'doc.pdf', mime: 'application/pdf', name: 'syllabus.pdf', size: 200 },
      ],
    }),
    msg({ id: 'm3', senderId: 'peer-1', sharedKind: 'reel', sharedId: 'r1', sharedTitle: 'Campus Fest Reel' }),
    msg({ id: 'm4', senderId: 'peer-1', sharedKind: 'post', sharedId: 'p1', sharedTitle: 'Notice' }),
    msg({ id: 'm5', senderId: 'peer-1', deletedAt: '2026-12-06T12:05:00Z', body: 'https://deleted.example.com' }),
    msg({ id: 'm6', senderId: 'peer-1', body: 'javascript:alert(1)' }),
  ]

  const all = extractChatSharedContent(rows, 'me-1', 'all')
  assert.equal(all.media.length, 1)
  assert.equal(all.media[0].attachment.name, 'pic.jpg')
  assert.equal(all.files.length, 1)
  assert.equal(all.files[0].attachment.name, 'syllabus.pdf')
  assert.equal(all.reels.length, 1)
  assert.equal(all.reels[0].id, 'm3')
  assert.equal(all.shared.length, 1)
  assert.equal(all.shared[0].id, 'm4')
  assert.equal(all.links.length, 2)
  assert.equal(all.links[0].host, 'campus.app')
  assert.equal(all.links[1].url, 'https://www.google.com/')

  // Filter strictly to what the peer sent ("what that user sent")
  const peerOnly = extractChatSharedContent(rows, 'me-1', 'peer')
  assert.equal(peerOnly.media.length, 0)
  assert.equal(peerOnly.files.length, 0)
  assert.equal(peerOnly.reels.length, 1)
  assert.equal(peerOnly.links.length, 2)
})

test('chatCustomPrefs normalizes themes, wallpapers, nicknames, and resolves preset artwork', () => {
  assert.equal(normalizeThemeId('sunset'), 'sunset')
  assert.equal(normalizeThemeId('invalid'), 'default')
  assert.equal(normalizeWallpaperId('tokyo'), 'tokyo')
  assert.equal(normalizeWallpaperId('unknown'), 'none')
  assert.equal(normalizeNickname('  Bestie  '), 'Bestie')
  assert.equal(normalizeNickname('x'.repeat(50)).length, 36)
  assert.equal(resolvePresetWallpaperUrl('aurora'), '/chat-bgs/aurora.webp')
  assert.equal(resolvePresetWallpaperUrl('none'), null)
  assert.equal(resolvePresetWallpaperUrl('custom'), null)
  assert.equal(CHAT_THEMES.length, 6)
  assert.equal(CHAT_WALLPAPERS.length, 6)
})

test('0101 migration enforces membership, theme/wallpaper constraints, realtime sync, system notices, and DB nicknames', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0101_chat_themes_and_nicknames.sql'),
    'utf8',
  )
  assert.match(sql, /add column if not exists chat_theme text/i)
  assert.match(sql, /add column if not exists chat_wallpaper text/i)
  assert.match(sql, /add column if not exists chat_wallpaper_path text/i)
  assert.match(sql, /add column if not exists peer_nickname text/i)
  assert.match(sql, /alter table public\.conversations replica identity full/i)
  assert.match(sql, /alter publication supabase_realtime add table public\.conversations/i)
  assert.match(sql, /create or replace function public\.set_conversation_appearance\(/i)
  assert.match(sql, /create or replace function public\.set_conversation_nickname\(/i)
  assert.match(sql, /is_conversation_member\(p_conversation\)/i)
  assert.match(sql, /insert into public\.chat_messages\s*\(\s*conversation_id,\s*sender_id,\s*is_system,\s*body\s*\)/i)
  assert.match(sql, /grant execute on function public\.set_conversation_appearance.*to authenticated/i)
  assert.match(sql, /grant execute on function public\.set_conversation_nickname.*to authenticated/i)

  const sysSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0102_chat_message_is_system.sql'),
    'utf8',
  )
  assert.match(sysSql, /alter type public\.chat_message_shape add attribute is_system boolean cascade/i)
  assert.match(sysSql, /create or replace function public\.chat_all\(/i)
  assert.match(sysSql, /create or replace function public\.chat_page\(/i)
  assert.match(sysSql, /coalesce\(msg\.is_system, false\)/i)
})
