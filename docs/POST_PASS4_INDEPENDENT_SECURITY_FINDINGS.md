# Post-QA Remediation Pass 4 — Independent Security Findings

**Date:** 2026-12-23  
**Candidate reviewed:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (static inspection only; not executed)  
**Companion report:** `docs/POST_PASS4_INDEPENDENT_SECURITY_REVIEW.md`  
**Verdict:** **FAIL** — do not approve staging or production execution as written.

**Severity scale:** P0 critical security vulnerability; P1 high-risk access-control or migration failure; P2 functional/security defect; P3 minor concern.

---

## Findings Register

| ID | Severity | Status | File / object | Short title |
|---|---|---|---|---|
| **F-01** | **P1** | **OPEN — blocker** | `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:295-329` (`public.can_view_media_object`) | Attacker-controlled Marketplace `images` grants access to arbitrary private `media` objects |
| **F-02** | **P1** | **OPEN — blocker** | `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:430-457` (`public.authorize_media_access`) | Attacker-controlled Marketplace `images` authorizes private ImageKit/B2 post media signing |
| **F-03** | **P2** | **OPEN** | `src/lib/postQaRemediation.test.ts:320-407` | Pass 4 tests are static token checks only; no RLS/security behavior coverage |
| **F-04** | **P3** | Pre-existing, not introduced by `0123` | `supabase/migrations/0121_advanced_recruitment_ats.sql:687-845` | Legacy ATS helper RPCs still accept caller-supplied `p_user` (boolean oracle) |
| **F-05** | **P2** | Pre-existing/carried, out of `0123` scope | `0120_campus_careers_system.sql:746,756-761`; `0119_hybrid_events_and_orgs.sql:482,520-525` | Policy helper EXECUTE revokes leave direct REST `opportunities`/`events` reads broken (`42501`) |

---

## F-01 — P1 — Arbitrary private `media` object authorization via Marketplace listing `images`

| Field | Detail |
|---|---|
| **ID / Severity** | **F-01 / P1** (High-risk access-control / confidentiality bypass; blocker) |
| **Exact location** | `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:295-329`, function `public.can_view_media_object(p_name text)` (new Marketplace branch); specifically lines 300–308 (URL suffix / raw equality match) and lines 310–311 (owner/moderation branches). Existing consumers: `0051_media_lockdown.sql:173-176` (`"media visible via campaign post"` storage policy) and `0055_r2_media.sql:50-56` (`can_view_media_source('media', ...)`). Writable input: `0019_marketplace.sql:263-344` (`create_listing`), `350-420` (`update_listing`), validation `225-235`. |
| **Status** | OPEN — release/execution blocker |

### Evidence

`0019_marketplace.sql` accepts any image URL starting with `http`/`https` (up to 512 chars) and stores it directly in `marketplace_listings.images`:

```sql
-- 0019_marketplace.sql:228-235
if p_images is not null then
  if exists (
    select 1 from unnest(p_images) as u(img)
    where u.img is null or u.img = '' or length(u.img) > 512
      or u.img !~ '^https?://'
  ) then
    raise exception 'Listing images must be uploaded through CAMPUS.';
  end if;
end if;
```

`create_listing` stores `coalesce(p_images, '{}')` (`0019:338`), and `update_listing` replaces `images = coalesce(p_images, '{}')` (`0019:412`). Neither validates that the URL belongs to the caller's upload folder, to the configured Supabase Storage host, or to an object owned/referenced by the listing owner.

`0123` then authorizes any caller who is the listing owner (or moderator) based solely on that list:

```sql
-- 0123:295-329 (abridged key lines)
or exists (
  select 1
  from public.marketplace_listings l
  where coalesce(p_name, '') <> ''
    and auth.uid() is not null
    and exists (
      select 1
      from unnest(coalesce(l.images, '{}'::text[])) as img_url
      where (
        img_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
        and regexp_replace(img_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_name
      )
      or img_url = p_name
    )
    and (
      public.has_op('moderation.read')
      or l.owner_id = auth.uid()
      or ( ... active/clean/global-or-same-college ... )
    )
)
```

The regex at lines 304–305 matches **any host** (`https?://[^/]+`) whose path ends in `/storage/v1/object/(public|authenticated)/media/<p_name>`. The owner branch at line 311 has no listing status or moderation condition.

### Attack path / reproduction (conceptual; not executed)

1. An authenticated user creates a draft listing via `create_listing` (or edits their own listing via `update_listing`) and supplies:
   `images = ['https://arbitrary.example/storage/v1/object/public/media/<victim-object-key>']`
   where `<victim-object-key>` is the name of a private object in the `media` bucket (for example a college-scoped post image/video key `<victim-uid>/<filename>`).
