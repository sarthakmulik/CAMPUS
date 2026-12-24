import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { NotificationActor, NotificationItem } from './db'
import {
  clearSignedMediaSession,
  prefetchSignedMedia,
  refreshSignedMedia,
  resolveSignedMediaList,
  setExternalMediaSignerForTest,
} from './signedMedia'
import {
  computeNotificationUnreadChipCount,
  createNotificationRequestTracker,
  decorateNotificationRows,
  isNotificationImageUrl,
  mergeNotificationLists,
  shouldSyncUnreadCountFromServer,
} from './notificationHelpers'
import {
  assertMarketplaceImagesForOwner,
  evaluateAuthorizeMediaAccess,
  evaluateCanViewCareerResumeObject,
  evaluateCanViewMediaObject,
  evaluateStorageMediaRead,
  MARKETPLACE_MAX_IMAGE_BYTES,
  parseMarketplaceMediaUrl,
  type MarketplaceMediaOriginConfig,
  type SimMediaState,
  validateMarketplaceImageFile,
} from './marketplaceMediaAuth'
import {
  createListing,
  type MarketplaceClientLike,
  updateListing,
  uploadListingImage,
} from './marketplace'

const ROOT = resolve(import.meta.dirname, '../..')

function makeNotification(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: overrides.id ?? 'n-1',
    type: overrides.type ?? 'post_like',
    entityType: overrides.entityType ?? 'post',
    entityId: overrides.entityId ?? 'p-1',
    metadata: overrides.metadata ?? { kind: 'post' },
    readAt: overrides.readAt === undefined ? null : overrides.readAt,
    createdAt: overrides.createdAt ?? '2026-12-20T10:00:00.000Z',
    slug: overrides.slug ?? null,
    title: overrides.title ?? null,
    actor: overrides.actor === undefined
      ? { id: 'u-2', username: 'alice', name: 'Alice', avatar: null }
      : overrides.actor,
  }
}

function testGroupKey(item: NotificationItem): string | null {
  if (item.type === 'post_like' || item.type === 'post_repost' || item.type === 'post_comment') {
    const postId = (item.metadata.post_id as string | undefined) ?? item.entityId
    return postId ? `${item.type}:${postId}` : null
  }
  if (item.type === 'chat_message' && item.entityId) return `chat:${item.entityId}`
  return null
}

function testFormatRowText(
  item: NotificationItem,
  actors: NotificationActor[],
  _count: number,
  entityTitle: string | null,
): { title: string; detail: string | null } {
  const lead = actors[0]?.name || actors[0]?.username || 'Someone'
  if (item.type === 'post_like') return { title: `${lead} liked your ${item.metadata.kind === 'reel' ? 'reel' : 'post'}`, detail: null }
  if (item.type === 'chat_message') return { title: `New message from ${lead}`, detail: null }
  if (item.type === 'post_comment') return { title: `${lead} commented on your post`, detail: null }
  return { title: entityTitle || `${lead} interacted`, detail: null }
}

test('QA-001: mergeNotificationLists reconciles unread items missed by capped all query', () => {
  const pageAll = [
    makeNotification({ id: 'n-3', readAt: '2026-12-20T11:00:00.000Z', createdAt: '2026-12-20T10:05:00.000Z' }),
    makeNotification({ id: 'n-2', readAt: null, createdAt: '2026-12-20T10:02:00.000Z' }),
  ]
  const unreadExtra = [
    makeNotification({ id: 'n-2', readAt: null, createdAt: '2026-12-20T10:02:00.000Z' }),
    makeNotification({ id: 'n-1', readAt: null, createdAt: '2026-12-19T09:00:00.000Z' }),
  ]
  const merged = mergeNotificationLists(pageAll, unreadExtra)
  assert.deepEqual(merged.map(item => item.id), ['n-3', 'n-2', 'n-1'])
})

test('QA-001: decorateNotificationRows tolerates malformed metadata, null actor, and video thumbs', () => {
  const badMeta = null as unknown as Record<string, unknown>
  const rows = decorateNotificationRows(
    [
      makeNotification({
        id: 'n-bad-meta',
        type: 'post_like',
        entityId: 'post-vid',
        metadata: badMeta,
        actor: null,
      }),
      makeNotification({
        id: 'n-video-thumb',
        type: 'post_comment',
        entityId: 'post-cat',
        metadata: {
          kind: 'reel',
          thumb: 'https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/uid/clip.mp4',
        },
      }),
      makeNotification({
        id: 'n-image-thumb',
        type: 'post_comment',
        entityId: 'post-img',
        metadata: {
          kind: 'post',
          thumb: 'https://ik.imagekit.io/demo/campus/public/posts/u1/thumb.webp',
        },
      }),
    ],
    item => item.entityId,
    (item, actors) => {
      const lead = actors[0]?.name || 'Someone'
      return {
        title: `${lead} liked your ${item.metadata.kind === 'reel' ? 'reel' : 'post'}`,
        detail: null,
      }
    },
  )

  assert.equal(rows.length, 3)
  assert.equal(rows[0]?.title, 'Someone liked your post')
  assert.equal(rows[1]?.thumb, null)
  assert.equal(rows[2]?.thumb, 'https://ik.imagekit.io/demo/campus/public/posts/u1/thumb.webp')
  assert.equal(isNotificationImageUrl('https://example.com/clip.MP4?token=1'), false)
  assert.equal(isNotificationImageUrl('https://ik.imagekit.io/demo/photo.webp'), true)
})

