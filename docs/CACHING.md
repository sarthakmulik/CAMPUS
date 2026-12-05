# Caching on Android (and the web)

Instagram feels instant on a phone because almost nothing on the first screen
comes from the network: the shell is installed, the last screen is on disk, and
images are already decoded. CAMPUS now uses the same shape, with a different
strategy for each kind of data.

The APK ships `dist/` locally, so **download time is not the problem**. The cost
is:

1. parsing the JS bundle,
2. waiting for Supabase round trips,
3. re-downloading private images whose signed URL changed,
4. render-blocking web fonts.

Each one has a separate fix.

---

## 1. Layers

```
┌──────────────────────────────────────────────────────────────┐
│ memory          Map, synchronous, per session                 │
│ IndexedDB       durable JSON, survives app restarts           │
│ CacheStorage    durable image blobs, keyed by object path     │
│ HTTP cache      avatars / public bucket (stable URLs)         │
│ Supabase        source of truth; revalidation + writes        │
└──────────────────────────────────────────────────────────────┘
```

`src/lib/cache.ts` owns the first two layers; `src/lib/mediaCache.ts` owns
CacheStorage. Both are best-effort: a storage failure is a cache miss, never an
error the member sees.

---

## 2. Strategy per data type

| Data | Where | Fresh (no network) | Serve stale while refreshing | Scope |
|---|---|---|---|---|
| Schema capabilities (`probeCaps`) | localStorage | 30 min | 30 days | device |
| Own profile (name, avatar, role, college) | localStorage | instant paint | 30 days | user id |
| Profile screen (row + counters) | IndexedDB | instant paint | 7 days | viewer id |
| Profile grids (`post` / `reel`) | IndexedDB | instant paint | 7 days | viewer id |
| Public feed (50 posts) | IndexedDB | 90 s | 7 days | user id |
| Feed pages (offset > 0) | IndexedDB | 2 min | 24 h | user id |
| Chat inbox | IndexedDB | instant paint | until replaced | user id |
| Chat thread (first page, 80 rows) | IndexedDB | instant paint | until replaced | user id |
| Colleges / topics / clubs | IndexedDB | 6 h | 30 days | public |
| Communities list | IndexedDB | 3 min | 24 h | user id |
| Events list | IndexedDB | 2 min | 24 h | user id |
| Private `media` images | CacheStorage | 21 days | LRU, 72 MB / 260 files | object path |
| Avatars / public bucket | WebView HTTP cache | server headers | — | URL |

Why the split:

- **Reference data** (colleges, caps) changes only when a migration or an admin
  edit happens. A long TTL is safe and removes a dozen boot round trips.
- **The feed** changes constantly, but showing the last copy for a second while
  the network answers is always better than a blank screen. A 90-second fresh
  window avoids a redundant request when switching tabs.
- **Per-user lists** (communities, events) include membership/registration
  flags. They are scoped to the signed-in id and short-lived.
- **Profiles** are cached under the **viewer's** id, not `public`: member
  profiles are hidden from visitors by RLS, and a shared phone must not hand
  one account's cached profile to the next.
- **Chats follow different rules** (section 8): cached rows paint first, the
  network always follows, and realtime always wins. A cache can never delay or
  replace a message that has already arrived.
- **Security-sensitive reads** are never cached: notifications, poll votes,
  quiz scoring, moderation state. A stale notification badge or a forged quiz
  result is not a performance trade we make.

---

## 3. Stale-while-revalidate

`clientCache.cached(key, fetcher, policy)`:

```
fresh entry              → return it, no request
stale but within maxAge  → return it now, refresh in the background
missing / too old        → await the network
```

Concurrent callers share one in-flight request, so a screen that mounts twice
cannot double-fetch. A failed background refresh keeps the stale value instead
of replacing good content with an error.

The feed paints in two phases in `App.tsx`:

1. `db.readCachedFeed(50)` → `setPosts(cached)` (usually under 20 ms after boot)
2. `db.fetchFeed(50)` → replaces it and writes the new copy

If step 2 fails and a cached page exists, the cached page stays. Sample posts
are only used when the device has never had a real feed.

---

## 4. Private images: key by object path, not by signed URL

