# QA-002 Marketplace Media Security Fix (Pass 5)

**Status:** Local remediation complete; candidate migration `0123_qa002_storage_signing_and_ats_rls_fix.sql` has **not** been executed against staging or production.  
**Addresses:** OpenCode FAIL findings **F-01 (P1)**, **F-02 (P1)**, and **F-03 (P2)** reported in `docs/POST_PASS4_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS4_INDEPENDENT_SECURITY_FINDINGS.md`.

---

## 1. Root Causes & Threat Paths Eliminated

### F-01 (P1) — Untrusted `marketplace_listings.images` in `public.can_view_media_object(text)`
- **Previous Pass 4 behavior**: `public.can_view_media_object(p_name)` iterated `unnest(l.images)` directly from `public.marketplace_listings`, and `assert_listing_payload()` (`0019_marketplace.sql`) only checked `u.img ~ '^https?://'`. Any authenticated user could save a victim's private `'media'` object path (`<victim-uid>/<file>`) on their own draft or active listing and pass Storage / R2 `can_view_media_object(p_name)` reads.
- **Pass 5 fix**:
  1. Added **`public.marketplace_media_assets`** and **`public.marketplace_media_asset_links`** (`0123`), with RLS enabled, `SELECT`-only table grants for `authenticated`, and zero client `INSERT`/`UPDATE`/`DELETE` policies or privileges (`revoke all ... from public, anon, authenticated; grant select ... to authenticated`).
  2. Enforced strict owner-prefix table check constraints (`split_part(object_key, '/', 1) = owner_id::text` for Supabase `'media'`; `/campus/public/(posts|marketplace)/<owner_id>/...` for public ImageKit) and unique `(storage_provider, object_key)`.
  3. Added `public.parse_marketplace_media_ref(text)` and internal `public.verify_and_upsert_marketplace_asset(uuid, text)` (`SECURITY DEFINER`, `set search_path = ''`, revoked from `public, anon, authenticated`), which reject query params, hashes, backslashes, `..` / `%2e` / `%2f` / `%5c` traversal, whitespace, `/campus/restricted/`, Backblaze B2 hosts, non-image extensions, unowned folders, non-existent `storage.objects` `'media'` rows, and any object key already claimed by `public.post_media_gate`.
  4. Added authenticated RPC **`public.register_marketplace_media_asset(p_url text)`** (bound strictly to `auth.uid()`) and internal **`public.sync_listing_media_assets(...)`**.
  5. Updated **`public.assert_listing_payload`**, **`public.create_listing`**, and **`public.update_listing`** (preserving exact `0019` signatures and defaults) to reject unowned or unverified URLs on every write and synchronize `marketplace_media_asset_links` atomically.
  6. Updated **`public.can_view_media_object(p_name text)`** so the Marketplace branch **never reads raw `l.images`**: it joins `public.marketplace_media_assets a` and `storage.objects so` (`bucket_id = 'media'`), re-checks `split_part(a.object_key, '/', 1) = a.owner_id::text` and `not exists (select 1 from public.post_media_gate g where g.name = a.object_key)`, requires `auth.uid() is not null`, allows `moderation.read` or `a.owner_id = auth.uid()`, and otherwise requires an active clean `marketplace_media_asset_links -> marketplace_listings` row matching `l.owner_id = a.owner_id` and `global` or same-college `college` scope.
  7. Executed a two-statement historical backfill registering only existing `marketplace_listings.images` rows whose parsed prefix matches `l.owner_id`, exists in `storage.objects` (`bucket_id = 'media'`), and is absent from `public.post_media_gate`.