test('REG-001: 8 unread records grouped into 6 display rows report 8 in both All and Unread tabs', () => {
  // Reproduces Student B shape: 3 unread post_like rows collapsed to 1 row + 5 single unread rows = 6 rows for 8 records.
  const unread8: NotificationItem[] = [
    makeNotification({ id: 'like-1', type: 'post_like', entityId: 'post-shared', metadata: { post_id: 'post-shared' }, actor: { id: 'a1', username: 'u1', name: 'U1', avatar: null }, createdAt: '2026-12-20T10:08:00.000Z' }),
    makeNotification({ id: 'like-2', type: 'post_like', entityId: 'post-shared', metadata: { post_id: 'post-shared' }, actor: { id: 'a2', username: 'u2', name: 'U2', avatar: null }, createdAt: '2026-12-20T10:07:00.000Z' }),
    makeNotification({ id: 'like-3', type: 'post_like', entityId: 'post-shared', metadata: { post_id: 'post-shared' }, actor: { id: 'a3', username: 'u3', name: 'U3', avatar: null }, createdAt: '2026-12-20T10:06:00.000Z' }),
    makeNotification({ id: 'single-1', type: 'post_like', entityId: 'post-2', metadata: { post_id: 'post-2' }, createdAt: '2026-12-20T10:05:00.000Z' }),
    makeNotification({ id: 'single-2', type: 'post_like', entityId: 'post-3', metadata: { post_id: 'post-3' }, createdAt: '2026-12-20T10:04:00.000Z' }),
    makeNotification({ id: 'single-3', type: 'post_like', entityId: 'post-4', metadata: { post_id: 'post-4' }, createdAt: '2026-12-20T10:03:00.000Z' }),
    makeNotification({ id: 'single-4', type: 'chat_message', entityId: 'chat-1', createdAt: '2026-12-20T10:02:00.000Z' }),
    makeNotification({ id: 'single-5', type: 'post_comment', entityId: 'post-5', metadata: { post_id: 'post-5' }, createdAt: '2026-12-20T10:01:00.000Z' }),
  ]
  const unreadRows = decorateNotificationRows(unread8, testGroupKey, testFormatRowText)
  assert.equal(unreadRows.length, 6)
  assert.equal(unreadRows[0]?.unreadCount, 3)

  // With parent unread count loaded (8) AND before parent count loads (undefined), Unread and All both show 8.
  assert.equal(computeNotificationUnreadChipCount(unreadRows, 'unread', 8, false), 8)
  assert.equal(computeNotificationUnreadChipCount(unreadRows, 'unread', undefined, false), 8)
  assert.equal(computeNotificationUnreadChipCount(unreadRows, 'all', 8, false), 8)
  assert.equal(computeNotificationUnreadChipCount(unreadRows, 'all', undefined, false), 8)

  // Category sub-filters remain scoped to their matching unread records (e.g. Messages = 1).
  const msgRows = unreadRows.filter(r => r.head.type === 'chat_message')
  assert.equal(computeNotificationUnreadChipCount(msgRows, 'message', 8, false), 1)
})

test('REG-001: all unread records represented alongside read rows, zero unread, and refresh transitions', () => {
  const mixedItems: NotificationItem[] = [
    makeNotification({ id: 'u-a', type: 'post_like', entityId: 'p-a', metadata: { post_id: 'p-a' }, readAt: null, createdAt: '2026-12-20T12:00:00.000Z' }),
    makeNotification({ id: 'u-b', type: 'post_like', entityId: 'p-a', metadata: { post_id: 'p-a' }, readAt: null, createdAt: '2026-12-20T11:59:00.000Z' }),
    makeNotification({ id: 'r-1', type: 'follow', entityId: null, readAt: '2026-12-20T10:00:00.000Z', createdAt: '2026-12-20T09:00:00.000Z' }),
  ]
  const mixedRows = decorateNotificationRows(mixedItems, testGroupKey, testFormatRowText)
  assert.equal(mixedRows.length, 2)
  assert.equal(computeNotificationUnreadChipCount(mixedRows, 'all', 2, false), 2)
  assert.equal(computeNotificationUnreadChipCount(mixedRows.filter(r => r.unread), 'unread', 2, false), 2)

  // Zero unread records -> 0 on both All and Unread.
  const allReadRows = decorateNotificationRows(
    mixedItems.map(item => ({ ...item, readAt: '2026-12-20T13:00:00.000Z' })),
    testGroupKey,
    testFormatRowText,
  )
  assert.equal(computeNotificationUnreadChipCount(allReadRows, 'all', 0, false), 0)
  assert.equal(computeNotificationUnreadChipCount([], 'unread', 0, false), 0)

  // Refresh changes authoritative unread count from 8 -> 5 -> 0 (or upward 0 -> 3) in lockstep with sidebar badge.
  assert.equal(computeNotificationUnreadChipCount(mixedRows, 'unread', 8, false), 8)
  assert.equal(computeNotificationUnreadChipCount(mixedRows, 'unread', 5, false), 5)
  assert.equal(computeNotificationUnreadChipCount(mixedRows, 'unread', 0, false), 0)
  assert.equal(computeNotificationUnreadChipCount(allReadRows, 'all', 3, false), 3)

  // Local Mark all read zeroes chip until refresh finishes.
  assert.equal(
    computeNotificationUnreadChipCount(
      mixedRows.map(row => ({ ...row, unread: false, unreadCount: 0 })),
      'unread',
      2,
      true,
    ),
    0,
  )
})

test('QA-001: NotificationCenter guards blank identity and does not re-read clientCache or subscribe initial tick', () => {
  const ncSrc = readFileSync(resolve(ROOT, 'src/components/NotificationCenter.tsx'), 'utf8')
  const appSrc = readFileSync(resolve(ROOT, 'src/App.tsx'), 'utf8')
  const dbSrc = readFileSync(resolve(ROOT, 'src/lib/db.ts'), 'utf8')

  assert.match(ncSrc, /if \(!userId\)/)
  assert.doesNotMatch(ncSrc, /clientCache\.(peek|get|set)/)
  assert.match(appSrc, /if \(event === 'subscribed'\) return/)
  assert.match(appSrc, /unreadCount=\{unreadNotifsLoaded \? unreadNotifs : undefined\}/)
  assert.match(dbSrc, /Array\.isArray\(data\)/)
})

test('REG-002: App.tsx stabilizes flash & counts callback and NotificationCenter isolates fetchPage deps from callbacks', () => {
  const ncSrc = readFileSync(resolve(ROOT, 'src/components/NotificationCenter.tsx'), 'utf8')
  const appSrc = readFileSync(resolve(ROOT, 'src/App.tsx'), 'utf8')

  // App passes memoized callbacks instead of inline per-render closures
  assert.match(appSrc, /const flash = useCallback\(\(message: string\) => \{[\s\S]*?\}, \[\]\)/)
  assert.match(appSrc, /const handleNotificationCountsChanged = useCallback\(\(\) => \{\s*setBellRefetch\(n => n \+ 1\)\s*\}, \[\]\)/)
  assert.match(appSrc, /onCountsChanged=\{handleNotificationCountsChanged\}/)

  // NotificationCenter keeps callbacks & unreadCount in refs and scopes fetchPage strictly to query inputs
  assert.match(ncSrc, /const notifyRef = useRef\(notify\)/)
  assert.match(ncSrc, /const onCountsChangedRef = useRef\(onCountsChanged\)/)
  assert.match(ncSrc, /const unreadCountRef = useRef\(unreadCount\)/)
  assert.match(ncSrc, /\}, \[filter, configured, userId\]\)\s*\r?\n\s*useEffect\(\(\) => \{\s*setRows\(\[\]\); setEverLoaded\(false\); setMore\(false\); itemsRef\.current = \[\]\s*void fetchPage\(true, 0\)\s*\}, \[fetchPage\]\)/)
})