`media` is a private bucket (migration 0051). Every render mints a signed URL
whose token changes, so the WebView sees a different URL and downloads the
bytes again — even for an image it displayed a minute ago.

`src/lib/signedMedia.ts` now:

1. **mints the signed URL first** (the mint is the authorization act — a post
   that became hidden fails here and never reaches the cache),
2. asks `mediaCache` for the bytes by object path
   (`user/post/x.jpg`, no query string),
3. on a hit, renders a `blob:` URL; on a miss, renders the signed URL and warms
   the cache for the next launch.

The cache is pruned to **72 MB / 260 entries**, least-recently-touched first,
and entries older than 21 days are dropped. `navigator.storage.persist()` is
requested at boot so Chromium treats the cache as durable instead of
best-effort.

The feed also warms the next page and the first six images 1.2 s after paint
(`prefetchFeedPage`, `prefetchSignedMedia`), off the critical path.

---

## 5. Cold-start parsing

The entry chunk used to be one 1.23 MB file. `App.tsx` now lazy-loads every
non-home screen (Chats, My College, Staff Console, Communities, Events,
Marketplace, Pulse, Discovery, Profile, Leaderboard, Bookmarks,
NotificationCenter, ReelsFeed, AdsAdmin, Onboarding) behind one `Suspense`
boundary. Vite emits `react` and `supabase` as separate vendor chunks.

Result:

| Before | After |
|---|---|
| `index.js` 1,230 kB (338 kB gzip) | `index.js` 316 kB (94 kB gzip) + `react` 142 kB + `supabase` 227 kB |

The home path parses roughly a quarter of the previous JavaScript. A lazy chunk
is local, so the first visit to a screen pays one small parse; later visits hit
the WebView's cache.

---

## 6. Fonts and splash

- The Google Fonts stylesheet is loaded with `media="print"` + `onload`, so it
  never blocks the first paint. Text renders in the system fallback and swaps
  to Inter when the CSS arrives. `<noscript>` keeps the old behaviour.
- The native splash duration is 600 ms instead of 1200 ms. The app's own
  `BootScreen` covers the rest, and a warm start no longer waits on a timer.

---

## 7. Scoping and sign-out

Every cache key is `v1:<scope>:<key>`. `scope` is the signed-in user id for
anything that carries per-viewer flags (`liked`, `joined`, `registered`), and
`public` for reference data.

`AuthProvider`:

- calls `db.setCacheScope(user.id)` **before** any member read,
- paints the cached profile immediately, then revalidates,
- on sign-out or session expiry calls `db.clearUserCaches(id)`, which removes
  the profile copy and every `v1:<id>:*` entry.

Cached media blobs are shared by object path, but a new account can only use
one after its own `createSignedUrl` succeeds, so a shared phone cannot read a
post the new account is not allowed to see.

---

## 8. Profile and Chats

Both screens used to show a skeleton on every visit, because their state lived
only in the component. They now paint from the device first.

**Profile** (`Profile.tsx`, `db.peekProfileView` / `fetchProfileView`):

1. your own row comes from `AuthProvider` on the first frame;
2. otherwise `peekProfileView` (memory) and `readProfileView` (IndexedDB) paint
   the row, counters and grid;
3. `fetchProfileView` always follows and replaces them.

A switch to a *different* cold profile still shows the skeleton — stale content
for the wrong member would be worse than a loader. An error never replaces a
painted profile.

**Chats** (`Chats.tsx`, `peekChatInbox` / `peekChatThread`):

1. the inbox paints from cache, then `list_conversations` replaces it;
2. opening a thread paints the cached page immediately, then the server page is
   **always** fetched;
3. cached thread rows only fill gaps (`fillThreadRows`); server rows win
   (`mergeThreadRows`); rows that arrived by realtime are never dropped;
4. both lists are written through 400 ms after they change, so sends, unsends,
   edits, reactions and deletions land in the cached copy too.

Writes keep the caches honest: posting prepends to the cached feed, deleting
removes the row, likes/edits patch it, profile grids are invalidated, and
joining/leaving a community or RSVPing clears the affected `communities:` /
`events:` prefixes.

---

## 9. Verifying on a device

1. Install the APK, sign in, scroll the feed once.
2. Force-stop the app and reopen it. The feed should appear before the network
   indicator settles, and feed images should render from cache (blob URLs).