### F-02 (P1) — `public.authorize_media_access(text, uuid)` Minting Signed URLs for Private ImageKit / B2 Media
- **Previous Pass 4 behavior**: `0123` added a `marketplace_listings` branch inside `public.authorize_media_access(p_canonical_url, p_post_id)` for `p_post_id is null`. When an attacker pasted a victim's private ImageKit `/campus/restricted/(posts|thumbs)/...` or Backblaze B2 `/posts/...` URL into a Marketplace listing, `get-media-url` (`defaultPostLookup`) called `authorize_media_access(url, null)` and minted signed delivery URLs.
- **Pass 5 fix**:
  1. **Removed `public.authorize_media_access` completely from `0123`**, leaving migration `0119`'s `authorize_media_access(text, uuid)` (`posts`, `ad_campaigns`, and `events` only) untouched.
  2. Marketplace listings only accept `storage_provider in ('supabase', 'imagekit')` with public ImageKit folder `/campus/public/(posts|marketplace)/...` or Supabase `'media'` (`<owner_uid>/<file>`), and explicitly reject `/campus/restricted/` and `backblazeb2.com` in both `parse_marketplace_media_ref` (SQL) and `src/lib/marketplaceMediaAuth.ts` (client/tests).

### F-03 (P2) — Replace Static-Only Tests with Executable Authorization Tests
- **Pass 5 fix**: Added shared pure validation and policy evaluator module `src/lib/marketplaceMediaAuth.ts` plus executable tests in:
  - `src/lib/postQaRemediation.test.ts` (tests 11–16 covering client MIME/size/path/owner enforcement, F-01 negative & positive matrix, F-02 policy denial, ATS/resume `withdrawn`/consent/folder boundaries, alongside supplementary `0123` static SQL shape assertions)
  - `supabase/tests/phase5_marketplace_media_handler.test.ts` (executes real HTTP `Request` payloads against `createGetMediaUrlHandler` in `supabase/functions/get-media-url/handler.ts`)

---

## 2. Frontend Consistency Changes

- `src/lib/marketplaceMediaAuth.ts`: Pure validation (`validateMarketplaceImageFile`, `parseMarketplaceMediaUrl`, `assertMarketplaceImagesForOwner`) accepting only JPEG, PNG, WebP, and GIF within 5 MB and only CAMPUS Supabase `'media'` or public ImageKit URLs belonging to the authenticated uploader.
- `src/lib/marketplace.ts`: Added `uploadListingImage(userId, file)` (validates file, uploads with `{ audience: 'public' }`, validates returned URL ownership, registers via `supabase.rpc('register_marketplace_media_asset', { p_url })` with `PGRST202` pre-migration fallback) and enforced `prepareListingImages(input.images)` in `createListing` and `updateListing`.
- `src/components/CreateListingWizard.tsx`: Migrated photo selection/upload (`addFiles`) to `mk.validateMarketplaceImageFile(file)` and `mk.uploadListingImage(identity.id, file)`.

---

## 3. Verification Boundaries (Honest Scope)

1. **Verified locally by execution**:
   - Real TypeScript validation & URL parsing (`src/lib/marketplaceMediaAuth.ts`)
   - Real HTTP handler execution against `createGetMediaUrlHandler` (`supabase/functions/get-media-url/handler.ts`)
   - Stateful JS security simulation mirroring `0123`'s SQL predicates
   - Full repository TypeScript (`npx tsc -b`), Vite build (`npm run build`), `git diff --check`, `graphify update .`, and `npx tsx --test`
2. **Verified by static SQL inspection**:
   - Syntax, `SECURITY DEFINER`, `set search_path = ''`, grants/revokes, schema qualification, two-statement backfill snapshot correctness, and absence of `authorize_media_access` in `0123`.
3. **Pending staging PostgreSQL / RLS runtime execution**:
   - Actual PostgreSQL `EXPLAIN`/execution of `0123` against a staging database, verifying live `42P17` elimination on `storage.objects` (`career-resumes`), live `can_view_media_object` / `register_marketplace_media_asset` / `create_listing` / `update_listing` PostgREST calls, and multi-user RLS tests across real database roles.

Note: Pre-existing findings outside F-01/F-02/F-03 (such as `0120` `career_resumes_delete_unsubmitted_or_withdrawn` noted as F-05 in OpenCode's review, and ad-campaign `authorize_media_access` noted as F-04) were not modified in this narrowly scoped pass and remain documented as separate items.