test('REG-002: count sync, duplicate suppression, stale tab isolation, failure recovery, and intentional refresh behave safely', () => {
  // 1 & 2. Matching parent count -> zero extra sync; mismatched count syncs once and stops
  assert.equal(shouldSyncUnreadCountFromServer('all', 8, 50, 8), false)
  assert.equal(shouldSyncUnreadCountFromServer('unread', 8, 50, 8), false)
  assert.equal(shouldSyncUnreadCountFromServer('unread', 8, 50, 7), true)
  assert.equal(shouldSyncUnreadCountFromServer('unread', 8, 50, undefined), false)
  assert.equal(shouldSyncUnreadCountFromServer('message', 1, 50, 8), false)

  // 3. Repeated non-forced calls for the same key do not issue duplicate fetches
  const tracker = createNotificationRequestTracker()
  const id1 = tracker.begin('u1:all:replace', false)
  assert.equal(id1, 1)
  assert.equal(tracker.begin('u1:all:replace', false), null)
  assert.equal(tracker.isCurrent(id1!), true)

  // 4. Switching All -> Unread invalidates older in-flight All request
  const id2 = tracker.begin('u1:unread:replace', false)
  assert.equal(id2, 2)
  assert.equal(tracker.isCurrent(id1!), false)
  assert.equal(tracker.isCurrent(id2!), true)
  // Stale All finish must not wipe Unread's in-flight lock
  tracker.finish(id1!, 'u1:all:replace')
  assert.equal(tracker.begin('u1:unread:replace', false), null)

  // 5. Completed/failed request releases lock so subsequent retry runs cleanly
  tracker.finish(id2!, 'u1:unread:replace')
  const id3 = tracker.begin('u1:unread:replace', false)
  assert.equal(id3, 3)

  // 6. Intentional force refresh (liveTick / Try again) runs even while another fetch is active
  const id4 = tracker.begin('u1:unread:replace', true)
  assert.equal(id4, 4)
  assert.equal(tracker.isCurrent(id3!), false)
  assert.equal(tracker.isCurrent(id4!), true)
})

test('QA-002: failed media signing enters negative-cache cooldown to stop HTTP 400 retry storms', async () => {
  clearSignedMediaSession()
  let calls = 0
  setExternalMediaSignerForTest(async () => {
    calls += 1
    return null
  })
  try {
    const restrictedUrl = 'https://s3.us-west-004.backblazeb2.com/campus/posts/public/d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4'
    const first = await resolveSignedMediaList([restrictedUrl], 'post-1')
    assert.equal(first.ready, true)
    assert.equal(first.blocked, true)
    assert.equal(first.urls[0], '')
    assert.equal(calls, 1)

    // Repeat resolves and prefetches during cooldown do not hammer the backend signer.
    const second = await resolveSignedMediaList([restrictedUrl], 'post-1')
    prefetchSignedMedia([restrictedUrl], 6, 'post-1')
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
    assert.equal(second.blocked, true)
    assert.equal(calls, 1)

    // Explicit manual refresh clears cooldown and retries once.
    setExternalMediaSignerForTest(async () => {
      calls += 1
      return { url: `${restrictedUrl}?signed=1`, expiresIn: 900 }
    })
    const refreshed = await refreshSignedMedia(restrictedUrl, 'post-1')
    assert.equal(calls, 2)
    assert.equal(refreshed, `${restrictedUrl}?signed=1`)
  } finally {
    setExternalMediaSignerForTest(undefined)
    clearSignedMediaSession()
  }
})

test('QA-002: public ImageKit media bypasses signing cleanly', async () => {
  clearSignedMediaSession()
  let calls = 0
  setExternalMediaSignerForTest(async () => {
    calls += 1
    return null
  })
  try {
    const pubUrl = 'https://ik.imagekit.io/campus/campus/public/posts/u1/pic.webp'
    const resolved = await resolveSignedMediaList([pubUrl], 'post-pub')
    assert.equal(resolved.ready, true)
    assert.equal(resolved.blocked, false)
    assert.equal(resolved.urls[0], pubUrl)
    assert.equal(calls, 0)
  } finally {
    setExternalMediaSignerForTest(undefined)
    clearSignedMediaSession()
  }
})