3. Chrome remote debugging (`chrome://inspect`) → **Application**:
   - `IndexedDB → campus-cache → entries` contains `v1:<uid>:feed:public:50`,
     `dir:*`, `feed:page:*`, `v1:<uid>:profile:view:<id>`,
     `v1:<uid>:profile:posts:*`, `v1:<uid>:chat:inbox`,
     `v1:<uid>:chat:thread:<conversation>`.
   - `Cache Storage → campus-media-v1` contains one entry per viewed image.
   - `Local Storage` contains `campus.caps.v1`,
     `campus.profile.v1.<uid>`, `campus.media.index.v1`,
     `campus.chat.threads.v1`.
4. Switch to Chats/My College once: the chunk loads; switch back and forth and
   the screen should be immediate. In Chats, reopening a conversation must show
   its messages immediately — and a message sent from a second account must
   still appear live in the open thread.

### Clearing

- Sign out: per-user entries are removed automatically.
- Full reset from a debug build:
  `await import('/src/lib/cache.ts').then(m => m.clearAll())` and
  `await import('/src/lib/mediaCache.ts').then(m => m.clearMediaCache())`.
- Android Settings → Apps → CAMPUS → Storage → Clear cache also works, but it
  clears everything (including the session).

---

## 10. What is deliberately not cached

| Surface | Why |
|---|---|
| Notifications list / badge | A stale unread count or a missed moderation notice is worse than a request |
| Poll votes and results | Votes are authoritative server state; a stale tally could show the wrong winner |
| Pulse quiz answers / scores | Scoring is server-side; caching answers would leak the key and fake results |
| Live chat delivery | The inbox and thread first pages are cached for paint speed, but realtime is never cached and always stays authoritative |
| Moderation and staff queues | Must always reflect the current queue |
| Drafts | Already device-local (`campus-drafts`), with their own lifecycle |

---

## 11. Files

| File | Responsibility |
|---|---|
| `src/lib/cache.ts` | memory + IndexedDB, SWR, scopes, subscriptions |
| `src/lib/mediaCache.ts` | CacheStorage image blobs, LRU index, prefetch, persistence |
| `src/lib/signedMedia.ts` | mint-first authorization, blob-vs-signed URL choice, prefetch |
| `src/lib/db.ts` | caps/profile/feed/directory policies, scope setter, sign-out cleanup |
| `src/lib/auth.tsx` | instant profile paint, scope wiring, cache clear |
| `src/App.tsx` | two-phase feed paint, idle prefetch, lazy screens |
| `vite.config.ts` | react/supabase vendor chunks |
| `index.html` | non-blocking font CSS |
| `capacitor.config.ts` | 600 ms splash |
| `src/lib/mediaAspect.ts` | stored image/video dimensions by canonical media key |
| `src/lib/feedPrefetcher.ts` | direction-aware warming for the next scroll window |
| `src/lib/videoPlaybackManager.ts` | one owner for playback/suspension across cards and reels |

---

## 12. Stable geometry (no scroll jumps)

A feed that paints from cache is only fast if it also stays put. Three rules
keep the list from jumping under the thumb:

1. **Every media box is reserved before its pixels arrive.** `mediaAspect.ts`
   stores `{width, height, ratio}` per canonical media key (memory ->
   localStorage), so a photo or video poster paints into a box of the right
   shape on the first frame and on every later reload. The signed URL is not
   part of the key — it rotates; the object path is.
2. **Prefetch never blocks.** `feedPrefetcher.ts` warms a small window in the
   direction the member is scrolling (signed URLs, decodes, posters) after the
   UI is idle. A constrained or metered connection is skipped. Nothing on the
   critical path waits for it.
3. **Only one reader may own playback.** `videoPlaybackManager.ts` pauses cards
   that scrolled away and suspends all feed video while a sheet, modal or the
   search panel covers the feed.

The mobile chrome follows the same principle. One scroll controller adds
`.chrome-away` to the shell after sustained downward travel: the header, the
sticky Home tab row and the floating nav leave together, the shell's top strip
releases, and the feed owns the full height. Upward travel brings all three
back before the top of the page. `.chrome-keep` pages (detail screens, search,
DM threads) never hide chrome.