2. `can_view_media_object('<victim-object-key>')` enters the Marketplace branch; `regexp_replace` strips the prefix and matches `p_name`; `l.owner_id = auth.uid()` returns true even for the draft/removed listing.
3. The Storage SELECT policy `"media visible via campaign post"` (`0051:173-176`) now permits the attacker to read or `createSignedUrl` the victim's private object in the `media` bucket.
4. Because the attacker can also publish the listing as active/clean/global, any other signed-in user viewing that listing would likewise be authorized for the referenced victim key. `can_view_media_source('media', key)` (`0055:50-56`) inherits the same flaw for R2 media keys.

### Impact

- Unauthorized read and signed-URL minting for arbitrary known keys in the private `media` bucket: college-scoped/community-only post media, private uploads, event/club media and similar objects whose authorization previously depended on `post_media_gate`/visibility rules.
- Cross-user and cross-college confidentiality breach; bypasses the private-bucket model even though `storage.buckets.public` remains `false`.
- No write/delete escalation; career-resumes and other separately-scoped buckets are not affected by this branch.
- Prerequisite: attacker must know or obtain the target object key. The key namespace is not a secret authorization boundary, so this is a genuine access-control flaw (P1), not a theoretical formatting issue.

### Recommended correction

- In `can_view_media_object`, do not trust a media key merely because it appears in any listing's `images` array.
- Require the parsed object key to belong to the listing owner's storage namespace (consistent with the upload rule `<owner_uid>/<filename>` in `0002`/`0055`) and require the URL to be a valid project Storage `media` URL; e.g. parse the canonical Media path and require `split_part(matched_object_key, '/', 1) = l.owner_id::text` before allowing owner/listing visibility.
- Validate/restrict `marketplace_listings.images` on write to the current Supabase project's `/storage/v1/object/(public|authenticated)/media/<owner_uid>/...` URLs (or add equivalent DB check in the forward migration/API).
- Add negative runtime tests explicitly covering a draft/active listing with another user's private media key and require DENY from `can_view_media_object`, Storage signing, and R2 media signing.

---

## F-02 — P1 — Private ImageKit/B2 post media signing via attacker-controlled Marketplace `images`

| Field | Detail |
|---|---|
| **ID / Severity** | **F-02 / P1** (High-risk access-control / confidentiality bypass; blocker) |
| **Exact location** | `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:430-457`, function `public.authorize_media_access(p_canonical_url text, p_post_id uuid)` (new Marketplace branch); specifically lines 433 (`p_post_id is null`), 436 (`l.images @> array[p_canonical_url]`), 439 (`l.owner_id = auth.uid()`). Consumer: `supabase/functions/get-media-url/handler.ts:80-103` (`defaultPostLookup` RPC), called from restricted ImageKit lookup around lines 403–408 and B2 post lookup around lines 472–477. Writable input: `0019_marketplace.sql:225-235,263-344,350-420`. |
| **Status** | OPEN — release/execution blocker |

### Evidence

`0123` adds to `authorize_media_access`:

```sql
-- 0123:430-457 (key lines)
or exists (
  select 1
  from public.marketplace_listings l
  where p_post_id is null
    and coalesce(p_canonical_url, '') <> ''
    and auth.uid() is not null
    and coalesce(l.images, '{}'::text[]) @> array[p_canonical_url]
    and (
      public.has_op('moderation.read')
      or l.owner_id = auth.uid()
      or ( ... active/clean/global-or-same-college ... )
    )
)
```

`get-media-url`'s `defaultPostLookup` calls this RPC with the caller's own JWT and returns the authorized row whenever the RPC returns `true` (`handler.ts:80-103`). It is used for restricted ImageKit post/thumb URLs (`handler.ts:403-408`) and B2 private media (`handler.ts:472-477`). The handler validates only that the URL matches the configured provider origin and restricted path pattern; it does not know that the URL came from an attacker-owned listing.

### Attack path / reproduction (conceptual; not executed)

1. The attacker obtains or guesses the canonical URL of another user's restricted ImageKit post/thumb or private B2 post media (for example `https://<imagekit-endpoint>/campus/restricted/posts/<victim-uid>/<file>` or `https://<b2-endpoint>/<private-bucket>/posts/college/<victim-uid>/<file>`).
2. The attacker calls `create_listing` (draft listing is enough) or `update_listing` with `p_images` containing that exact canonical URL. The `^https?://` validation in `0019:228-235` accepts it.
3. The attacker calls `POST /functions/v1/get-media-url` with that `mediaUrl` and no `postId`. `handler.ts` calls `authorize_media_access(canonicalUrl, null)`. The Marketplace owner branch matches `l.owner_id = auth.uid()` and `l.images @> array[canonicalUrl]`, so the RPC returns `true`.
4. The handler treats the result as an authorized post lookup and signs the victim's restricted ImageKit media or B2 object with server-side signing credentials, returning a usable signed URL (`handler.ts:416-431`, `483-500`).

