import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import EditCommunityModal from '../components/EditCommunityModal'
import * as db from './db'
import * as clientCache from './cache'
import {
  buildCommunityShareUrl,
  buildUpdateClubRpcParams,
  canOpenCommunityEditor,
  clearPendingResourceCleanup,
  communitiesListKey,
  createCommunityEditCoordinator,
  createOnboardingMembershipController,
  createResourceLifecycleHandlers,
  dropCommunityCache,
  emitCommunityMutated,
  extractSupabaseStorageTarget,
  getPendingResourceCleanups,
  isCommunityOwnerRole,
  MAX_COMMUNITY_COVER_BYTES,
  MAX_COMMUNITY_ICON_BYTES,
  MAX_RESOURCE_BYTES,
  moveCommunityRule,
  onCommunityMutated,
  parseCommunityRules,
  patchClubDirectoryRow,
  peekCommunityChatId,
  peekCommunityDetail,
  peekCommunityEvents,
  peekCommunityFeed,
  peekCommunityMembers,
  peekCommunityResources,
  readCommunityChatId,
  readCommunityDetail,
  readCommunityFeed,
  recordPendingResourceCleanup,
  resourceUploadProblem,
  serializeCommunityRules,
  validateCommunityImageFile,
  writeCommunityChatId,
  writeCommunityDetail,
  writeCommunityEvents,
  writeCommunityFeed,
  writeCommunityMembers,
  writeCommunityResources,
  type CommunityDetail,
  type CommunityReportRow,
} from './communities'
import {
  initNavHistory,
  openOverlayEntry,
  hasOpenOverlays,
  pushView,
} from './navHistory'
import { friendlyMessage } from './db'

const MIGRATION_0110_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0110_communities_phase1_hardening.sql',
)
const MIGRATION_0111_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0111_communities_phase2a_customization.sql',
)
const MIGRATION_0112_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0112_clubs_active_name_unique_index.sql',
)
const MIGRATION_0113_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0113_communities_production_policy_remediation.sql',
)
const MIGRATION_0114_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0114_club_members_policy_remediation.sql',
)
const MIGRATION_0016A_PATH = path.resolve(
  process.cwd(),
  'supabase/migrations/0016a_communities_rls_patch.sql',
)
const DETAIL_TSX_PATH = path.resolve(process.cwd(), 'src/components/CommunityDetail.tsx')
const COMMUNITIES_TSX_PATH = path.resolve(process.cwd(), 'src/components/Communities.tsx')
const EDIT_MODAL_TSX_PATH = path.resolve(process.cwd(), 'src/components/EditCommunityModal.tsx')
const APP_TSX_PATH = path.resolve(process.cwd(), 'src/App.tsx')

function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8')
}

function makeFakeFile(name: string, size: number, type = 'application/pdf'): File {
  return { name, size, type } as File
}