test('QA-003: dead Clubs scaffold entry is removed from navigation and remapped to live Communities', () => {
  const deskSrc = readFileSync(resolve(ROOT, 'src/components/DesktopChrome.tsx'), 'utf8')
  const appSrc = readFileSync(resolve(ROOT, 'src/App.tsx'), 'utf8')

  assert.doesNotMatch(deskSrc, /'Clubs'/)
  assert.doesNotMatch(deskSrc, /Clubs:/)
  assert.doesNotMatch(appSrc, /\{\s*label:\s*'Clubs'/)
  assert.doesNotMatch(appSrc, /'Clubs'\s*:\s*\{\s*icon:\s*BookOpen/)
  assert.match(appSrc, /rawLabel === 'Clubs'\s*\?\s*'Communities'/)
})

test('Pass 5 / static SQL shape check: migration 0123 preserves 42P17 ATS recursion helpers & policies', () => {
  const sql0123 = readFileSync(resolve(ROOT, 'supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql'), 'utf8')

  for (const fn of [
    'is_application_applicant',
    'has_applied_to_opportunity',
    'has_interview_access_for_application',
    'can_view_career_resume_object',
  ]) {
    const blockMatch = sql0123.match(new RegExp(`create or replace function public\\.${fn}\\([\\s\\S]*?\\$\\$;`, 'i'))
    assert.ok(blockMatch, `0123 must define public.${fn}`)
    const block = blockMatch![0]
    assert.match(block, /security definer/i)
    assert.match(block, /set search_path = ''/i)
    assert.doesNotMatch(block, /p_user\b/i, `${fn} must bind strictly to auth.uid() rather than caller-supplied p_user`)
    assert.match(sql0123, new RegExp(`revoke all on function public\\.${fn}\\([^)]+\\) from public, anon;`, 'i'))
    assert.match(sql0123, new RegExp(`grant execute on function public\\.${fn}\\([^)]+\\) to authenticated;`, 'i'))
  }

  const appPolicy = sql0123.match(/create policy "opp_applications_select_policy"[\s\S]*?;/i)?.[0] ?? ''
  assert.ok(appPolicy)
  assert.match(appPolicy, /public\.has_interview_access_for_application\(id\)/)
  assert.doesNotMatch(appPolicy, /from public\.opportunity_interviews/i)

  const intPolicy = sql0123.match(/create policy "opp_interviews_select_authorized"[\s\S]*?;/i)?.[0] ?? ''
  assert.ok(intPolicy)
  assert.match(intPolicy, /public\.is_application_applicant\(application_id\)/)
  assert.doesNotMatch(intPolicy, /from public\.opportunity_applications/i)

  for (const pol of [
    'opp_app_history_select_authorized',
    'opp_assessments_select_authorized',
    'opp_assess_subs_select_authorized',
    'opp_app_msgs_select_authorized',
  ]) {
    const polSql = sql0123.match(new RegExp(`create policy "${pol}"[\\s\\S]*?;`, 'i'))?.[0] ?? ''
    assert.ok(polSql, `0123 must update policy ${pol}`)
    assert.doesNotMatch(polSql, /from public\.opportunity_applications/i, `${pol} must not recurse into opportunity_applications RLS`)
  }

  const resumePol = sql0123.match(/create policy "career_resumes_select_authorized"[\s\S]*?;/i)?.[0] ?? ''
  assert.ok(resumePol)
  assert.match(resumePol, /bucket_id = 'career-resumes'/)
  assert.match(resumePol, /public\.can_view_career_resume_object\(storage\.objects\.name\)/)
  assert.doesNotMatch(resumePol, /from public\.opportunity_applications/i)
})

test('Pass 7 / static SQL shape check: migration 0123 closes P6-01 through P6-08 cleanly without weakening ATS or buckets', () => {
  const sql0123 = readFileSync(resolve(ROOT, 'supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql'), 'utf8')

  // Must never make private buckets public
  assert.doesNotMatch(sql0123, /update storage\.buckets\s+set public\s*=\s*true/i)

  // F-02 prevention: 0123 must NOT touch authorize_media_access (0119 remains posts/ads/events only)
  assert.doesNotMatch(sql0123, /create or replace function public\.authorize_media_access/i)

  // P6-05: legacy 0121 ATS p_user helpers enforce p_user = auth.uid() (eliminates cross-user boolean oracle)
  for (const fn of [
    'can_access_application',
    'can_access_interview',
    'is_verified_placement_cell_member',
    'can_placement_cell_view_application',
  ]) {
    const blockMatch = sql0123.match(new RegExp(`create or replace function public\\.${fn}\\([\\s\\S]*?\\$\\$;`, 'i'))
    assert.ok(blockMatch, `0123 must harden legacy helper public.${fn}`)
    const block = blockMatch![0]
    assert.match(block, /p_user\s*=\s*auth\.uid\(\)/i, `${fn} must reject caller-supplied p_user <> auth.uid()`)
    assert.match(block, /set search_path = ''/i)
  }

  // N-01 & F-01 prevention: can_view_media_object uses verified marketplace_media_assets (no storage.objects self-join)
  const mediaFn = sql0123.match(/create or replace function public\.can_view_media_object[\s\S]*?\$\$;/i)?.[0] ?? ''
  assert.ok(mediaFn)
  assert.match(mediaFn, /set search_path = ''/i)
  assert.match(mediaFn, /from public\.marketplace_media_assets a/i)
  assert.match(mediaFn, /a\.verified_mime in \('image\/jpeg', 'image\/png', 'image\/webp', 'image\/gif'\)/i)
  assert.match(mediaFn, /a\.verified_bytes between 1 and 5242880/i)
  assert.doesNotMatch(mediaFn, /from storage\.objects|join storage\.objects/i, 'can_view_media_object must not query storage.objects internally (N-01)')
  assert.doesNotMatch(mediaFn, /unnest\s*\(\s*coalesce\s*\(\s*l\.images/i)

  // P6-02/P6-03/P6-04: drop/forbid client-direct register_marketplace_media_asset; service_role-only admin_register_verified_marketplace_asset
  assert.match(sql0123, /drop function if exists public\.register_marketplace_media_asset/i)
  assert.match(sql0123, /drop function if exists public\.verify_and_upsert_marketplace_asset/i)
  assert.match(sql0123, /create or replace function public\.admin_register_verified_marketplace_asset/i)
  assert.match(sql0123, /revoke all on function public\.admin_register_verified_marketplace_asset[\s\S]*from public, anon, authenticated;/i)
  assert.match(sql0123, /grant execute on function public\.admin_register_verified_marketplace_asset[\s\S]*to service_role;/i)

  // P6-04: sync_listing_media_assets MUST NOT auto-upsert unregistered assets
  const syncFn = sql0123.match(/create or replace function public\.sync_listing_media_assets[\s\S]*?\$\$;/i)?.[0] ?? ''
  assert.ok(syncFn)
  assert.doesNotMatch(syncFn, /verify_and_upsert_marketplace_asset|insert into public\.marketplace_media_assets/i)

  // P6-06: consistent 5 MiB (5242880) cap & service_role-granted config function
  assert.match(sql0123, /max_image_bytes integer not null default 5242880 check \(max_image_bytes between 1024 and 5242880\)/i)
  assert.match(sql0123, /grant execute on function public\.configure_marketplace_media_origin[\s\S]*to service_role;/i)

  // P6-07: backfill_marketplace_media_assets refreshes canonical URLs and returns JSONB diagnostics
  const backfillFn = sql0123.match(/create or replace function public\.backfill_marketplace_media_assets[\s\S]*?\$\$;/i)?.[0] ?? ''
  assert.ok(backfillFn)
  assert.match(backfillFn, /returns jsonb/i)
  assert.match(backfillFn, /visible_media_storage_objects/i)

  // P6-08: college-audience listings reject public ImageKit URLs
  const payloadFn = sql0123.match(/create or replace function public\.assert_listing_payload[\s\S]*?\$\$;/i)?.[0] ?? ''
  assert.ok(payloadFn)
  assert.match(payloadFn, /p_audience = 'college' and v_provider = 'imagekit'/i)
})

test('Pass 6 / executable client & pinning check: pins exact Supabase origin & ImageKit tenant and fails closed otherwise', () => {
  const ownerId = '11111111-1111-4111-8111-111111111111'
  const victimId = '22222222-2222-4222-8222-222222222222'
  const pinnedCfg: MarketplaceMediaOriginConfig = {
    supabaseOrigin: 'https://campusprod1234567890.supabase.co',
    imagekitUrlEndpoint: 'https://ik.imagekit.io/campusofficial',
    allowLocalhost: false,
  }

  // File validation accepts supported formats within 5 MB and rejects SVG/HEIC/oversize/empty
  assert.equal(validateMarketplaceImageFile({ name: 'book.jpg', type: 'image/jpeg', size: 1024 }), null)
  assert.equal(validateMarketplaceImageFile({ name: 'desk.webp', type: 'image/webp', size: 2048 }), null)
  assert.ok(validateMarketplaceImageFile({ name: 'xss.svg', type: 'image/svg+xml', size: 512 }))
  assert.ok(validateMarketplaceImageFile({ name: 'photo.heic', type: 'image/heic', size: 512 }))
  assert.ok(validateMarketplaceImageFile({ name: 'huge.png', type: 'image/png', size: MARKETPLACE_MAX_IMAGE_BYTES + 1 }))
  assert.ok(validateMarketplaceImageFile({ name: 'empty.jpg', type: 'image/jpeg', size: 0 }))

  // Pinned URLs parse cleanly and normalize `/authenticated/` -> `/public/` canonical path
  const ownSupabaseUrl = `https://campusprod1234567890.supabase.co/storage/v1/object/public/media/${ownerId}/item-1.jpg`
  const ownAuthSupabaseUrl = `https://campusprod1234567890.supabase.co/storage/v1/object/authenticated/media/${ownerId}/item-1.jpg`
  const ownIkUrl = `https://ik.imagekit.io/campusofficial/campus/public/marketplace/${ownerId}/post-123.webp`
  assert.deepEqual(parseMarketplaceMediaUrl(ownSupabaseUrl, pinnedCfg), {
    provider: 'supabase',
    objectKey: `${ownerId}/item-1.jpg`,
    ownerId,
    canonicalUrl: ownSupabaseUrl,
  })
  assert.deepEqual(parseMarketplaceMediaUrl(ownAuthSupabaseUrl, pinnedCfg), {
    provider: 'supabase',
    objectKey: `${ownerId}/item-1.jpg`,
    ownerId,
    canonicalUrl: ownSupabaseUrl,
  })
  assert.deepEqual(parseMarketplaceMediaUrl(ownIkUrl, pinnedCfg), {
    provider: 'imagekit',
    objectKey: `/campus/public/marketplace/${ownerId}/post-123.webp`,
    ownerId,
    canonicalUrl: ownIkUrl,
  })

  // N-02: Fails closed when config missing, different *.supabase.co project, external ImageKit tenant, or localhost
  assert.equal(parseMarketplaceMediaUrl(ownSupabaseUrl, {}), null, 'unconfigured supabaseOrigin must fail closed')
  assert.equal(parseMarketplaceMediaUrl(ownIkUrl, { supabaseOrigin: pinnedCfg.supabaseOrigin }), null, 'unconfigured imagekit endpoint must fail closed')
  assert.equal(
    parseMarketplaceMediaUrl(`https://otherproject12345678.supabase.co/storage/v1/object/public/media/${ownerId}/item-1.jpg`, pinnedCfg),
    null,
    'foreign supabase project host must be rejected',
  )
  assert.equal(
    parseMarketplaceMediaUrl(`https://ik.imagekit.io/attacker/campus/public/posts/${ownerId}/tracker.webp`, pinnedCfg),
    null,
    'external ImageKit tenant must be rejected',
  )
  assert.equal(
    parseMarketplaceMediaUrl(`http://127.0.0.1:54321/storage/v1/object/public/media/${ownerId}/item-1.jpg`, pinnedCfg),
    null,
    'localhost rejected when allowLocalhost is false',
  )

  // Rejects userinfo, encoded chars, restricted ImageKit, Backblaze B2, foreign hosts, query/hash, traversal
  assert.equal(parseMarketplaceMediaUrl(`https://user:pass@campusprod1234567890.supabase.co/storage/v1/object/public/media/${ownerId}/item.jpg`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`${ownSupabaseUrl.replace('item-1', 'item%2d1')}`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`https://ik.imagekit.io/campusofficial/campus/restricted/posts/${ownerId}/secret.webp`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`https://s3.us-west-004.backblazeb2.com/campus-private/posts/college/${ownerId}/clip.mp4`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`https://evil.example.com/storage/v1/object/public/media/${ownerId}/item.jpg`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`${ownSupabaseUrl}?token=forged`, pinnedCfg), null)
  assert.equal(parseMarketplaceMediaUrl(`${ownSupabaseUrl}#frag`, pinnedCfg), null)
  assert.equal(
    parseMarketplaceMediaUrl(`https://campusprod1234567890.supabase.co/storage/v1/object/public/media/${ownerId}/../${victimId}/item.jpg`, pinnedCfg),
    null,
  )

  // Ownership check blocks cross-user image references while allowing own uploads
  assert.equal(assertMarketplaceImagesForOwner([ownSupabaseUrl, ownIkUrl], ownerId, pinnedCfg).length, 2)
  assert.throws(
    () => assertMarketplaceImagesForOwner(
      [`https://campusprod1234567890.supabase.co/storage/v1/object/public/media/${victimId}/private.jpg`],
      ownerId,
      pinnedCfg,
    ),
    /belong to your own uploads/i,
  )
})

test('Pass 7 / executable client upload, verification & fail-closed listing check: routes through marketplace-media-verify and enforces college privacy', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const assetUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const supabaseOrigin = 'https://campusprod1234567890.supabase.co'
  const ikEndpoint = 'https://ik.imagekit.io/campusofficial'
  const originConfig: MarketplaceMediaOriginConfig = {
    supabaseOrigin,
    imagekitUrlEndpoint: ikEndpoint,
  }
  const ownSupabaseUrl = `${supabaseOrigin}/storage/v1/object/public/media/${alice}/book.jpg`
  const ownIkUrl = `${ikEndpoint}/campus/public/marketplace/${alice}/marketplace-1234.png`
  const fileStub = new File([new Uint8Array(2048)], 'book.jpg', { type: 'image/jpeg' })

  function makeMockClient(overrides: {
    authUserId?: string | null
    authError?: unknown
    accessToken?: string | null
    rpcImpl?: (fn: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>
  } = {}): MarketplaceClientLike {
    const authUserId = overrides.authUserId === undefined ? alice : overrides.authUserId
    const accessToken = overrides.accessToken === undefined ? 'jwt-alice' : overrides.accessToken
    return {
      auth: {
        getUser: async () => ({
          data: { user: authUserId ? { id: authUserId } : null },
          error: overrides.authError ?? null,
        }),
        getSession: async () => ({
          data: { session: accessToken ? { access_token: accessToken } : null },
          error: null,
        }),
      },
      rpc: overrides.rpcImpl ?? (async () => ({ data: 'slug-ok', error: null })),
    }
  }

  // 1. Fail closed when Edge verification returns 404/500/413/415 (never returns uploaded URL!)
  const intentPath = `${alice}/marketplace/12121212-1212-4121-8121-121212121212.jpg`
  const intentUrl = `${supabaseOrigin}/storage/v1/object/public/media/${intentPath}`
  const intentId = '23232323-2323-4232-8232-232323232323'
  for (const [status, code] of [[404, 'object_not_found'], [413, 'file_too_large'], [415, 'invalid_image_content'], [500, 'server_misconfigured']] as const) {
    await assert.rejects(
      () => uploadListingImage(alice, fileStub, {
        client: makeMockClient(),
        supabaseUrl: supabaseOrigin,
        supabaseAnonKey: 'anon-key',
        hybridEnabled: false,
        audience: 'college',
        originConfig,
        uploadFn: async (_uid, _f, objectPath) => ({
          url: `${supabaseOrigin}/storage/v1/object/public/media/${objectPath}`,
        }),
        fetchFn: async (_input, init) => {
          const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { action?: string } : {}
          if (parsed.action === 'init_supabase_upload') {
            return new Response(JSON.stringify({ ok: true, intentId, objectKey: intentPath, canonicalUrl: intentUrl }), { status: 200 })
          }
          return new Response(JSON.stringify({ error: code }), { status })
        },
      }),
      /5 MB|valid JPEG|verification failed/i,
    )
  }

  // 2. Fail closed when Edge verification returns unexpected / non-UUID assetId or untrusted tenant URL
  await assert.rejects(
    () => uploadListingImage(alice, fileStub, {
      client: makeMockClient(),
      supabaseUrl: supabaseOrigin,
      supabaseAnonKey: 'anon-key',
      hybridEnabled: false,
      audience: 'college',
      originConfig,
      uploadFn: async (_uid, _f, objectPath) => ({
        url: `${supabaseOrigin}/storage/v1/object/public/media/${objectPath}`,
      }),
      fetchFn: async (_input, init) => {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { action?: string } : {}
        if (parsed.action === 'init_supabase_upload') {
          return new Response(JSON.stringify({ ok: true, intentId, objectKey: intentPath, canonicalUrl: intentUrl }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true, assetId: 'bad-id', canonicalUrl: intentUrl }), { status: 200 })
      },
    }),
    /Could not verify marketplace image registration/i,
  )

  // 3. Missing access token fails closed before touching uploadFn
  let uploadCalled = false
  await assert.rejects(
    () => uploadListingImage(alice, fileStub, {
      client: makeMockClient({ accessToken: null }),
      supabaseUrl: supabaseOrigin,
      supabaseAnonKey: 'anon-key',
      originConfig,
      uploadFn: async () => {
        uploadCalled = true
        return { url: ownSupabaseUrl }
      },
    }),
    /Sign in again/i,
  )
  assert.equal(uploadCalled, false)

  // 4. Mismatched session vs caller userId fails closed before touching uploadFn
  await assert.rejects(
    () => uploadListingImage(alice, fileStub, {
      client: makeMockClient({ authUserId: bob }),
      supabaseUrl: supabaseOrigin,
      supabaseAnonKey: 'anon-key',
      originConfig,
      uploadFn: async () => {
        uploadCalled = true
        return { url: ownSupabaseUrl }
      },
    }),
    /belong to your own uploads/i,
  )
  assert.equal(uploadCalled, false)

  // 5. College-audience upload ALWAYS forces private Supabase Storage + server upload intent + verify_supabase EVEN when hybridEnabled is true (P6-08 / P7-02)
  const seenVerifyRequests: Array<{ url: string; contentType: string | null; body: unknown }> = []
  let receivedUploadObjectPath: string | undefined
  const collegeResult = await uploadListingImage(alice, fileStub, {
    client: makeMockClient(),
    supabaseUrl: supabaseOrigin,
    supabaseAnonKey: 'anon-key',
    hybridEnabled: true,
    audience: 'college',
    originConfig,
    uploadFn: async (_uid, _f, objectPath) => {
      receivedUploadObjectPath = objectPath
      return { url: `${supabaseOrigin}/storage/v1/object/public/media/${objectPath}` }
    },
    fetchFn: async (input, init) => {
      seenVerifyRequests.push({
        url: String(input),
        contentType: new Headers(init?.headers).get('Content-Type'),
        body: init?.body,
      })
      const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { action?: string } : {}
      if (parsed.action === 'init_supabase_upload') {
        return new Response(JSON.stringify({ ok: true, intentId, objectKey: intentPath, canonicalUrl: intentUrl }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, assetId: assetUuid, provider: 'supabase', canonicalUrl: intentUrl }), { status: 200 })
    },
  })
  assert.equal(collegeResult, intentUrl)
  assert.equal(receivedUploadObjectPath, intentPath)
  assert.equal(seenVerifyRequests.length, 2)
  assert.match(seenVerifyRequests[0].url, /\/functions\/v1\/marketplace-media-verify$/)
  assert.match(String(seenVerifyRequests[0].body), /init_supabase_upload/)
  assert.match(String(seenVerifyRequests[1].body), /verify_supabase/)
  assert.match(String(seenVerifyRequests[1].body), new RegExp(intentId))

  // 6. Global-audience upload with hybridEnabled uses FormData proxy to marketplace-media-verify (never get-imagekit-auth)
  seenVerifyRequests.length = 0
  const globalResult = await uploadListingImage(alice, fileStub, {
    client: makeMockClient(),
    supabaseUrl: supabaseOrigin,
    supabaseAnonKey: 'anon-key',
    hybridEnabled: true,
    audience: 'global',
    originConfig,
    prepareImageFn: async f => f,
    fetchFn: async (input, init) => {
      seenVerifyRequests.push({
        url: String(input),
        contentType: new Headers(init?.headers).get('Content-Type'),
        body: init?.body,
      })
      return new Response(JSON.stringify({ ok: true, assetId: assetUuid, provider: 'imagekit', canonicalUrl: ownIkUrl }), { status: 200 })
    },
  })
  assert.equal(globalResult, ownIkUrl)
  assert.equal(seenVerifyRequests.length, 1)
  assert.match(seenVerifyRequests[0].url, /\/functions\/v1\/marketplace-media-verify$/)
  assert.ok(seenVerifyRequests[0].body instanceof FormData)
  assert.equal(seenVerifyRequests[0].body.get('audience'), 'global')

  // 7. createListing & updateListing reject attaching public ImageKit URLs to `college` listings (P6-08)
  const sampleInput = {
    title: 'Engineering Mathematics Textbook',
    description: 'Clean second-hand copy with zero missing pages.',
    category: 'Books & Study Materials',
    txType: 'for_sale' as const,
    condition: 'good' as const,
    brand: null,
    model: null,
    quantity: 1,
    price: 250,
    negotiable: true,
    budgetMax: null,
    exchangeFor: null,
    exchangeCash: false,
    images: [ownIkUrl],
    audience: 'college' as const,
    handover: 'campus_meetup' as const,
    handoverSpot: null,
  }
  await assert.rejects(
    () => createListing(sampleInput, false, { client: makeMockClient(), originConfig }),
    /private CAMPUS storage images/i,
  )

  // Global listing with ownIkUrl or college listing with ownSupabaseUrl succeeds cleanly
  const rpcLog: Array<{ fn: string; params: Record<string, unknown> }> = []
  const happyClient = makeMockClient({
    rpcImpl: async (fn, params) => {
      rpcLog.push({ fn, params })
      if (fn === 'create_listing') return { data: 'math-book-1234', error: null }
      return { data: null, error: null }
    },
  })
  const createdSlug = await createListing({ ...sampleInput, audience: 'global' }, false, { client: happyClient, originConfig })
  assert.equal(createdSlug, 'math-book-1234')
  await updateListing('listing-1', { ...sampleInput, images: [ownSupabaseUrl] }, { client: happyClient, originConfig })
  assert.deepEqual(rpcLog.map(x => x.fn), ['create_listing', 'update_listing'])
})

test('Pass 5 / executable F-01 authorization check: trusted asset links prevent arbitrary/draft/cross-user media hijacking', () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const carolOtherCollege = '33333333-3333-4333-8333-333333333333'
  const modUser = '44444444-4444-4444-8444-444444444444'

  const state: SimMediaState = {
    profiles: {
      [alice]: { collegeId: 'col-1' },
      [bob]: { collegeId: 'col-1' },
      [carolOtherCollege]: { collegeId: 'col-2' },
      [modUser]: { collegeId: 'col-2' },
    },
    storageObjects: [
      { bucketId: 'media', name: `${bob}/victim-private-club.jpg`, ownerId: bob },
      { bucketId: 'media', name: `${alice}/chair-active.jpg`, ownerId: alice },
      { bucketId: 'media', name: `${alice}/draft-desk.jpg`, ownerId: alice },
      { bucketId: 'media', name: `${alice}/post-gated.jpg`, ownerId: alice },
    ],
    postMediaGate: [
      { postId: 'post-club-1', name: `${bob}/victim-private-club.jpg` },
      { postId: 'post-college-2', name: `${alice}/post-gated.jpg` },
    ],
    posts: [
      {
        id: 'post-club-1',
        authorId: bob,
        isPublished: true,
        audience: 'college',
        collegeId: 'col-1',
        communityId: 'club-private',
        mediaUrls: [],
        thumbnailUrl: null,
      },
      {
        id: 'post-college-2',
        authorId: alice,
        isPublished: true,
        audience: 'college',
        collegeId: 'col-1',
        communityId: null,
        mediaUrls: [],
        thumbnailUrl: null,
      },
    ],
    clubs: [
      {
        id: 'club-private',
        privacy: 'private',
        archivedAt: null,
        logoUrl: null,
        coverImageUrl: null,
      },
    ],
    clubActiveMembers: [{ clubId: 'club-private', userId: bob }],
    clubBannedUsers: [],
    events: [],
    marketplaceListings: [
      {
        id: 'listing-active-college',
        ownerId: alice,
        status: 'active',
        moderationStatus: 'clean',
        audience: 'college',
        collegeId: 'col-1',
        images: [
          `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${alice}/chair-active.jpg`,
          // Even if an attacker or stale column somehow stuffed a victim key into raw images[],
          // trusted can_view_media_object NEVER trusts raw listing.images text:
          `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${bob}/victim-private-club.jpg`,
        ],
      },
      {
        id: 'listing-draft',
        ownerId: alice,
        status: 'draft',
        moderationStatus: 'clean',
        audience: 'global',
        collegeId: 'col-1',
        images: [`https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${alice}/draft-desk.jpg`],
      },
      {
        id: 'listing-evil-cross-owner',
        ownerId: carolOtherCollege,
        status: 'active',
        moderationStatus: 'clean',
        audience: 'global',
        collegeId: 'col-2',
        images: [`https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${bob}/victim-private-club.jpg`],
      },
    ],
    marketplaceAssets: [
      {
        id: 'asset-chair',
        ownerId: alice,
        storageProvider: 'supabase',
        objectKey: `${alice}/chair-active.jpg`,
        canonicalUrl: `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${alice}/chair-active.jpg`,
      },
      {
        id: 'asset-draft',
        ownerId: alice,
        storageProvider: 'supabase',
        objectKey: `${alice}/draft-desk.jpg`,
        canonicalUrl: `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${alice}/draft-desk.jpg`,
      },
      // Simulate a corrupted link targeting a post_media_gate object: must STILL fail closed
      {
        id: 'asset-post-gate-hijack',
        ownerId: alice,
        storageProvider: 'supabase',
        objectKey: `${alice}/post-gated.jpg`,
        canonicalUrl: `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/public/media/${alice}/post-gated.jpg`,
      },
    ],
    marketplaceAssetLinks: [
      { assetId: 'asset-chair', listingId: 'listing-active-college' },
      { assetId: 'asset-draft', listingId: 'listing-draft' },
      { assetId: 'asset-post-gate-hijack', listingId: 'listing-draft' },
    ],
  }

  // Negative F-01 cases
  assert.equal(evaluateCanViewMediaObject(state, { userId: null }, `${alice}/chair-active.jpg`), false, 'anon cannot read marketplace media')
  assert.equal(evaluateCanViewMediaObject(state, { userId: carolOtherCollege }, `${bob}/victim-private-club.jpg`), false, 'outsider cannot view victim private club file via raw listing images')
  assert.equal(evaluateCanViewMediaObject(state, { userId: carolOtherCollege }, `${alice}/chair-active.jpg`), false, 'different-college user cannot view college-only listing image')
  assert.equal(evaluateCanViewMediaObject(state, { userId: bob }, `${alice}/draft-desk.jpg`), false, 'other signed-in user cannot view draft listing image')
  assert.equal(evaluateCanViewMediaObject(state, { userId: carolOtherCollege }, `${alice}/post-gated.jpg`), false, 'post_media_gate file cannot be opened via marketplace_media_assets')
  assert.equal(evaluateStorageMediaRead(state, { userId: bob }, `${alice}/deleted-object.jpg`), false, 'outer storage read denies deleted/non-existent object even if referenced')

  // Positive F-01 cases
  assert.equal(evaluateCanViewMediaObject(state, { userId: alice }, `${alice}/draft-desk.jpg`), true, 'owner sees own draft listing asset')
  assert.equal(evaluateCanViewMediaObject(state, { userId: bob }, `${alice}/chair-active.jpg`), true, 'same-college viewer sees active clean college listing asset')
  assert.equal(evaluateCanViewMediaObject(state, { userId: modUser, moderationRead: true }, `${alice}/draft-desk.jpg`), true, 'moderator with moderation.read sees listing asset')
  assert.equal(evaluateCanViewMediaObject(state, { userId: bob }, `${bob}/victim-private-club.jpg`), true, 'existing post_media_gate authorization remains intact')
})

test('Pass 5 / executable F-02 policy check: authorize_media_access never authorizes restricted or B2 URLs via Marketplace listings', () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'

  const victimIkPost = `https://ik.imagekit.io/campus/campus/restricted/posts/${bob}/secret.jpg`
  const victimIkThumb = `https://ik.imagekit.io/campus/campus/restricted/thumbs/${bob}/secret-thumb.jpg`
  const victimB2Video = `https://s3.us-west-004.backblazeb2.com/campus-private/posts/college/${bob}/video.mp4`

  const state: SimMediaState = {
    profiles: {
      [alice]: { collegeId: 'col-1' },
      [bob]: { collegeId: 'col-2' },
    },
    storageObjects: [],
    postMediaGate: [],
    posts: [
      {
        id: '99999999-9999-4999-8999-999999999999',
        authorId: bob,
        isPublished: true,
        audience: 'college',
        collegeId: 'col-2',
        communityId: null,
        mediaUrls: [victimIkPost, victimB2Video],
        thumbnailUrl: victimIkThumb,
      },
    ],
    clubs: [],
    clubActiveMembers: [],
    clubBannedUsers: [],
    events: [],
    marketplaceListings: [
      {
        id: 'listing-f02-attack',
        ownerId: alice,
        status: 'active',
        moderationStatus: 'clean',
        audience: 'global',
        collegeId: 'col-1',
        images: [victimIkPost, victimIkThumb, victimB2Video],
      },
    ],
    marketplaceAssets: [],
    marketplaceAssetLinks: [],
  }

  for (const stolenUrl of [victimIkPost, victimIkThumb, victimB2Video]) {
    assert.equal(evaluateAuthorizeMediaAccess(state, { userId: alice }, stolenUrl, null), false)
    assert.equal(evaluateAuthorizeMediaAccess(state, { userId: bob }, stolenUrl, null), true)
  }
})

test('Pass 5 / executable ATS & Career Resume authorization check: enforces withdrawn, consent, and folder boundaries', () => {
  const applicant = '11111111-1111-4111-8111-111111111111'
  const recruiter = '22222222-2222-4222-8222-222222222222'
  const stranger = '33333333-3333-4333-8333-333333333333'

  const submittedCtx = {
    objectName: `${applicant}/resume.pdf`,
    storageObjectExists: true,
    applicationId: 'app-1',
    applicantId: applicant,
    applicationStatus: 'shortlisted' as const,
    canAccessApplication: true,
    canAccessInterview: false,
    placementConsentGranted: false,
    canPlacementCellView: true,
  }

  assert.equal(evaluateCanViewCareerResumeObject({ userId: null }, submittedCtx), false)
  assert.equal(evaluateCanViewCareerResumeObject({ userId: applicant }, submittedCtx), true)
  assert.equal(evaluateCanViewCareerResumeObject({ userId: recruiter }, submittedCtx), true)
  assert.equal(
    evaluateCanViewCareerResumeObject({ userId: stranger }, { ...submittedCtx, canAccessApplication: false }),
    false,
  )
  assert.equal(
    evaluateCanViewCareerResumeObject({ userId: recruiter }, { ...submittedCtx, applicationStatus: 'withdrawn' }),
    false,
  )
  assert.equal(
    evaluateCanViewCareerResumeObject(
      { userId: stranger },
      { ...submittedCtx, canAccessApplication: false, placementConsentGranted: true, canPlacementCellView: true },
    ),
    true,
  )
})