### Impact

- Unauthorized minting of short-lived signed URLs for private ImageKit restricted post/thumbnail media and private B2 media belonging to other users/posts.
- Defeats post visibility, blocks/mutes/community privacy and author-hidden rules implemented in the original `posts` branch of `authorize_media_access`; the attacker does not need any visible post row, only an own listing containing the URL string.
- Works from a draft listing; no public listing or moderation action is required.
- Prerequisite: knowledge of the target canonical URL; still a direct authorization bypass on the media signing path (P1), not merely an information leak.

### Recommended correction

- Do not add Marketplace `listing.images` matching to `authorize_media_access`, which is the signing gate for post/thread media providers. Marketplace images use the private Supabase `media` bucket (per `docs/POST_QA_REMEDIATION_PASS4.md:19-20`); if Marketplace needs any `authorize_media_access` path in the future, use a separate function requiring a listing identifier and verify the image path is owned by that listing's owner and hosted on the expected Marketplace provider namespace.
- If Marketplace listing URLs are allowed to use ImageKit/B2, require the listing owner prefix in the provider path (not simply array containment) and do not allow a listing URL to authorize a `posts/...` or other reserved post path.
- Add a negative edge-function/SQL test where a user's own listing references another user's restricted ImageKit/B2 canonical URL and assert `authorize_media_access` and `get-media-url` return DENY/404.

---

## F-03 — P2 — Pass 4 tests are static regex checks without RLS/security behavior coverage

| Field | Detail |
|---|---|
| **ID / Severity** | **F-03 / P2** (test/assurance defect; security regression coverage gap) |
| **Exact location** | `src/lib/postQaRemediation.test.ts:320-377` and `:379-407` (two Pass 4 tests) |
| **Status** | OPEN |

### Evidence

Both tests read `0123` as text with `readFileSync` and use `assert.match` / `assert.doesNotMatch`:

- Helper test (`:323-338`) checks regex presence of `SECURITY DEFINER`, `set search_path = ''`, absence of `p_user`, and revoke/grant strings. It does not check that each function body actually gates on `auth.uid()` or returns expected values.
- Policy test (`:340-376`) asserts selected helper names/absence of selected `from public.opportunity_*` strings. It does not compile or run the SQL against PostgreSQL.
- Marketplace test (`:379-407`) asserts `doesNotMatch(/update storage\.buckets\s+set public\s*=\s*true/i)` and checks tokens such as `from public.marketplace_listings l`, `auth.uid() is not null`, `l.owner_id = auth.uid()`, `status = 'active'`, `moderation_status = 'clean'`, `audience`, `profiles p`, and `p_post_id is null` appear anywhere inside the extracted function text.
- These assertions pass even with F-01/F-02 present: tokens exist, but no test models an attacker's listing images referencing another user's object/URL, no role/JWT switching, no negative expected-deny assertions, and no execution of `can_view_media_object`, `authorize_media_access`, Storage RLS, or the edge function.

### Impact

- False confidence before staging/production: the tests do not prove `42P17` is gone at runtime, that policies are syntactically valid against the actual schema, that helper grants work under `authenticated`, or that authorization semantics are preserved.
- The reported 12/12 targeted and 274/274 repository passing results do not mitigate the P1 authorization defect.

### Recommended correction

- Keep string checks as smoke tests only.
- Add an isolated staging/CI integration suite using a real PostgreSQL/Supabase schema with role/JWT switching covering the full actor matrix and explicit malicious cases from F-01/F-02.
- Add tests for NULL/empty inputs, withdrawn applications, cross-organization access, unauthorized panelist, placement consent/no-consent, cross-college/global/anonymous Marketplace access, and private bucket metadata.

---

## F-04 — P3 (pre-existing) — Legacy ATS helper RPCs remain caller-supplied `p_user` oracles

| Field | Detail |
|---|---|
| **ID / Severity** | **F-04 / P3** (pre-existing; not introduced by `0123`) |
| **Exact location** | `supabase/migrations/0121_advanced_recruitment_ats.sql:687-725` (`can_access_application`), `728-775` (`can_access_interview`), `777-803` (`is_verified_placement_cell_member`), `805-836` (`can_placement_cell_view_application`); grants `838-845` |
| **Status** | Pre-existing observation |

### Evidence

The new `0123` helpers correctly avoid caller-supplied `p_user` and bind to `auth.uid()`. However, the existing helpers remain `SECURITY DEFINER` SQL functions with an explicit/default `p_user uuid` argument and are still granted to `authenticated`:

```sql
grant execute on function public.can_access_application(uuid, uuid) to authenticated;
grant execute on function public.can_access_interview(uuid, uuid) to authenticated;
grant execute on function public.is_verified_placement_cell_member(uuid, uuid) to authenticated;
grant execute on function public.can_placement_cell_view_application(uuid, uuid, uuid) to authenticated;
```