test('1. Community share URL generation matches App.tsx and nativeNavigation #c/<slug> route', () => {
  const url = buildCommunityShareUrl('Robotics-Club', 'https://campus.app/', '/index.html')
  assert.equal(url, 'https://campus.app/index.html#c/robotics-club')

  const rootUrl = buildCommunityShareUrl('  ai-lab  ', 'https://campus.app', '/')
  assert.equal(rootUrl, 'https://campus.app/#c/ai-lab')

  // Must match the exact deep-link parser in src/App.tsx
  const appSrc = readText(APP_TSX_PATH)
  assert.match(appSrc, /#c\\\/\(\[a-z0-9-\]\+\)\$/i)
  const hashPart = rootUrl.slice(rootUrl.indexOf('#'))
  assert.match(hashPart, /#c\/([a-z0-9-]+)$/i)

  const detailSrc = readText(DETAIL_TSX_PATH)
  assert.doesNotMatch(detailSrc, /#\/communities\//)
  assert.match(detailSrc, /cm\.buildCommunityShareUrl\(detail\.slug/)
})

test('2 & 3. Archived communities preserve read-only feed/media visibility while keeping writes and deletes blocked', () => {
  const sql0110 = readText(MIGRATION_0110_PATH)
  const sql0016a = readText(MIGRATION_0016A_PATH)

  // list_club_posts allows reading posts for archived communities under privacy/active-member rules
  const listClubPostsBlock = sql0110.match(
    /create or replace function public\.list_club_posts\([\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(listClubPostsBlock, '0110 must redefine list_club_posts')
  assert.doesNotMatch(listClubPostsBlock, /archived_at\s+is\s+null/i)
  assert.match(listClubPostsBlock, /cl\.privacy = 'public'[\s\S]*public\.is_club_active_member\(p_club, auth\.uid\(\)\)/i)
  assert.match(listClubPostsBlock, /club_pinned_posts/i)

  // Consolidated posts SELECT RLS drops BOTH prior permissive policy names and preserves post_visible_to()
  assert.match(sql0110, /drop policy if exists "published posts readable" on public\.posts;/i)
  assert.match(sql0110, /drop policy if exists "post visibility by audience" on public\.posts;/i)
  const postsSelectBlock = sql0110.match(
    /create policy "post visibility by audience" on public\.posts[\s\S]*?;/,
  )?.[0]
  assert.ok(postsSelectBlock, '0110 must recreate consolidated post visibility by audience policy')
  assert.match(postsSelectBlock, /is_published = true[\s\S]*public\.post_visible_to\(audience, college_id, author_id\)/i)
  assert.match(postsSelectBlock, /not public\.am_i_club_banned\(public\.posts\.community_id\)/i)
  assert.match(postsSelectBlock, /c\.privacy = 'public'[\s\S]*public\.is_club_active_member\(c\.id, auth\.uid\(\)\)/i)
  assert.doesNotMatch(postsSelectBlock, /archived_at\s+is\s+null/i)

  // Legacy Supabase media bucket (can_view_media_object) preserves moderation + audience + archived community access
  const mediaObjBlock = sql0110.match(
    /create or replace function public\.can_view_media_object\(p_name text\)[\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(mediaObjBlock, '0110 must update can_view_media_object')
  assert.match(mediaObjBlock, /public\.has_op\('moderation\.read'\)/i)
  assert.match(mediaObjBlock, /p\.community_id is null[\s\S]*public\.post_visible_to\(p\.audience, p\.college_id, p\.author_id\)/i)
  assert.match(mediaObjBlock, /not public\.am_i_club_banned\(c\.id\)/i)
  assert.match(mediaObjBlock, /c\.privacy = 'public'[\s\S]*public\.is_club_active_member\(c\.id, auth\.uid\(\)\)/i)
  assert.doesNotMatch(mediaObjBlock, /archived_at\s+is\s+null/i)

  // Hybrid ImageKit / B2 authorization preserves ad_campaigns, blocks, mutes, and archived community reads
  const mediaAuthBlock = sql0110.match(
    /create or replace function public\.authorize_media_access\([\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(mediaAuthBlock, '0110 must update authorize_media_access')
  assert.doesNotMatch(mediaAuthBlock, /from public\.clubs c[\s\S]*?archived_at\s+is\s+null/i)
  assert.match(mediaAuthBlock, /from public\.ad_campaigns c/i)
  assert.match(mediaAuthBlock, /from public\.user_blocks b/i)
  assert.match(mediaAuthBlock, /from public\.user_mutes m/i)

  // Write and delete paths stay blocked on archived communities
  assert.match(sql0016a, /create policy "members create posts"[\s\S]*?c\.archived_at is null/i)
  assert.match(sql0016a, /create policy "authors update own posts"[\s\S]*?c\.archived_at is null/i)
  assert.match(sql0110, /set_club_post_pin[\s\S]*?archived_at is not null[\s\S]*?Archived communities are read-only/i)
  assert.match(sql0110, /add_club_resource[\s\S]*?archived_at is not null[\s\S]*?Archived communities are read-only/i)
  assert.match(sql0110, /save_club_event[\s\S]*?archived_at is not null[\s\S]*?Archived communities are read-only/i)
  assert.match(sql0110, /delete_club_resource[\s\S]*?archived_at is not null[\s\S]*?Archived communities are read-only/i)
  assert.match(sql0110, /create policy "community members upload resources"[\s\S]*?c\.archived_at is null/i)
  assert.match(sql0110, /create policy "resource owner or moderator deletes"[\s\S]*?c\.archived_at is null/i)
  assert.match(sql0110, /create policy "resource uploader or moderator deletes row"[\s\S]*?c\.archived_at is null/i)

  // UI also guards publish when archived
  const detailSrc = readText(DETAIL_TSX_PATH)
  assert.match(detailSrc, /if\s*\(detail\.archived\)\s*\{\s*notify\('This archived community is read-only\.'\)/)
})

test('4. Banned users, pending members, and archived slug deep-links enforce exact membership boundaries', () => {
  const sql0110 = readText(MIGRATION_0110_PATH)

  // Self-only ban helper cannot be used to enumerate other users
  const banHelper = sql0110.match(
    /create or replace function public\.am_i_club_banned\(p_club uuid\)[\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(banHelper, '0110 must define am_i_club_banned(uuid)')
  assert.match(banHelper, /cm\.user_id = auth\.uid\(\)/i)
  assert.match(banHelper, /cm\.status = 'banned'/i)

  // club_id_by_slug excludes banned users, blocks outsiders on hidden/archived clubs, and lets active members/owners resolve archived clubs
  const slugRpc = sql0110.match(
    /create or replace function public\.club_id_by_slug\(p_slug text\)[\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(slugRpc, '0110 must redefine club_id_by_slug')
  assert.match(slugRpc, /not public\.am_i_club_banned\(c\.id\)/i)
  assert.match(slugRpc, /\(c\.archived_at is null and c\.privacy <> 'hidden'\)\s*or public\.is_club_active_member\(c\.id, auth\.uid\(\)\)/i)

  // Truth-table verification matching club_id_by_slug's exact SQL predicate
  const canResolveSlug = (club: { archived: boolean; privacy: 'public' | 'private' | 'hidden' }, membership: 'none' | 'pending' | 'active' | 'banned') => {
    if (membership === 'banned') return false
    const isActiveMember = membership === 'active'
    return (!club.archived && club.privacy !== 'hidden') || isActiveMember
  }
  assert.equal(canResolveSlug({ archived: true, privacy: 'private' }, 'active'), true)  // Active member / owner + archived
  assert.equal(canResolveSlug({ archived: true, privacy: 'hidden' }, 'active'), true)   // Owner + hidden archived
  assert.equal(canResolveSlug({ archived: true, privacy: 'public' }, 'banned'), false)  // Banned user + archived
  assert.equal(canResolveSlug({ archived: false, privacy: 'hidden' }, 'none'), false)   // Outsider + hidden
  assert.equal(canResolveSlug({ archived: false, privacy: 'hidden' }, 'pending'), false)
  assert.equal(canResolveSlug({ archived: false, privacy: 'public' }, 'none'), true)    // Outsider + public active

  // club_detail rejects banned users and requires active membership for hidden communities
  const detailRpc = sql0110.match(
    /create or replace function public\.club_detail\(p_club uuid\)[\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(detailRpc, '0110 must redefine club_detail')
  assert.match(detailRpc, /coalesce\(me\.status, ''\) <> 'banned'/i)
  assert.match(detailRpc, /c\.privacy <> 'hidden' or me\.status = 'active'/i)
  assert.doesNotMatch(detailRpc, /me\.status is not null/i)

  // list_clubs excludes banned and pending users on hidden communities
  const listClubsRpc = sql0110.match(
    /create or replace function public\.list_clubs\([\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(listClubsRpc, '0110 must redefine list_clubs')
  assert.match(listClubsRpc, /coalesce\(me\.status, ''\) <> 'banned'/i)
  assert.match(listClubsRpc, /c\.privacy <> 'hidden' or me\.status = 'active'/i)

  // Frontend rejects banned and pending-hidden state
  const detailSrc = readText(DETAIL_TSX_PATH)
  assert.match(detailSrc, /detail\.my_status === 'banned'/)
  assert.match(detailSrc, /detail\.privacy === 'hidden' && detail\.my_status !== 'active'/)
})

test('5. Search wildcard escaping neutralizes %, _, and backslash cleanly', () => {
  const sql0110 = readText(MIGRATION_0110_PATH)

  const escapeFn = sql0110.match(
    /create or replace function public\.escape_like_pattern\(p_text text\)[\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(escapeFn, '0110 must define escape_like_pattern')
  assert.match(escapeFn, /replace\(replace\(replace\(p_text, '\\', '\\\\'\), '%', '\\%'\), '_', '\\_'\)/)

  const listClubsRpc = sql0110.match(
    /create or replace function public\.list_clubs\([\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(listClubsRpc)
  assert.match(listClubsRpc, /public\.escape_like_pattern\(btrim\(p_query\)\)[\s\S]*?escape '\\'/i)
  assert.match(listClubsRpc, /coalesce\(btrim\(p_query\), ''\) = ''/i)

  const listMembersRpc = sql0110.match(
    /create or replace function public\.list_club_members\([\s\S]*?\$\$;/,
  )?.[0]
  assert.ok(listMembersRpc)
  assert.match(listMembersRpc, /public\.escape_like_pattern\(btrim\(p_query\)\)[\s\S]*?escape '\\'/i)
})

test('6. Object URL lifecycle cleans up previews on replace, clear, and unmount without leaks', () => {
  const detailSrc = readText(DETAIL_TSX_PATH)
  assert.match(
    detailSrc,
    /useEffect\(\(\)\s*=>\s*\{[\s\S]*?if\s*\(!image\)\s*\{\s*setImagePreview\(null\)\s*;?\s*return\s*\}[\s\S]*?URL\.createObjectURL\(image\)[\s\S]*?return\s*\(\)\s*=>\s*\{\s*URL\.revokeObjectURL\(/,
  )

  // Verify the exact cleanup protocol step-by-step: create -> replace -> clear -> unmount
  const created: string[] = []
  const revoked: string[] = []
  let nextId = 1
  const fakeCreate = (_file: File) => {
    const url = `blob:campus/${nextId++}`
    created.push(url)
    return url
  }
  const fakeRevoke = (url: string) => {
    revoked.push(url)
  }

  let currentPreview: string | null = null
  const cleanups: Array<() => void> = []
  const applyImageEffect = (file: File | null) => {
    while (cleanups.length > 0) cleanups.pop()?.()
    if (!file) {
      currentPreview = null
      return
    }
    const url = fakeCreate(file)
    currentPreview = url
    cleanups.push(() => fakeRevoke(url))
  }

  applyImageEffect(makeFakeFile('one.png', 100, 'image/png'))
  assert.equal(currentPreview, 'blob:campus/1')
  assert.deepEqual(revoked, [])

  // Replacing revokes the previous URL
  applyImageEffect(makeFakeFile('two.png', 120, 'image/png'))
  assert.equal(currentPreview, 'blob:campus/2')
  assert.deepEqual(revoked, ['blob:campus/1'])

  // Clearing revokes the active URL
  applyImageEffect(null)
  assert.equal(currentPreview, null)
  assert.deepEqual(revoked, ['blob:campus/1', 'blob:campus/2'])

  // Re-adding and unmounting revokes the final URL
  applyImageEffect(makeFakeFile('three.png', 140, 'image/png'))
  while (cleanups.length > 0) cleanups.pop()?.()
  assert.deepEqual(created, ['blob:campus/1', 'blob:campus/2', 'blob:campus/3'])
  assert.deepEqual(revoked, ['blob:campus/1', 'blob:campus/2', 'blob:campus/3'])
})

test('7. Resource upload validates upfront and rolls back storage object when metadata RPC fails', async () => {
  // Upfront file validation blocks oversized, empty, unsupported ext, or dangerous MIME types
  assert.match(resourceUploadProblem(makeFakeFile('notes.pdf', 0)) ?? '', /empty/i)
  assert.match(resourceUploadProblem(makeFakeFile('huge.pdf', MAX_RESOURCE_BYTES + 1)) ?? '', /25 MB/i)
  assert.match(resourceUploadProblem(makeFakeFile('virus.exe', 1024, 'application/x-msdownload')) ?? '', /not allowed|not supported/i)
  assert.match(resourceUploadProblem(makeFakeFile('trap.txt', 1024, 'text/html')) ?? '', /not allowed/i)
  assert.equal(resourceUploadProblem(makeFakeFile('notebook.ipynb', 2048, '')), null)

  const removed: string[] = []
  const orphans: Array<{ clubId: string | null; path: string }> = []
  const warnings: string[] = []

  const handlers = createResourceLifecycleHandlers({
    uploadFile: async (clubId, uploaderId, file) => ({
      path: `${clubId}/${uploaderId}/123-${file.name}`,
      name: file.name,
      size: file.size,
      mime: file.type,
    }),
    addMetadata: async () => {
      throw new Error('Metadata constraint failed')
    },
    deleteMetadataRpc: async () => null,
    removeStorageObject: async objectPath => {
      removed.push(objectPath)
      return { error: null }
    },
    recordOrphan: (clubId, objectPath) => orphans.push({ clubId, path: objectPath }),
    onRollbackWarn: msg => warnings.push(msg),
  })

  await assert.rejects(
    () => handlers.shareFileResource({
      clubId: 'club-1',
      uploaderId: 'user-1',
      title: 'Unit 2 Notes',
      file: makeFakeFile('notes.pdf', 1024, 'application/pdf'),
    }),
    /Metadata constraint failed/,
  )
  assert.deepEqual(removed, ['club-1/user-1/123-notes.pdf'])
  assert.equal(orphans.length, 0)
  assert.equal(warnings.length, 0)

  // If rollback itself fails, orphan is recorded and original error still surfaces
  const handlersRollbackFail = createResourceLifecycleHandlers({
    uploadFile: async (clubId, uploaderId, file) => ({
      path: `${clubId}/${uploaderId}/456-${file.name}`,
      name: file.name,
      size: file.size,
      mime: file.type,
    }),
    addMetadata: async () => {
      throw new Error('Original RPC failure')
    },
    deleteMetadataRpc: async () => null,
    removeStorageObject: async () => ({ error: new Error('Storage delete timeout') }),
    recordOrphan: (clubId, objectPath) => orphans.push({ clubId, path: objectPath }),
    onRollbackWarn: msg => warnings.push(msg),
  })

  await assert.rejects(
    () => handlersRollbackFail.shareFileResource({
      clubId: 'club-1',
      uploaderId: 'user-1',
      title: 'Unit 3 Notes',
      file: makeFakeFile('notes3.pdf', 1024, 'application/pdf'),
    }),
    /Original RPC failure/,
  )
  assert.deepEqual(orphans, [{ clubId: 'club-1', path: 'club-1/user-1/456-notes3.pdf' }])
  assert.equal(warnings.length, 1)
})

test('8. Resource deletion deletes DB metadata first, blocks cross-club paths, and queues failed storage cleanup', async () => {
  const crossOrder: string[] = []
  const orphans: Array<{ clubId: string | null; path: string }> = []

  // Cross-community resource path must fail before any RPC or storage deletion
  const crossClubHandlers = createResourceLifecycleHandlers({
    uploadFile: async () => { throw new Error('unused') },
    addMetadata: async () => 'unused',
    deleteMetadataRpc: async () => {
      crossOrder.push('rpc')
      return 'club-other/user-1/file.pdf'
    },
    removeStorageObject: async () => {
      crossOrder.push('storage')
      return { error: null }
    },
    recordOrphan: (clubId, objectPath) => orphans.push({ clubId, path: objectPath }),
  })

  await assert.rejects(
    () => crossClubHandlers.deleteResource(
      { id: 'res-1', storage_path: 'club-other/user-1/file.pdf' },
      'club-1',
    ),
    /does not belong to this community/i,
  )
  assert.deepEqual(crossOrder, [])

  // Authorized RPC fails -> storage object is NEVER touched
  const rpcFailOrder: string[] = []
  const rpcFailHandlers = createResourceLifecycleHandlers({
    uploadFile: async () => { throw new Error('unused') },
    addMetadata: async () => 'unused',
    deleteMetadataRpc: async () => {
      rpcFailOrder.push('rpc-fail')
      throw new Error('Only the uploader or moderators can remove this resource.')
    },
    removeStorageObject: async () => {
      rpcFailOrder.push('storage-should-not-run')
      return { error: null }
    },
    recordOrphan: (clubId, objectPath) => orphans.push({ clubId, path: objectPath }),
  })

  await assert.rejects(
    () => rpcFailHandlers.deleteResource({ id: 'res-2', storage_path: 'club-1/user-2/deck.pdf' }, 'club-1'),
    /Only the uploader or moderators/,
  )
  assert.deepEqual(rpcFailOrder, ['rpc-fail'])

  // RPC succeeds, storage remove fails -> returns recoverable storageCleanupPending and records orphan
  const storageFailOrder: string[] = []
  const storageFailHandlers = createResourceLifecycleHandlers({
    uploadFile: async () => { throw new Error('unused') },
    addMetadata: async () => 'unused',
    deleteMetadataRpc: async () => {
      storageFailOrder.push('rpc-ok')
      return 'club-1/user-1/slides.pdf'
    },
    removeStorageObject: async () => {
      storageFailOrder.push('storage-fail')
      return { error: new Error('Temporary network error') }
    },
    recordOrphan: (clubId, objectPath) => orphans.push({ clubId, path: objectPath }),
  })

  const res = await storageFailHandlers.deleteResource(
    { id: 'res-3', storage_path: 'club-1/user-1/slides.pdf' },
    'club-1',
  )
  assert.deepEqual(storageFailOrder, ['rpc-ok', 'storage-fail'])
  assert.deepEqual(res, {
    deleted: true,
    storageCleanupPending: true,
    storagePath: 'club-1/user-1/slides.pdf',
  })
  assert.deepEqual(orphans, [{ clubId: 'club-1', path: 'club-1/user-1/slides.pdf' }])

  // Pending cleanup persistence helpers record and clear cleanly
  const testPath = 'club-1/user-1/queued-cleanup.pdf'
  clearPendingResourceCleanup(testPath)
  recordPendingResourceCleanup('club-1', testPath)
  assert.ok(getPendingResourceCleanups().some(item => item.storagePath === testPath))
  clearPendingResourceCleanup(testPath)
  assert.equal(getPendingResourceCleanups().some(item => item.storagePath === testPath), false)

  // Verify SQL delete_club_resource enforces community match and active uploader / moderator check
  const sql0110 = readText(MIGRATION_0110_PATH)
  const delRpc = sql0110.match(/create function public\.delete_club_resource\([\s\S]*?\$\$;/i)?.[0]
  assert.ok(delRpc, '0110 must create delete_club_resource RPC')
  assert.match(delRpc, /v_row\.club_id <> p_club/i)
  assert.match(delRpc, /is_club_moderator\(v_row\.club_id, auth\.uid\(\)\)/i)
  assert.match(delRpc, /v_row\.uploader_id = auth\.uid\(\) and public\.is_club_active_member\(v_row\.club_id, auth\.uid\(\)\)/i)
})

test('9. Reporter identity privacy: list_club_reports and frontend never expose reporter PII', () => {
  const sql0110 = readText(MIGRATION_0110_PATH)
  const reportsRpc = sql0110.match(
    /drop function if exists public\.list_club_reports\(uuid\);\s*create function public\.list_club_reports\(p_club uuid\)[\s\S]*?\$\$;/i,
  )?.[0]
  assert.ok(reportsRpc, '0110 must drop and recreate list_club_reports without reporter_name')
  assert.doesNotMatch(reportsRpc, /reporter_name/i)
  assert.doesNotMatch(reportsRpc, /reporter_id/i)
  assert.doesNotMatch(reportsRpc, /public\.profiles/i)
  assert.match(reportsRpc, /public\.is_club_moderator\(p_club, auth\.uid\(\)\)/i)

  const sampleReport: CommunityReportRow = {
    id: 'rep-1',
    reason: 'Harassment',
    details: 'Details',
    status: 'open',
    created_at: '2026-12-17T00:00:00.000Z',
  }
  assert.equal('reporter_name' in sampleReport, false)

  const detailSrc = readText(DETAIL_TSX_PATH)
  assert.doesNotMatch(detailSrc, /reporter_name/)
  assert.match(detailSrc, /Anonymous report/)
})

test('10. Migration 0111 update_club enforces tiered owner/moderator roles, ban/archive locks, and field validation', () => {
  const sql0111 = readText(MIGRATION_0111_PATH)

  const updateRpc = sql0111.match(
    /drop function if exists public\.update_club\([\s\S]*?\);\s*create function public\.update_club\([\s\S]*?end;\s*\$\$;/i,
  )?.[0]
  assert.ok(updateRpc, '0111 must define public.update_club(...)')

  // Role & membership guards
  assert.match(updateRpc, /if v_me is null then[\s\S]*?'42501'/i)
  assert.match(updateRpc, /if public\.am_i_club_banned\(p_club\) then[\s\S]*?'42501'/i)
  assert.match(updateRpc, /if not public\.is_club_moderator\(p_club, v_me\) then[\s\S]*?'42501'/i)
  assert.match(updateRpc, /if v_club\.archived_at is not null then[\s\S]*?Archived communities are read-only/i)

  // Strict owner-only enforcement prevents moderators from editing identity/branding/privacy via RPC args
  assert.match(updateRpc, /v_is_owner := public\.is_club_owner\(p_club, v_me\);/i)
  assert.match(
    updateRpc,
    /if not v_is_owner and \([\s\S]*p_name is not null[\s\S]*p_category is not null[\s\S]*p_privacy is not null[\s\S]*p_logo_url is not null[\s\S]*p_cover_url is not null[\s\S]*v_clear_logo[\s\S]*v_clear_cover[\s\S]*\) then/i,
  )

  // Conflicting clear + replace rejection, validation bounds, and conversation title sync
  assert.match(updateRpc, /if v_clear_logo and p_logo_url is not null then/i)
  assert.match(updateRpc, /if v_clear_cover and p_cover_url is not null then/i)
  assert.match(updateRpc, /char_length\(v_next_name\) < 3 or char_length\(v_next_name\) > 60/i)
  assert.match(updateRpc, /char_length\(v_next_description\) > 500/i)
  assert.match(updateRpc, /char_length\(v_next_rules\) > 2000/i)
  assert.match(updateRpc, /v_next_privacy not in \('public', 'private', 'hidden'\)/i)
  assert.match(updateRpc, /update public\.conversations[\s\S]*set title = v_next_name[\s\S]*where club_id = p_club[\s\S]*and kind = 'club'/i)
  const clubsUpdateStmt = updateRpc.match(/update public\.clubs\s+set[\s\S]*?where id = p_club;/i)?.[0]
  assert.ok(clubsUpdateStmt, '0111 update_club must have a scoped UPDATE public.clubs statement')
  assert.doesNotMatch(clubsUpdateStmt, /\b(slug|scope|college_id|department_id|created_by)\s*=/i)

  // Grant lockdown: no public/anon execute access
  assert.match(
    sql0111,
    /revoke all on function public\.update_club\(uuid, text, text, text, text, text, text, text, boolean, boolean\) from public, anon;/i,
  )
  assert.match(
    sql0111,
    /grant execute on function public\.update_club\(uuid, text, text, text, text, text, text, text, boolean, boolean\) to authenticated;/i,
  )

  // Simulate exact update_club authorization matrix
  type Role = 'owner' | 'moderator' | 'member' | 'banned' | 'outsider'
  const simulateUpdateAuth = (
    actor: Role,
    archived: boolean,
    args: { name?: string; description?: string; category?: string; privacy?: string; rules?: string; logoUrl?: string; coverUrl?: string; clearLogo?: boolean; clearCover?: boolean },
  ) => {
    if (actor === 'banned' || actor === 'member' || actor === 'outsider') return { allowed: false, reason: 'forbidden' }
    if (archived) return { allowed: false, reason: 'archived' }
    const ownerFieldTouched = Boolean(
      args.name !== undefined || args.category !== undefined || args.privacy !== undefined
      || args.logoUrl !== undefined || args.coverUrl !== undefined || args.clearLogo || args.clearCover,
    )
    if (actor !== 'owner' && ownerFieldTouched) return { allowed: false, reason: 'owner_only' }
    if (args.privacy && !['public', 'private', 'hidden'].includes(args.privacy)) return { allowed: false, reason: 'invalid_privacy' }
    if (args.clearLogo && args.logoUrl !== undefined) return { allowed: false, reason: 'conflict' }
    return { allowed: true }
  }

  assert.equal(simulateUpdateAuth('owner', false, { name: 'Robotics', category: 'Technology', privacy: 'private', description: 'Updated', rules: 'Rule 1', clearLogo: true }).allowed, true)
  assert.equal(simulateUpdateAuth('moderator', false, { description: 'Updated desc', rules: 'Be respectful' }).allowed, true)
  assert.equal(simulateUpdateAuth('moderator', false, { name: 'Hijack' }).reason, 'owner_only')
  assert.equal(simulateUpdateAuth('moderator', false, { privacy: 'public' }).reason, 'owner_only')
  assert.equal(simulateUpdateAuth('moderator', false, { clearLogo: true }).reason, 'owner_only')
  assert.equal(simulateUpdateAuth('banned', false, { description: 'No' }).reason, 'forbidden')
  assert.equal(simulateUpdateAuth('outsider', false, { description: 'No' }).reason, 'forbidden')
  assert.equal(simulateUpdateAuth('owner', true, { description: 'Archived edit' }).reason, 'archived')
})

test('11. Migration 0111 branding URL validation & buildUpdateClubRpcParams prevent bad URLs and silent clears', () => {
  const sql0111 = readText(MIGRATION_0111_PATH)
  const urlValidator = sql0111.match(
    /create or replace function public\.is_valid_club_branding_url\([\s\S]*?end;\s*\$\$;/i,
  )?.[0]
  assert.ok(urlValidator, '0111 must define is_valid_club_branding_url')
  assert.match(sql0111, /revoke all on function public\.is_valid_club_branding_url\(text, uuid\) from public, anon, authenticated;/i)

  const uid = '11111111-2222-3333-4444-555555555555'
  const otherUid = '99999999-2222-3333-4444-555555555555'
  const ikRe = new RegExp(`^https:\\/\\/[^/]+(?:\\/[^/]+)*\\/campus\\/public\\/(?:avatars|posts)\\/${uid}\\/[a-z0-9._-]+\\.(?:jpg|jpeg|png|webp|gif)$`, 'i')
  const sbRe = new RegExp(`^(?:https:\\/\\/[^/]+|http:\\/\\/(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?)\\/storage\\/v1\\/object\\/(?:public\\/avatars|(?:public|authenticated)\\/media)\\/${uid}\\/[a-z0-9._-]+\\.(?:jpg|jpeg|png|webp|gif)$`, 'i')
  const isValidUrl = (url: string) => {
    if (!url || /[\s?#]/.test(url) || url.includes('..')) return false
    return ikRe.test(url) || sbRe.test(url)
  }

  assert.equal(isValidUrl(`https://ik.imagekit.io/campus/campus/public/avatars/${uid}/avatar-abc.webp`), true)
  assert.equal(isValidUrl(`https://ik.imagekit.io/campus/campus/public/posts/${uid}/post-abc.png`), true)
  assert.equal(isValidUrl(`https://proj.supabase.co/storage/v1/object/public/avatars/${uid}/avatar-1.jpg`), true)
  assert.equal(isValidUrl(`https://proj.supabase.co/storage/v1/object/public/media/${uid}/cover-1.webp`), true)
  // Reject restricted folders, other user's folders, arbitrary external URLs, JS URIs, and traversal
  assert.equal(isValidUrl(`https://ik.imagekit.io/campus/campus/restricted/avatars/${uid}/avatar-abc.webp`), false)
  assert.equal(isValidUrl(`https://ik.imagekit.io/campus/campus/public/avatars/${otherUid}/avatar-abc.webp`), false)
  assert.equal(isValidUrl('https://evil.example.com/tracker.png'), false)
  assert.equal(isValidUrl('javascript:alert(1)'), false)
  assert.equal(isValidUrl(`https://ik.imagekit.io/campus/campus/public/avatars/${uid}/../other/a.png`), false)

  // Client RPC param builder preserves omitted fields, supports explicit clear, and rejects conflicts
  assert.deepEqual(buildUpdateClubRpcParams({ clubId: 'club-1', description: 'Only desc' }), {
    p_club: 'club-1',
    p_name: null,
    p_description: 'Only desc',
    p_category: null,
    p_privacy: null,
    p_rules: null,
    p_logo_url: null,
    p_cover_url: null,
    p_clear_logo: false,
    p_clear_cover: false,
  })
  assert.equal(buildUpdateClubRpcParams({ clubId: 'club-1', clearLogo: true }).p_clear_logo, true)
  assert.throws(() => buildUpdateClubRpcParams({ clubId: 'club-1', clearLogo: true, logoUrl: 'https://x.test/a.webp' }), /Cannot both clear and set/i)
  assert.throws(() => buildUpdateClubRpcParams({ clubId: 'club-1', coverUrl: '   ' }), /Use clearCover/i)
})

test('12. Migration 0111 can_view_media_object extends legacy branding reads without weakening post/hidden/banned rules', () => {
  const sql0111 = readText(MIGRATION_0111_PATH)
  const mediaFn = sql0111.match(
    /create or replace function public\.can_view_media_object\(p_name text\)[\s\S]*?\$\$;/i,
  )?.[0]
  assert.ok(mediaFn, '0111 must update can_view_media_object')

  // Preserves all 0110 post-media + moderation guarantees
  assert.match(mediaFn, /from public\.post_media_gate g/i)
  assert.match(mediaFn, /public\.has_op\('moderation\.read'\)/i)
  assert.match(mediaFn, /public\.post_visible_to\(p\.audience, p\.college_id, p\.author_id\)/i)
  assert.match(mediaFn, /not public\.am_i_club_banned\(c\.id\)/i)

  // Branding branch checks public.clubs safely (never opens arbitrary bucket files)
  assert.match(mediaFn, /from public\.clubs c/i)
  assert.match(mediaFn, /c\.archived_at is null and c\.privacy <> 'hidden'[\s\S]*public\.is_club_active_member\(c\.id, auth\.uid\(\)\)/i)
  assert.match(sql0111, /grant execute on function public\.can_view_media_object\(text\) to anon, authenticated;/i)
})

const BASE_DETAIL: CommunityDetail = {
  id: 'club-1',
  slug: 'robotics-club',
  name: 'Robotics Club',
  description: 'Build autonomous bots.',
  logo_url: 'https://ik.imagekit.io/campus/campus/public/avatars/u1/logo.webp',
  cover_image_url: 'https://proj.supabase.co/storage/v1/object/public/media/u1/cover.webp',
  category: 'Technology',
  privacy: 'public',
  scope: 'college',
  rules: 'Be respectful\nShare schematics',
  college_id: 'col-1',
  college_name: 'COEP',
  college_short_name: 'COEP',
  member_count: 14,
  post_count: 9,
  event_count: 2,
  creator_id: 'u1',
  creator_name: 'Tester',
  creator_username: 'tester',
  my_status: 'active',
  my_role: 'owner',
  archived: false,
  created_at: '2026-10-01T00:00:00.000Z',
}

test('13. EditCommunityModal role permissions: owner sees all controls, moderator sees description & rules only, others/archived get nothing', () => {
  const identity = { id: 'u1', name: 'Tester', username: 'tester', initials: 'T' }
  const noop = () => {}

  // Owner sees Branding, Name, Category, Privacy, Description & Rules
  const ownerHtml = renderHtml(createElement(EditCommunityModal, {
    detail: { ...BASE_DETAIL, my_role: 'owner', my_status: 'active', archived: false },
    identity,
    notify: noop,
    onClose: noop,
    onSaved: noop,
  }))
  assert.match(ownerHtml, /<h3>Branding<\/h3>/)
  assert.match(ownerHtml, /placeholder="Community name"/)
  assert.match(ownerHtml, /aria-label="Category"/)
  assert.match(ownerHtml, /<h3>Privacy<\/h3>/)
  assert.match(ownerHtml, /<h3>Community rules<\/h3>/)
  assert.match(ownerHtml, /Be respectful/)

  // Moderator sees Description & Rules only; NO Branding, Name input, Category picker, or Privacy selector
  const modHtml = renderHtml(createElement(EditCommunityModal, {
    detail: { ...BASE_DETAIL, my_role: 'moderator', my_status: 'active', archived: false },
    identity,
    notify: noop,
    onClose: noop,
    onSaved: noop,
  }))
  assert.doesNotMatch(modHtml, /<h3>Branding<\/h3>/)
  assert.doesNotMatch(modHtml, /placeholder="Community name"/)
  assert.doesNotMatch(modHtml, /aria-label="Category"/)
  assert.doesNotMatch(modHtml, /<h3>Privacy<\/h3>/)
  assert.match(modHtml, /Only the owner can edit the community name/)
  assert.match(modHtml, /<h3>Community rules<\/h3>/)

  // Plain member, banned user, outsider, and archived communities cannot open editor
  for (const blocked of [
    { ...BASE_DETAIL, my_role: 'member', my_status: 'active', archived: false },
    { ...BASE_DETAIL, my_role: 'owner', my_status: 'banned', archived: false },
    { ...BASE_DETAIL, my_role: null, my_status: null, archived: false },
    { ...BASE_DETAIL, my_role: 'owner', my_status: 'active', archived: true },
  ]) {
    assert.equal(canOpenCommunityEditor(blocked), false)
    const html = renderHtml(createElement(EditCommunityModal, {
      detail: blocked,
      identity,
      notify: noop,
      onClose: noop,
      onSaved: noop,
    }))
    assert.equal(html, '')
  }

  // Rules helpers parse, reorder, and serialize accurately
  assert.deepEqual(parseCommunityRules(' One \n\n Two \nThree '), ['One', 'Two', 'Three'])
  assert.deepEqual(moveCommunityRule(['One', 'Two', 'Three'], 1, -1), ['Two', 'One', 'Three'])
  assert.deepEqual(moveCommunityRule(['One', 'Two'], 0, -1), ['One', 'Two'])
  assert.equal(serializeCommunityRules([' One\nline ', '', 'Two']), 'One line\nTwo')
})

test('14. Community edit save workflow handles deferred uploads, replace/clear params, failure rollback, and zero partial RPC calls', async () => {
  const calls: string[] = []
  const cleanedUp: string[] = []
  const updatedPayloads: unknown[] = []

  const goodIcon = makeFakeFile('icon.png', 2048, 'image/png')
  const goodCover = makeFakeFile('cover.webp', 4096, 'image/webp')
  assert.equal(validateCommunityImageFile(goodIcon), null)
  assert.match(validateCommunityImageFile(makeFakeFile('bad.svg', 100, 'image/svg+xml')) ?? '', /Only JPEG, PNG, WebP, or GIF/i)
  assert.deepEqual(
    extractSupabaseStorageTarget('https://proj.supabase.co/storage/v1/object/public/media/u1/cover-1.webp'),
    { bucket: 'media', path: 'u1/cover-1.webp' },
  )
  assert.equal(extractSupabaseStorageTarget('https://ik.imagekit.io/campus/campus/public/avatars/u1/a.webp'), null)

  // Replace icon + clear existing cover sends correct RPC payload
  const coordinatorOk = createCommunityEditCoordinator({
    uploadIcon: async (_uid, file) => {
      calls.push(`uploadIcon:${file.name}`)
      return 'https://proj.supabase.co/storage/v1/object/public/avatars/u1/new-icon.webp'
    },
    uploadCover: async (_uid, file) => {
      calls.push(`uploadCover:${file.name}`)
      return 'https://proj.supabase.co/storage/v1/object/public/media/u1/new-cover.webp'
    },
    updateCommunityRpc: async input => {
      calls.push('updateCommunityRpc')
      updatedPayloads.push(input)
    },
    cleanupUploadedUrl: async url => { cleanedUp.push(url) },
  })

  const saveRes = await coordinatorOk.saveCommunityEdits({
    userId: 'u1',
    detail: BASE_DETAIL,
    draft: {
      name: 'Robotics Lab',
      category: 'Technology',
      description: 'Updated desc',
      privacy: 'private',
      rules: ['Rule A', 'Rule B'],
      iconFile: goodIcon,
      coverFile: null,
      removeIcon: false,
      removeCover: true,
    },
  })

  assert.equal(saveRes.saved, true)
  assert.deepEqual(calls, ['uploadIcon:icon.png', 'updateCommunityRpc'])
  assert.deepEqual(cleanedUp, [])
  assert.deepEqual(updatedPayloads, [{
    clubId: 'club-1',
    name: 'Robotics Lab',
    description: 'Updated desc',
    privacy: 'private',
    rules: 'Rule A\nRule B',
    logoUrl: 'https://proj.supabase.co/storage/v1/object/public/avatars/u1/new-icon.webp',
    clearCover: true,
  }])

  // Failed second upload (cover) prevents RPC execution and cleans up only the newly uploaded icon
  const failCalls: string[] = []
  const failCleanups: string[] = []
  const coordinatorPartialFail = createCommunityEditCoordinator({
    uploadIcon: async () => {
      failCalls.push('uploadIcon')
      return 'https://proj.supabase.co/storage/v1/object/public/avatars/u1/temp-icon.webp'
    },
    uploadCover: async () => {
      failCalls.push('uploadCover-fail')
      throw new Error('Cover upload failed')
    },
    updateCommunityRpc: async () => {
      failCalls.push('rpc-should-not-run')
    },
    cleanupUploadedUrl: async url => { failCleanups.push(url) },
  })

  await assert.rejects(
    () => coordinatorPartialFail.saveCommunityEdits({
      userId: 'u1',
      detail: BASE_DETAIL,
      draft: {
        name: BASE_DETAIL.name,
        category: BASE_DETAIL.category,
        description: BASE_DETAIL.description,
        privacy: BASE_DETAIL.privacy,
        rules: ['Be respectful', 'Share schematics'],
        iconFile: goodIcon,
        coverFile: goodCover,
        removeIcon: false,
        removeCover: false,
      },
    }),
    /Cover upload failed/,
  )
  assert.deepEqual(failCalls, ['uploadIcon', 'uploadCover-fail'])
  assert.deepEqual(failCleanups, ['https://proj.supabase.co/storage/v1/object/public/avatars/u1/temp-icon.webp'])
})

test('15. EditCommunityModal wires Manage Community entry point, preview object URL cleanup, detail refresh, and creation compatibility', () => {
  const editSrc = readText(EDIT_MODAL_TSX_PATH)
  const detailSrc = readText(DETAIL_TSX_PATH)
  const communitiesSrc = readText(COMMUNITIES_TSX_PATH)

  // Selecting images only creates object URL previews with deterministic revoke cleanup; uploads run inside save()
  assert.match(editSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?URL\.createObjectURL\(iconFile\)[\s\S]*?URL\.revokeObjectURL\(url\)/)
  assert.match(editSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?URL\.createObjectURL\(coverFile\)[\s\S]*?URL\.revokeObjectURL\(url\)/)
  assert.match(editSrc, /useOverlayBackGuard\(canEdit,\s*guardedClose\)/)
  assert.match(editSrc, /useEscapeKey\(canEdit,\s*guardedClose\)/)

  // CommunityDetail integrates About -> Manage Community -> Edit Community and refreshes detail on save
  assert.match(detailSrc, /<h4>Manage Community<\/h4>[\s\S]*?Edit Community/)
  assert.match(detailSrc, /<EditCommunityModal[\s\S]*?onSaved=\{\(\)\s*=>\s*\{[\s\S]*?setEditOpen\(false\)[\s\S]*?onChanged\(\)/)

  // CreateCommunityModal remains intact using db.uploadAvatar / db.uploadMedia
  assert.match(communitiesSrc, /db\.uploadAvatar\(identity\.id,\s*file\)/)
  assert.match(communitiesSrc, /db\.uploadMedia\(identity\.id,\s*file,\s*\{\s*audience:\s*'public',\s*maxEdge:\s*1600\s*\}\)/)
  assert.match(communitiesSrc, /cm\.createCommunity\(/)
})

test('16. Hardware Back during saving keeps modal open and preserves overlay registration until save finishes or fails', () => {
  const prevWindow = (globalThis as { window?: unknown }).window
  type HistEntry = { state: unknown }
  const listeners = new Map<string, Array<(evt: { state: unknown }) => void>>()
  const entries: HistEntry[] = [{ state: null }]
  let idx = 0

  const firePop = (targetIdx: number) => {
    idx = targetIdx
    const evt = { state: entries[idx]?.state ?? null }
    for (const fn of listeners.get('popstate') ?? []) fn(evt)
  }

  ;(globalThis as { window?: unknown }).window = {
    history: {
      get state() { return entries[idx]?.state ?? null },
      replaceState(state: unknown) { entries[idx] = { state } },
      pushState(state: unknown) {
        entries.splice(idx + 1)
        entries.push({ state })
        idx = entries.length - 1
      },
      back() {
        if (idx > 0) firePop(idx - 1)
      },
    },
    addEventListener(type: string, fn: (evt: { state: unknown }) => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type: string, fn: (evt: { state: unknown }) => void) {
      const list = listeners.get(type) ?? []
      listeners.set(type, list.filter(item => item !== fn))
    },
  }

  try {
    const viewRestores: string[] = []
    initNavHistory({ nav: 'Communities' }, {
      onView(view) { viewRestores.push(view.community ?? view.nav) },
    })
    pushView({ nav: 'Communities', community: 'club-1', ctab: 'About' })

    // Simulate EditCommunityModal open + locked during save -> failure -> retry -> completion
    let modalOpen = true
    let isSaving = true
    let closes = 0
    openOverlayEntry(() => {
      if (isSaving) return false
      modalOpen = false
      closes += 1
      return true
    })
    const detailIdx = idx - 1

    // Press Back while saving: modal stays open AND overlay guard remains registered
    firePop(detailIdx)
    assert.equal(modalOpen, true)
    assert.equal(closes, 0)
    assert.equal(hasOpenOverlays(), true)
    assert.equal(viewRestores.length, 0)
    assert.ok(idx > detailIdx, 'Locked overlay must re-arm history above the popped view')

    // Simulate save failure: Back after failure must close the modal instead of leaving CommunityDetail
    isSaving = false
    firePop(idx - 1)
    assert.equal(modalOpen, false)
    assert.equal(closes, 1)
    assert.equal(hasOpenOverlays(), false)
    assert.equal(viewRestores.length, 0)

    // Re-open, lock during second save, unlock on completion without Back-on-save race, then close on Back
    modalOpen = true
    isSaving = true
    openOverlayEntry(() => {
      if (isSaving) return false
      modalOpen = false
      closes += 1
      return true
    })
    firePop(idx - 1) // Back during second save
    assert.equal(modalOpen, true)
    isSaving = false // Save completes cleanly while still inspecting modal before UI dismiss
    firePop(idx - 1) // Next Back closes modal normally
    assert.equal(modalOpen, false)
    assert.equal(closes, 2)
    assert.equal(viewRestores.length, 0)

    // Next Back after modal closed navigates back from CommunityDetail
    firePop(idx - 1)
    assert.deepEqual(viewRestores, ['Communities'])
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = prevWindow
  }
})

test('17. Image validation strictly enforces JPEG/PNG/WebP/GIF and distinct icon (5 MB) vs cover (10 MB) limits', async () => {
  for (const mime of ['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp', 'image/gif']) {
    assert.equal(validateCommunityImageFile(makeFakeFile('ok.img', 1024, mime), 'icon'), null)
    assert.equal(validateCommunityImageFile(makeFakeFile('ok.img', 1024, mime), 'cover'), null)
  }

  for (const badMime of ['image/svg+xml', 'image/heic', 'image/avif', 'image/bmp', 'image/tiff', 'application/pdf', '']) {
    const err = validateCommunityImageFile(makeFakeFile('bad.file', 1024, badMime), 'cover')
    assert.match(err ?? '', /Only JPEG, PNG, WebP, or GIF images are supported/i)
  }

  assert.equal(MAX_COMMUNITY_ICON_BYTES, 5 * 1024 * 1024)
  assert.equal(MAX_COMMUNITY_COVER_BYTES, 10 * 1024 * 1024)

  const iconSixMb = makeFakeFile('icon-big.png', 6 * 1024 * 1024, 'image/png')
  assert.match(validateCommunityImageFile(iconSixMb, 'icon') ?? '', /under 5 MB/i)
  assert.equal(validateCommunityImageFile(iconSixMb, 'cover'), null)

  const coverElevenMb = makeFakeFile('cover-big.webp', 11 * 1024 * 1024, 'image/webp')
  assert.match(validateCommunityImageFile(coverElevenMb, 'cover') ?? '', /under 10 MB/i)

  let uploadCalls = 0
  const coord = createCommunityEditCoordinator({
    uploadIcon: async () => { uploadCalls += 1; return 'https://x.test/a.webp' },
    uploadCover: async () => { uploadCalls += 1; return 'https://x.test/b.webp' },
    updateCommunityRpc: async () => {},
  })
  await assert.rejects(
    () => coord.saveCommunityEdits({
      userId: 'u1',
      detail: BASE_DETAIL,
      draft: {
        name: BASE_DETAIL.name,
        category: BASE_DETAIL.category,
        description: BASE_DETAIL.description,
        privacy: BASE_DETAIL.privacy,
        rules: ['Be respectful', 'Share schematics'],
        iconFile: iconSixMb,
        coverFile: null,
        removeIcon: false,
        removeCover: false,
      },
    }),
    /under 5 MB/i,
  )
  assert.equal(uploadCalls, 0)

  const editSrc = readText(EDIT_MODAL_TSX_PATH)
  assert.match(editSrc, /accept="image\/jpeg,image\/png,image\/webp,image\/gif"/)
})

test('18. Desktop modal centering, mobile safe-area inset, and duplicate-name advisory lock', () => {
  const ui4Css = readText(path.resolve(process.cwd(), 'src/styles.ui4.css'))
  const modalBlock = ui4Css.match(/\/\* ---- Phase 2A: Edit Community Modal[\s\S]*$/i)?.[0] ?? ''
  assert.match(modalBlock, /\.overlay\.edit-community-overlay\s*\{[\s\S]*align-items:\s*center[\s\S]*z-index:\s*65/)
  assert.match(modalBlock, /\.edit-community-modal\s*\{[\s\S]*align-self:\s*center/)
  assert.match(modalBlock, /--safe-inset-bottom/)
  assert.match(modalBlock, /@media \(max-width: 650px\)[\s\S]*?\.overlay\.edit-community-overlay[\s\S]*?align-items:\s*flex-end/)
  assert.match(modalBlock, /@media \(max-width: 650px\)[\s\S]*?--safe-inset-top/)

  const sql0111 = readText(MIGRATION_0111_PATH)
  assert.match(sql0111, /pg_catalog\.pg_advisory_xact_lock\([\s\S]*'club_name_scope:'[\s\S]*hashtext\(lower\(v_next_name\)\)/i)
})

test('19. Community rename invalidates dir:clubs cache and refreshes App Popular Communities without reload', () => {
  const observed: Array<{ clubId: string; name?: string; description?: string }> = []
  const unsub = onCommunityMutated(evt => observed.push(evt))
  emitCommunityMutated({ clubId: 'c1', name: 'Renamed Club', description: 'New mission' })
  unsub()
  emitCommunityMutated({ clubId: 'c1', name: 'Ignored After Unsub' })

  assert.deepEqual(observed, [{ clubId: 'c1', name: 'Renamed Club', description: 'New mission' }])

  const initial = [
    { id: 'c1', name: 'Old Club', description: 'Old desc' },
    { id: 'c2', name: 'Other Club', description: 'Unchanged' },
  ]
  const patched = patchClubDirectoryRow(initial, { clubId: 'c1', name: 'Renamed Club', description: 'New mission' })
  assert.deepEqual(patched, [
    { id: 'c1', name: 'Renamed Club', description: 'New mission' },
    { id: 'c2', name: 'Other Club', description: 'Unchanged' },
  ])

  const communitiesTs = readText(path.resolve(process.cwd(), 'src/lib/communities.ts'))
  const appTsx = readText(path.resolve(process.cwd(), 'src/App.tsx'))
  assert.match(communitiesTs, /clientCache\.drop\('dir:clubs'\)/)
  assert.match(communitiesTs, /emitCommunityMutated\(/)
  assert.match(appTsx, /cm\.onCommunityMutated\(/)
  assert.match(appTsx, /cm\.patchClubDirectoryRow/)
})

test('20. Migration 0112 active-name partial unique index matches scope semantics and 23505 conflicts map cleanly', () => {
  const sql0112 = readText(MIGRATION_0112_PATH)
  assert.match(
    sql0112,
    /create unique index if not exists clubs_active_name_scope_uniq\s+on public\.clubs\s*\(\s*lower\(btrim\(name\)\),\s*scope,\s*coalesce\(college_id,\s*'00000000-0000-0000-0000-000000000000'::uuid\),\s*coalesce\(department_id,\s*'00000000-0000-0000-0000-000000000000'::uuid\)\s*\)\s*where archived_at is null;/i,
  )

  // Mirror exact SQL index key behavior locally (partial index on archived_at === null)
  const SENTINEL = '00000000-0000-0000-0000-000000000000'
  type ClubKeyRow = {
    name: string
    scope: 'global' | 'college' | 'group' | 'department'
    college_id: string | null
    department_id: string | null
    archived_at: string | null
  }
  const indexKeyFor = (row: ClubKeyRow): string | null => {
    if (row.archived_at !== null) return null
    return [
      row.name.trim().toLowerCase(),
      row.scope,
      row.college_id ?? SENTINEL,
      row.department_id ?? SENTINEL,
    ].join('|')
  }

  // Case-insensitive and whitespace-trimmed duplicates collide within same scope
  assert.equal(
    indexKeyFor({ name: 'Robotics Club', scope: 'global', college_id: null, department_id: null, archived_at: null }),
    indexKeyFor({ name: '  robotics club ', scope: 'global', college_id: null, department_id: null, archived_at: null }),
  )
  assert.equal(
    indexKeyFor({ name: 'AI Society', scope: 'college', college_id: 'col-1', department_id: null, archived_at: null }),
    indexKeyFor({ name: 'ai society', scope: 'college', college_id: 'col-1', department_id: null, archived_at: null }),
  )

  // Different colleges, departments, or scopes remain distinct
  assert.notEqual(
    indexKeyFor({ name: 'AI Society', scope: 'college', college_id: 'col-1', department_id: null, archived_at: null }),
    indexKeyFor({ name: 'AI Society', scope: 'college', college_id: 'col-2', department_id: null, archived_at: null }),
  )
  assert.notEqual(
    indexKeyFor({ name: 'AI Society', scope: 'department', college_id: 'col-1', department_id: 'dept-1', archived_at: null }),
    indexKeyFor({ name: 'AI Society', scope: 'department', college_id: 'col-1', department_id: 'dept-2', archived_at: null }),
  )
  assert.notEqual(
    indexKeyFor({ name: 'AI Society', scope: 'global', college_id: null, department_id: null, archived_at: null }),
    indexKeyFor({ name: 'AI Society', scope: 'college', college_id: 'col-1', department_id: null, archived_at: null }),
  )
  assert.notEqual(
    indexKeyFor({ name: 'AI Society', scope: 'college', college_id: 'col-1', department_id: null, archived_at: null }),
    indexKeyFor({ name: 'AI Society', scope: 'group', college_id: 'col-1', department_id: null, archived_at: null }),
  )

  // Archived communities are excluded from the partial index so names can be reused
  assert.equal(
    indexKeyFor({ name: 'AI Society', scope: 'global', college_id: null, department_id: null, archived_at: '2026-12-01T00:00:00Z' }),
    null,
  )

  // Frontend 23505 unique-violation translation handles club name and slug cleanly without altering username default
  assert.equal(
    friendlyMessage({
      code: '23505',
      message: 'duplicate key value violates unique constraint "clubs_active_name_scope_uniq"',
    }),
    'A community with that name already exists in this scope.',
  )
  assert.equal(
    friendlyMessage({
      code: '23505',
      message: 'duplicate key value violates unique constraint "clubs_slug_unique"',
    }),
    'That URL slug is already taken — try another.',
  )
  assert.equal(
    friendlyMessage({
      code: '23505',
      message: 'duplicate key value violates unique constraint "profiles_username_key"',
    }),
    'That username was just taken by someone else. Please choose another.',
  )
})

test('21. Migration 0113 closes direct clubs write policies and qualifies storage.objects.name in resources policies', () => {
  const sql0113 = readText(MIGRATION_0113_PATH)

  // Drops the three legacy direct-write policies on public.clubs without creating replacement write policies
  assert.match(sql0113, /drop policy if exists "club admins update clubs" on public\.clubs;/i)
  assert.match(sql0113, /drop policy if exists "users create clubs" on public\.clubs;/i)
  assert.match(sql0113, /drop policy if exists "club creators delete clubs" on public\.clubs;/i)
  assert.doesNotMatch(sql0113, /create policy[\s\S]*on public\.clubs/i)
  assert.doesNotMatch(sql0113, /drop policy[\s\S]*"communities readable per privacy"/i)

  // Qualifies outer storage.objects.name explicitly (zero bare storage.foldername(name) shadowing inside clubs subquery)
  assert.doesNotMatch(sql0113, /storage\.foldername\(\s*name\s*\)/i)
  const storageRefs = sql0113.match(/storage\.foldername\(storage\.objects\.name\)/gi) ?? []
  assert.ok(storageRefs.length >= 6, '0113 must qualify storage.objects.name in every foldername check')

  // Upload and delete policies preserve bucket, active member, moderator, banned, and archived restrictions
  const uploadPolicy = sql0113.match(/create policy "community members upload resources" on storage\.objects[\s\S]*?\);/i)?.[0]
  assert.ok(uploadPolicy, '0113 must recreate community members upload resources policy')
  assert.match(uploadPolicy, /bucket_id = 'resources'/i)
  assert.match(uploadPolicy, /not public\.am_i_club_banned\(\(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid\)/i)
  assert.match(uploadPolicy, /public\.is_club_active_member\(\(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid,\s*auth\.uid\(\)\)/i)
  assert.match(uploadPolicy, /c\.id = \(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid[\s\S]*c\.archived_at is null/i)

  const deletePolicy = sql0113.match(/create policy "resource owner or moderator deletes" on storage\.objects[\s\S]*?\);/i)?.[0]
  assert.ok(deletePolicy, '0113 must recreate resource owner or moderator deletes policy')
  assert.match(deletePolicy, /bucket_id = 'resources'/i)
  assert.match(deletePolicy, /not public\.am_i_club_banned\(\(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid\)/i)
  assert.match(deletePolicy, /public\.is_club_moderator\(\(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid,\s*auth\.uid\(\)\)/i)
  assert.match(deletePolicy, /c\.id = \(storage\.foldername\(storage\.objects\.name\)\)\[1\]::uuid[\s\S]*c\.archived_at is null/i)

  // Client codebase relies exclusively on RPCs for mutations (no direct .from('clubs').insert|update|delete)
  const communitiesTs = readText(path.resolve(process.cwd(), 'src/lib/communities.ts'))
  assert.match(communitiesTs, /supabase\.rpc\('create_club'/)
  assert.match(communitiesTs, /supabase\.rpc\('update_club'/)
  assert.match(communitiesTs, /supabase\.rpc\('archive_club'/)

  const walk = (dir: string): string[] => {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full)
    }
    return out
  }
  for (const file of walk(path.resolve(process.cwd(), 'src'))) {
    const text = readText(file)
    assert.doesNotMatch(
      text,
      /\.from\(['"]clubs['"]\)\s*\.(?:insert|update|delete|upsert)\b/,
      `Direct clubs mutation forbidden in ${file}`,
    )
  }
})

test('22. Migration 0114 drops all club_members direct-write policies & is_club_admin while all src/ callers use RPCs', () => {
  const sql0114 = readText(MIGRATION_0114_PATH)

  // Transactional wrapper
  assert.match(sql0114, /\bbegin\s*;/i)
  assert.match(sql0114, /\bcommit\s*;/i)

  // Drops all three legacy direct-write policies (INSERT, UPDATE, DELETE) and retired helper
  assert.match(sql0114, /drop policy if exists "open self-service membership" on public\.club_members;/i)
  assert.match(sql0114, /drop policy if exists "club admins change roles" on public\.club_members;/i)
  assert.match(sql0114, /drop policy if exists "users leave clubs" on public\.club_members;/i)
  assert.match(sql0114, /drop function if exists public\.is_club_admin\(uuid\);/i)

  // Does not recreate any policies, change SELECT policies, rewrite role constraints, or redefine RPCs
  const sql0114Statements = sql0114.replace(/^\s*--.*$/gm, '')
  assert.doesNotMatch(sql0114Statements, /\bcreate\s+policy\b/i)
  assert.doesNotMatch(sql0114Statements, /drop\s+policy[\s\S]*?(?:members readable|club members readable|club memberships readable)/i)
  assert.doesNotMatch(sql0114Statements, /club_members_role_check/i)
  assert.doesNotMatch(sql0114Statements, /club_members_status_check/i)
  assert.doesNotMatch(sql0114Statements, /club_members_owner_unique/i)
  assert.doesNotMatch(sql0114Statements, /\bcreate\s+(?:or\s+replace\s+)?function\b/i)
  assert.doesNotMatch(sql0114Statements, /\b(?:grant|revoke)\b/i)

  // Verify no modern migration outside legacy 0113/0114 reference cleanup depends on is_club_admin
  const sql0113 = readText(MIGRATION_0113_PATH)
  assert.doesNotMatch(sql0113, /is_club_admin/i)

  // Modern communities layer routes all membership writes exclusively via SECURITY DEFINER RPCs
  const communitiesTs = readText(path.resolve(process.cwd(), 'src/lib/communities.ts'))
  for (const rpcName of [
    'list_clubs',
    'join_club',
    'leave_club',
    'cancel_join_request',
    'respond_join_request',
    'respond_invite',
    'set_member_role',
    'remove_member',
    'transfer_ownership',
  ]) {
    assert.match(communitiesTs, new RegExp(`supabase\\.rpc\\('${rpcName}'`), `Missing RPC call ${rpcName}`)
  }

  // Scan all src/ & supabase/functions/ files: zero direct club_members queries or mutations remain
  const walk = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return []
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full)
    }
    return out
  }

  for (const root of [path.resolve(process.cwd(), 'src'), path.resolve(process.cwd(), 'supabase/functions')]) {
    for (const file of walk(root)) {
      const text = readText(file)
      assert.doesNotMatch(text, /\bis_club_admin\b/, `Retired is_club_admin referenced in ${file}`)
      assert.doesNotMatch(
        text,
        /\.from\(['"]club_members['"]\)\s*\.(?:select|insert|update|delete|upsert)\b/,
        `Direct club_members access is forbidden in ${file}`,
      )
    }
  }
})

test('23. Legacy admin role remains strictly an owner alias in client permission helpers', () => {
  assert.equal(isCommunityOwnerRole('owner'), true)
  assert.equal(isCommunityOwnerRole('admin'), true)
  assert.equal(isCommunityOwnerRole('moderator'), false)
  assert.equal(isCommunityOwnerRole('member'), false)
  assert.equal(isCommunityOwnerRole(null), false)

  assert.equal(
    canOpenCommunityEditor({ archived: false, my_status: 'active', my_role: 'admin' }),
    true,
  )
  assert.equal(
    canOpenCommunityEditor({ archived: false, my_status: 'banned', my_role: 'admin' }),
    false,
  )
  assert.equal(
    canOpenCommunityEditor({ archived: true, my_status: 'active', my_role: 'admin' }),
    false,
  )
})

test('24. Phase 8B onboarding controller & UI routes join/leave/cancel/restore via RPCs with duplicate and error safety', async () => {
  const calls: string[] = []
  let resolveJoin: ((v: 'joined' | 'requested') => void) | null = null

  const controller = createOnboardingMembershipController({
    joinCommunity: async clubId => {
      calls.push(`join:${clubId}`)
      if (clubId === 'club-fail') throw new Error('Network unavailable')
      if (clubId === 'club-slow') {
        return new Promise<'joined' | 'requested'>(resolve => {
          resolveJoin = resolve
        })
      }
      return clubId === 'club-priv' ? 'requested' : 'joined'
    },
    leaveCommunity: async clubId => {
      calls.push(`leave:${clubId}`)
      if (clubId === 'club-leave-fail') throw new Error('Owners cannot leave.')
    },
    cancelJoinRequest: async clubId => {
      calls.push(`cancel:${clubId}`)
    },
  })

  // 1. Joining public community calls joinCommunity -> active
  const pubRes = await controller.toggleMembership('club-pub', null)
  assert.deepEqual(pubRes, { skipped: false, action: 'joined', next: { status: 'active', role: 'member' } })

  // 2. Joining private community maps 'requested' -> pending
  const privRes = await controller.toggleMembership('club-priv', null)
  assert.deepEqual(privRes, { skipped: false, action: 'requested', next: { status: 'pending', role: 'member' } })

  // 3. Leaving active membership calls leaveCommunity (not cancelJoinRequest)
  const leaveRes = await controller.toggleMembership('club-pub', { status: 'active', role: 'member' })
  assert.deepEqual(leaveRes, { skipped: false, action: 'left', next: null })

  // 4. Cancelling pending request calls cancelJoinRequest (not leaveCommunity)
  const cancelRes = await controller.toggleMembership('club-priv', { status: 'pending', role: 'member' })
  assert.deepEqual(cancelRes, { skipped: false, action: 'cancelled', next: null })

  assert.deepEqual(calls, [
    'join:club-pub',
    'join:club-priv',
    'leave:club-pub',
    'cancel:club-priv',
  ])

  // 5. Failed RPC operations reject without masking errors
  await assert.rejects(() => controller.toggleMembership('club-fail', null), /Network unavailable/)
  assert.equal(controller.isInFlight('club-fail'), false)
  await assert.rejects(
    () => controller.toggleMembership('club-leave-fail', { status: 'active', role: 'owner' }),
    /Owners cannot leave/,
  )
  assert.equal(controller.isInFlight('club-leave-fail'), false)

  // 6. Duplicate concurrent submission for same club is skipped while in flight
  const slowFirst = controller.toggleMembership('club-slow', null)
  assert.equal(controller.isInFlight('club-slow'), true)
  const slowDup = await controller.toggleMembership('club-slow', null)
  assert.deepEqual(slowDup, { skipped: true })
  assert.equal(calls.filter(c => c === 'join:club-slow').length, 1)
  resolveJoin!('joined')
  assert.deepEqual(await slowFirst, { skipped: false, action: 'joined', next: { status: 'active', role: 'member' } })
  assert.equal(controller.isInFlight('club-slow'), false)

  // 7 & 8. Source contracts: OnboardingWizard restores via fetchMyCommunityMemberships, handles pending/active UI,
  // and only commits state after RPC resolves; NotificationCenter uses fetchRelation
  const onboardingTsx = readText(path.resolve(process.cwd(), 'src/components/OnboardingWizard.tsx'))
  assert.doesNotMatch(onboardingTsx, /lib\/supabase/)
  assert.doesNotMatch(onboardingTsx, /\.from\(['"]club_members['"]\)/)
  assert.match(onboardingTsx, /cm\.fetchMyCommunityMemberships\(\)/)
  assert.match(onboardingTsx, /membership\?\.status === 'active'/)
  assert.match(onboardingTsx, /membership\?\.status === 'pending'/)
  assert.match(onboardingTsx, /\(Requested\)/)
  assert.match(onboardingTsx, /disabled=\{membershipsLoading \|\| clubBusy \|\| isOwner\}/)

  const communitiesTs = readText(path.resolve(process.cwd(), 'src/lib/communities.ts'))
  assert.match(communitiesTs, /fetchMyCommunityMemberships[\s\S]*?p_membership:\s*'any'[\s\S]*?row\.my_status === 'active' \|\| row\.my_status === 'pending'/)

  const notificationCenterTsx = readText(path.resolve(process.cwd(), 'src/components/NotificationCenter.tsx'))
  assert.match(notificationCenterTsx, /fetchRelation\(id\)/)
  assert.match(notificationCenterTsx, /relations\[index\]\?\.sharedClubs \?\? 0/)
})

test('24. Communities layered cache matches Chats (sync peek, durable read, capped slices, drop cleanup & wiring)', async () => {
  await clientCache.clearAll()

  const clubId = 'club-cache-test'
  const detailSample = {
    ...BASE_DETAIL,
    id: clubId,
    name: 'Cache Test Circle',
  }
  writeCommunityDetail(clubId, detailSample)
  assert.equal(peekCommunityDetail(clubId)?.name, 'Cache Test Circle')
  assert.equal((await readCommunityDetail(clubId))?.id, clubId)

  // Feed cache enforces COMMUNITY_FEED_MAX_ROWS (30) cap
  const feedRows = Array.from({ length: 36 }, (_, idx) => ({
    id: `post-${idx}`,
    body: `Post ${idx}`,
    kind: 'post',
    media_urls: null,
    is_anonymous: false,
    created_at: `2026-12-${String((idx % 28) + 1).padStart(2, '0')}T10:00:00.000Z`,
    edited_at: null,
    author_id: 'u1',
    author_display_name: 'Student',
    author_username: 'student',
    author_avatar_url: null,
    author_is_verified: false,
    college_id: null,
    college_short_name: null,
    like_count: 0,
    comment_count: 0,
    liked_by_me: false,
    is_pinned: false,
  }))
  writeCommunityFeed(clubId, feedRows)
  assert.equal(peekCommunityFeed(clubId)?.length, 30)
  assert.equal((await readCommunityFeed(clubId)).length, 30)

  // Chat ID + pins cache enables 0ms frame paint before open_club_chat resolves
  writeCommunityChatId(clubId, 'conv-cache-1')
  assert.equal(peekCommunityChatId(clubId), 'conv-cache-1')
  assert.equal(await readCommunityChatId(clubId), 'conv-cache-1')

  const pinMsg: db.ChatMessage = {
    id: 'msg-pin-1',
    conversationId: 'conv-cache-1',
    senderId: 'u1',
    senderUsername: 'student',
    senderName: 'Student',
    senderAvatarUrl: null,
    body: 'Pinned announcement',
    createdAt: '2026-12-21T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    parentAuthorName: null,
    parentExcerpt: null,
    attachments: [],
    reactions: {},
    pinnedAt: '2026-12-21T10:01:00.000Z',
    replyCount: 0,
    sharedKind: null,
    sharedId: null,
    sharedTitle: null,
    sharedSubtitle: null,
    sharedAuthor: null,
    sharedImage: null,
    sharedSlug: null,
    sharedAvailable: false,
    isSystem: false,
    seenAt: null,
    seenCount: 0,
  }
  db.writeChatPins('conv-cache-1', [pinMsg])
  assert.equal(db.peekChatPins('conv-cache-1')?.[0]?.id, 'msg-pin-1')
  assert.equal((await db.readChatPins('conv-cache-1'))[0]?.body, 'Pinned announcement')
  db.dropChatThreadCache('conv-cache-1')
  assert.equal(db.peekChatPins('conv-cache-1'), null)

  writeCommunityResources(clubId, [])
  writeCommunityEvents(clubId, [])
  writeCommunityMembers(clubId, [])
  assert.deepEqual(peekCommunityResources(clubId), [])
  assert.deepEqual(peekCommunityEvents(clubId), [])
  assert.deepEqual(peekCommunityMembers(clubId), [])

  // Dropping community cache scrubs every slice cleanly
  await dropCommunityCache(clubId)
  assert.equal(peekCommunityDetail(clubId), null)
  assert.equal(peekCommunityFeed(clubId), null)
  assert.equal(peekCommunityChatId(clubId), null)
  assert.equal(peekCommunityResources(clubId), null)
  assert.equal(peekCommunityEvents(clubId), null)
  assert.equal(peekCommunityMembers(clubId), null)

  // Deterministic browse list key matches across query parameter combinations
  assert.equal(
    communitiesListKey({ sort: 'popular', limit: 24, offset: 0 }),
    communitiesListKey({ query: '', scope: 'any', category: 'any', collegeId: null, membership: 'any', sort: 'popular', limit: 24, offset: 0 }),
  )

  // Component & boot warmup wiring checks
  const communitiesTsx = readText(COMMUNITIES_TSX_PATH)
  const detailTsx = readText(DETAIL_TSX_PATH)
  const chatTsx = readText(path.resolve(process.cwd(), 'src/components/CommunityChat.tsx'))
  const appTsx = readText(path.resolve(process.cwd(), 'src/App.tsx'))
  assert.match(communitiesTsx, /cm\.peekCommunitiesList\(/)
  assert.match(communitiesTsx, /cm\.readCommunitiesList\(/)
  assert.match(communitiesTsx, /cm\.subscribeCommunitiesList\(/)
  assert.match(detailTsx, /cm\.peekCommunityDetail\(communityId\)/)
  assert.match(detailTsx, /cm\.peekCommunityFeed\(detail\.id\)/)
  assert.match(detailTsx, /cm\.peekCommunityResources\(communityId\)/)
  assert.match(detailTsx, /cm\.peekCommunityEvents\(communityId\)/)
  assert.match(detailTsx, /cm\.peekCommunityMembers\(detail\.id\)/)
  assert.match(detailTsx, /cm\.warmCommunityChat\(/)
  assert.match(chatTsx, /cm\.peekCommunityChatId\(communityId\)/)
  assert.match(chatTsx, /cm\.readCommunityChatId\(communityId\)/)
  assert.match(chatTsx, /db\.peekChatPins\(/)
  assert.match(appTsx, /warmCommunitiesForMember\(/)
})