Any authenticated caller can pass an arbitrary UUID as `p_user` and receive a boolean result from these RPCs. This is a low-impact existence/authorization oracle (needs known/guessed application/interview/org/user UUIDs; no row data returned) and predates `0123`; it is noted so Pass 4 claims that caller-spoofing is removed are not over-read.

### Recommended correction (separate follow-up)

- Restrict or remove direct EXECUTE on these legacy helpers where not needed externally, or split internal `p_user` variants from `auth.uid()`-bound public RPCs, mirroring the `0123` helper pattern.

---

## F-05 — P2 (pre-existing/carried) — `is_opportunity_visible_to` / `is_event_visible_to` EXECUTE revokes still break direct REST reads

| Field | Detail |
|---|---|
| **ID / Severity** | **F-05 / P2** (pre-existing; explicitly out of `0123` scope in `docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md:59`) |
| **Exact location** | `0120_campus_careers_system.sql:746` (`revoke all on function public.is_opportunity_visible_to(uuid, uuid) from public, anon, authenticated;`) and policy use `:756-761`; `0119_hybrid_events_and_orgs.sql:482` (`revoke all on function public.is_event_visible_to(uuid, uuid) from public, anon, authenticated;`) and policy use `:520-525` |
| **Status** | Pre-existing; unchanged by `0123` |

### Evidence

Both helper functions are referenced inside `authenticated` RLS policies, but EXECUTE is revoked from `authenticated` with no later grant in the reviewed migrations. This is consistent with the Pass 4 document's own note (`docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md:59`) that direct PostgREST `SELECT`s on `public.opportunities` / `public.placement_outcomes` and `public.events` fail with `42501`. `0123` does not modify these functions or policies.

### Impact

- Not caused by `0123`; however staging tests that directly `SELECT` these tables under an authenticated role will fail with `42501`, and the existing production REST behavior remains broken until separately fixed.
- `0123`'s `can_view_media_object` / `authorize_media_access` call `is_event_visible_to` inside `SECURITY DEFINER` functions as owner, so this grant issue is not expected to block those internal calls; it must still be tracked separately.

### Recommended correction (separate owner-approved migration)

- Review policy-helper EXECUTE grants and restore the minimal required grants (or refactor policy predicates), with the same thorough negative authorization tests as the rest of the matrix.

---

## 1. Confirmed Security Properties / Checks Not Finding Defects

- **ATS helper design:** four new helpers use `SECURITY DEFINER`, `STABLE`, `SET search_path = ''`, schema-qualified references, `auth.uid()`-only binding, and are revoked from `PUBLIC`/`anon` and granted to `authenticated` (`0123:28-131`).
- **ATS policy semantics:** recreated policies (`0123:137-220`) match the original `0121` predicates for applicant, reviewer, placement consent, sensitive history actions, and bucket-scoped resume access; no authorization broadening relative to `0121` was identified in those seven policies.
- **Resume confidentiality:** `career_resumes_select_authorized` remains limited to `bucket_id = 'career-resumes'`; the helper denies unrelated/cross-org users and non-consented placement cells; withdrawn application resumes are denied outside the applicant's own folder; private buckets are not made public by `0123`.
- **Other buckets:** chat-media/resources/org-verification-docs do not call the new helpers and do not inherit resume or Marketplace media rules.
- **SQL dependency order:** helpers exist before policies; media function replacement retains signature and existing policy dependencies; no undefined function, missing column, or invalid referential relationship was found by static inspection.

---

## 2. Required Approval Gate

**Verdict: FAIL — do not execute `0123` on staging or production until F-01, F-02, and F-03 are corrected and re-reviewed.**

Minimum re-review evidence required:
1. Corrected forward migration or replacement candidate that binds Marketplace image authorization to listing owner/object namespace and removes the unsafe `authorize_media_access` Marketplace branch unless safely scoped.
2. Isolated staging runtime tests (positive + negative) for all matrix scenarios, including malicious draft-listing references to private `media` keys and private ImageKit/B2 post URLs.
3. Re-run static review and obtain explicit owner approval before any production scheduling.

---

## 3. Explicit Safety Confirmation

- **No files modified except the two requested new report files:**
  - `docs/POST_PASS4_INDEPENDENT_SECURITY_REVIEW.md`
  - `docs/POST_PASS4_INDEPENDENT_SECURITY_FINDINGS.md`
- **No SQL was executed** — not against production, not against staging, and not against any local database.
- No credentials, tokens, or production data were accessed; no users, applications, listings, storage objects, payments, or QA-004 data were created, modified, or cleaned up.
- No deployment, commit, push, or browser test was performed.
- This review stops after the independent static assessment; staging/production execution is not approved automatically.
