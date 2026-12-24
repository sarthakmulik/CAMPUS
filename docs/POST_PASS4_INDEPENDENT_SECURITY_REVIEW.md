# Post-QA Remediation Pass 4 — Independent Migration Security Review (`0123`)

**Date:** 2026-12-23  
**Reviewer role:** Independent QA / security reviewer (QA-only, static inspection)  
**Candidate migration:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`  
**Supporting claims reviewed:** `docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md`, `docs/POST_QA_REMEDIATION_PASS4.md`  
**Schema context reviewed:** `supabase/migrations/0119_hybrid_events_and_orgs.sql`, `0120_campus_careers_system.sql`, `0121_advanced_recruitment_ats.sql`, `0122_monetization_and_payments.sql`, plus the storage/media policies/functions in `0019_marketplace.sql`, `0051_media_lockdown.sql`, `0055_r2_media.sql` and related migrations.  
**Method:** Static source/migration/test inspection only. No SQL was executed and no browser test was needed or attempted.

**Safety confirmation:** No source code, SQL migration, test, configuration, or existing documentation file was modified. Only the two requested review reports were created. No migration was executed anywhere; no SQL was run against production or staging; no credentials were used; no users, applications, listings, storage objects, payments, or QA-004 data were created, modified, or cleaned up; nothing was deployed, committed, or pushed.

---

## 1. Overall Verdict

# FAIL

The migration is structurally coherent and appears syntactically valid against the `0119`–`0122` schema, and the new ATS/resume helper functions preserve the original policy predicates closely. However, the Marketplace media authorization added in `0123` contains a **high-risk access-control flaw**:

- Any authenticated user can create or edit their own Marketplace listing and place an arbitrary private-media URL/path in `marketplace_listings.images`.
- `public.can_view_media_object` (lines 295–329) trusts that URL suffix and the listing owner branch, so the user can obtain storage read/signing authorization for **another user's known private `media` object** (including a draft listing, with no moderation/publication needed).
- `public.authorize_media_access` (lines 430–457) trusts the same attacker-controlled `images` entry, so `get-media-url` can mint signed delivery URLs for **private ImageKit restricted post/thumbs media and private B2 media** whose canonical URL was placed in the attacker's listing.

This violates the core confidentiality boundary that `0123` is intended to preserve while fixing QA-002. The unit tests are regex/substring checks only and would not detect this flaw. **0123 must not be approved for staging or production execution as written.** Fix the Marketplace authorization design and add negative runtime tests first.

### Findings summary

| ID | Severity | Finding | Status |
|---|---|---|---|
| **F-01** | **P1** | `can_view_media_object` authorizes arbitrary private `media` objects from attacker-controlled Marketplace `images` URLs | Open — blocker |
| **F-02** | **P1** | `authorize_media_access` allows attacker-controlled listing images to authorize private ImageKit/B2 post media signing | Open — blocker |
| **F-03** | **P2** | Pass 4 tests are static text-matching assertions only; they do not validate RLS behavior or negative authorization cases | Open — required before staging sign-off |
| **F-04** | P3 | Pre-existing ATS helper RPCs still expose caller-supplied `p_user` oracle parameters | Pre-existing (not introduced by `0123`) |
| **F-05** | P2 | Pre-existing `is_opportunity_visible_to` / `is_event_visible_to` EXECUTE revokes leave direct REST reads broken (`42501`) | Pre-existing, out of `0123` scope; acknowledged in Pass 4 |

No undefined function, missing column, invalid function return type, incorrect relationship, or dependency-order defect was found in `0123` by static inspection. The blocker is semantic authorization, not SQL syntax.

---

## 2. SQL Correctness Review

### 2.1 Structure and execution ordering

| Check | Result | Evidence / notes |
|---|---|---|
| Single transaction wrapper | Pass | `begin;` line 22, `commit;` line 464 |
| Historical migrations untouched | Pass (as submitted) | Only `0123_qa002_storage_signing_and_ats_rls_fix.sql` reviewed; no edits implied to `0001`–`0122` |
| Functions defined before policy use | Pass | Helpers lines 28–121 precede policy recreation lines 137–220; media functions lines 228–462 use existing helpers/tables only |
| Policy replacement syntax | Pass | Each policy is `drop policy if exists` + `create policy ... on <table> for select to authenticated using (...)`; names match the policies in `0120`/`0121` |
| Schema-qualified references | Pass in new helpers/media functions | `public.*`, `storage.foldername(...)`, `auth.uid()`; `set search_path = ''` on all six functions |
| Transactional ordering risk | None found statically | `CREATE OR REPLACE FUNCTION` keeps existing signatures/OIDs for `can_view_media_object(text)` and `authorize_media_access(text, uuid)`; existing storage policy from `0051` continues to reference the function |
| Dependent function existence | Pass | `can_access_interview(uuid, uuid)` and `can_placement_cell_view_application(uuid, uuid, uuid)` exist in `0121` lines 728–836; all called table columns exist in `0119`–`0122` |
| Ambiguous reference | None identified | `FROM unnest(...) AS img_url` is valid PostgreSQL scalar-function aliasing; explicit `AS u(img_url)` would be clearer but is not required |
| Function ownership | Conditional | No `ALTER FUNCTION ... OWNER TO` is present. Correctness depends on the standard Supabase migration runner owning the tables/functions (or otherwise bypassing RLS) so `SECURITY DEFINER` bodies bypass RLS as intended. Verify ownership in staging before relying on recursion removal |

### 2.2 New SECURITY DEFINER helpers

All four helpers use `language sql`, `stable`, `security definer`, `set search_path = ''`, return `boolean`, bind to `auth.uid()` only, return false on NULL auth/candidate IDs, are revoked from `public, anon`, and granted only to `authenticated`.

| Function | Lines | Signature / return | Semantics vs original | Verdict |
|---|---:|---|---|---|
| `public.is_application_applicant(p_application_id uuid)` | 28–44 | `(uuid) -> boolean` | `auth.uid() is not null` AND exists application with `id = p_application_id` and `applicant_id = auth.uid()`. Equivalent to inline applicant checks in `0121` policies (no status filter, matching original). | Sound; fail-closed |
| `public.has_applied_to_opportunity(p_opportunity_id uuid)` | 46–62 | `(uuid) -> boolean` | `auth.uid() is not null` AND exists application for opportunity by caller. Equivalent to original assessment-policy inline check. | Sound; fail-closed |
| `public.has_interview_access_for_application(p_application_id uuid)` | 64–80 | `(uuid) -> boolean` | `auth.uid() is not null` AND exists interview for application where `public.can_access_interview(iv.id, auth.uid())`. Equivalent to original applications-policy interview branch and removes invoker-RLS recursion. | Sound; fail-closed |
| `public.can_view_career_resume_object(p_object_name text)` | 82–121 | `(text) -> boolean` | Folder-owner branch OR active non-withdrawn application matching `resume_path` where caller has `can_access_application`, panelist `can_access_interview`, or consented placement-cell drive access. Mirrors `0121` lines 1058–1090. | Semantics preserved; fail-closed on null/empty name |

Small differences found and checked:
- `can_view_career_resume_object` adds `coalesce(p_object_name,'') <> ''` and `auth.uid() is not null` guards. These only make NULL/empty input fail closed; no loosening.
- `opp_applications_select_policy` adds `placement_drive_id is not null` (line 148). The original join `d.id = opportunity_applications.placement_drive_id` could not match NULL anyway, so semantics are equivalent.

### 2.3 Recreated ATS and storage policies

| Policy | Table / command / role | Lines | Comparison to `0121` | Result |
|---|---|---:|---|---|
| `opp_applications_select_policy` | `public.opportunity_applications`, SELECT, authenticated | 137–157 | Keeps `applicant_id = auth.uid()`, `can_access_application`, placement-consent branch; replaces inline `opportunity_interviews` query with definer helper `has_interview_access_for_application(id)` | Equivalent; recursion removed |
| `opp_interviews_select_authorized` | `public.opportunity_interviews`, SELECT, authenticated | 159–167 | Keeps `can_access_interview(id, auth.uid())`; replaces inline `opportunity_applications` query with `is_application_applicant(application_id)` | Equivalent; recursion removed |
| `opp_app_history_select_authorized` | `public.opportunity_application_history`, SELECT, authenticated | 169–180 | Keeps restricted action filter (`note_added`, `interview_feedback`, `assigned` hidden from applicant branch); helper replaces inline app query | Equivalent; recursion removed |
| `opp_assessments_select_authorized` | `public.opportunity_assessments`, SELECT, authenticated | 182–190 | Keeps `is_org_member(organization_id)`; replaces inline app-by-opportunity query with `has_applied_to_opportunity(opportunity_id)` | Equivalent; recursion removed |
| `opp_assess_subs_select_authorized` | `public.opportunity_assessment_submissions`, SELECT, authenticated | 192–200 | Keeps `can_access_application`; replaces inline app query with `is_application_applicant` | Equivalent; recursion removed |
| `opp_app_msgs_select_authorized` | `public.opportunity_application_messages`, SELECT, authenticated | 202–210 | Keeps `can_access_application`; replaces inline app query with `is_application_applicant` | Equivalent; recursion removed |
| `career_resumes_select_authorized` | `storage.objects`, SELECT, authenticated | 212–220 | Keeps `bucket_id = 'career-resumes'`; replaces inline applications/interviews/placement subquery with `can_view_career_resume_object(storage.objects.name)` | Scope preserved; recursion removed |

Constraint/table relationships used by the helpers and policies are valid: `opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, `opportunity_application_messages`, `placement_drives`, `marketplace_listings`, and `profiles` all exist with the referenced columns in the reviewed migrations. All existing helper functions called are defined before `0123`.

**Residual note:** `storage.objects` policy `career_resumes_delete_unsubmitted_or_withdrawn` from `0120_campus_careers_system.sql:678-697` still contains an inline `public.opportunity_applications` query. It is a `FOR DELETE` policy, not on the `SELECT`/signing path, and after `0123` the `opportunity_applications` policy no longer creates a cycle back to it. It is not a `42P17` blocker, but cleaning it up is a reasonable follow-up hardening item.

### 2.4 Media functions (`can_view_media_object`, `authorize_media_access`)

- Existing `posts`, `clubs`, `events`, and `ad_campaigns` branches were preserved line-for-line in substance from `0119` lines 536–696.
- Both functions retain `set search_path = ''`, `SECURITY DEFINER`, `STABLE`, and the prior `revoke ... from public` / `grant ... to anon, authenticated` boundary.
- The new Marketplace branches are syntactically plausible but **semantically unsafe** because they treat values inside `marketplace_listings.images` as trusted authorization identifiers. See F-01 and F-02 in `docs/POST_PASS4_INDEPENDENT_SECURITY_FINDINGS.md`.
- Line-level SQL correctness is therefore not the blocker; the SQL executes against caller-controlled listing metadata that is not bound to the object owner or to a visible post.

---

## 3. RLS Authorization Matrix

### 3.1 ATS / career resume matrix

Notation: **ALLOW/DENY** is for `SELECT` under the recreated policies. “Active” below means the application is not `withdrawn` where the helper filters status. Existing pre-existing quirks are marked.

| Actor / scenario | `opportunity_applications` | `opportunity_interviews` | History / assessment submissions / application messages | `opportunity_assessments` | `career-resumes` object | Basis / notes |
|---|---|---|---|---|---|---|
| Applicant accessing own active application | **ALLOW** | **ALLOW** own interviews | **ALLOW** own non-sensitive history; own submissions/messages | **ALLOW** (applied to opportunity) | **ALLOW** own folder `<uid>/...` | Lines 143, 160–167, 170–180, 182–190, 192–210, 82–121 |
| Unrelated authenticated student | **DENY** | **DENY** | **DENY** | **DENY** (unless org member/applicant) | **DENY** | `can_access_application`, `can_access_interview`, and applicant helpers all scope to org/assignment or `auth.uid()` |
| Org owner/admin/recruiter (active organization and member) | **ALLOW** | **ALLOW** | **ALLOW** | **ALLOW** (`is_org_member`) | **ALLOW** | `can_access_application` requires active org, non-suspended org/account, `a.status <> 'withdrawn'` (lines 687–725); `can_access_interview` lines 728–774 |
| Assigned org reviewer | **ALLOW** assigned active applications | **ALLOW** assigned active applications | **ALLOW** assigned active applications | **ALLOW** (`is_org_member`) | **ALLOW** for assigned active application | Reviewer path requires `assigned_recruiter_id = p_user` or assignment row; see `0121` lines 714–723 |
| Authorized interviewer / assigned panelist | **ALLOW** while assigned interview is active and application not withdrawn | **ALLOW** via `can_access_interview`; own panel row visible | **DENY** by reviewer policies (not `can_access_application`, not applicant), except own panel row data | **ALLOW** as org member (`is_org_member` is broad) | **ALLOW** via `can_access_interview` when interview exists | `can_access_interview` requires role `interviewer`, status not `cancelled`, panelist row, active org/member/account (lines 728–774) |
| Unauthorized interviewer (org member, not panelist) | **DENY** | **DENY** | **DENY** | **ALLOW** via broad `is_org_member` pre-existing rule | **DENY** | No interview access; org-member assessment visibility is pre-existing behavior from `0121` lines 965–977 |
| Placement cell with verified membership, drive, consent, same college | **ALLOW** application row (including withdrawn — see note) | **DENY** unless also org staff/interviewer | **DENY** (placement-cell role is not `can_access_application`) | **DENY** unless `is_org_member` of the opportunity org | **ALLOW** for non-withdrawn application resume | Applications branch lines 146–156; resume branch lines 108–117 + `can_placement_cell_view_application`; consent required by both |
| Placement cell without consent, wrong college, or cross-org | **DENY** | **DENY** | **DENY** | **DENY** unless org member | **DENY** | Outer `placement_consent_granted = true`, drive organization, college, and `is_verified_placement_cell_member` checks |
| Withdrawn application — applicant | **ALLOW** own application row (no withdrawn filter on `applicant_id = auth.uid()`) | **ALLOW** own interviews via applicant helper | **ALLOW** own non-sensitive history/submissions/messages | **ALLOW** (helper has no withdrawn filter) | **ALLOW** own folder (folder-owner branch is outside `status <> 'withdrawn'`) | Matches original `0121` semantics; not a new regression |
| Withdrawn application — org staff / reviewer / interviewer | **DENY** | **DENY** | **DENY** | **DENY** for applicant path; org staff still `ALLOW` via `is_org_member` | **DENY** | `can_access_application` and `can_access_interview` require `a.status <> 'withdrawn'`; resume helper line 99 explicitly requires `a.status <> 'withdrawn'` |
| Withdrawn application — consented placement cell | **ALLOW** application row (pre-existing gap) | **DENY** unless other role | **DENY** | **DENY** unless org member | **DENY** resume (`status <> 'withdrawn'`) | Application policy line 146 has no status filter and `can_placement_cell_view_application` has none; pre-existing `0121` behavior, preserved by `0123` |
| Anonymous (`anon`) | **DENY** | **DENY** | **DENY** | **DENY** | **DENY** | Table grants/policies are `authenticated` only; new helpers revoked from `anon` |
| Cross-organization staff | **DENY** | **DENY** | **DENY** | **DENY** unless member of that opportunity's org | **DENY** | Org membership joins are by `o.organization_id`; cross-org drive membership fails `d.organization_id` / college checks |

**Important semantic note:** `0123` preserves the original authorization semantics rather than tightening them. In particular:
- Applicant-visible records do not gain a withdrawn filter (consistent with `0121`).
- `opportunity_assessments` remains visible to any active organization member via `is_org_member(organization_id)`, not only assigned recruiters; this is pre-existing `0121` behavior.
- Consent-gated placement-cell access to the withdrawn application row is also pre-existing `0121` behavior; the resume object itself is denied for withdrawn applications.

### 3.2 Marketplace listing / media authorization matrix

These predicates exist in `can_view_media_object` lines 295–329 and `authorize_media_access` lines 430–457. They mirror the listing RLS visibility predicate in `0019_marketplace.sql` lines 89–105, but the media authorization adds the injection flaw in F-01/F-02.

| Actor / listing state | Listing image URL authorized? | Notes |
|---|---|---|
| Listing owner (any own listing status, including draft/removed) | **ALLOW** for own listing's image URL; **effectively ALLOW for arbitrary injected path/URL (F-01/F-02)** | Owner branch `l.owner_id = auth.uid()` is not restricted by `status` or `moderation_status`; with attacker-controlled `images`, this is overbroad |
| Moderation staff with `has_op('moderation.read')` | **ALLOW** | Intended staff review capability; still inherits injected-path exposure |
| Signed-in viewer, `status='active'`, `moderation_status='clean'`, `audience='global'` | **ALLOW** | Matches listing RLS; this also makes an attacker's injected URL viewable by every signed-in viewer if the attacker publishes a clean global listing |
| Signed-in viewer at matching `profiles.college_id`, active/clean, `audience='college'` | **ALLOW** | Same-college scope preserved |
| Signed-in viewer from another college for a college-scoped listing | **DENY** | `l.college_id = viewer profiles.college_id` fails |
| Non-owner viewing draft/reserved/sold/archived/removed listing image | **DENY** by status/moderation predicate, unless URL was injected into a visible listing | `l.status='active'` and `moderation_status='clean'` are not met; owner-only branch does not match non-owner |
| Anonymous (`anon`) for Marketplace media | **DENY** | Explicit `auth.uid() is not null`; however the pre-existing posts/clubs/events branches remain available to `anon` by design |
| Deleted listing | **DENY** | No row remains in `marketplace_listings` |

**Marketplace verdict:** the listing audience/status scoping is preserved, but the authorization unit is the URL text in a writable listing array, not proof that the requested object belongs to the listing/owner. F-01 and F-02 are critical to fix before accepting this matrix.

---

## 4. Storage Security Review

| Requirement | Result | Evidence / assessment |
|---|---|---|
| No private bucket becomes public | **Pass for bucket metadata; FAIL for effective privacy** | `0123` contains no `UPDATE storage.buckets` or bucket DDL; `media` was made private in `0051` line 183, `career-resumes`/`org-verification-docs`/`chat-media` are private by creation. However F-01 lets any authenticated attacker obtain read/sign access to known private `media` keys through RLS, defeating effective privacy even while `public = false` |
| Resume objects remain inaccessible to unrelated users | **Pass** | `career_resumes_select_authorized` is scoped to `bucket_id = 'career-resumes'` and calls `can_view_career_resume_object`; folder-owner, assigned active-application reviewer, active non-cancelled panelist, and consented same-college placement cell only |
| Other private buckets do not inherit resume-specific rules | **Pass** | The helper is only referenced in the `career-resumes` policy; `chat-media`, `resources`, `org-verification-docs` keep their existing bucket-scoped policies |
| Marketplace image authorization checks actual listing image path and ownership/scope | **FAIL** | It checks only array membership/suffix (`0123` lines 300–308, 436) inside a row the owner controls via `create_listing`/`update_listing` (`0019` lines 263–420), and listing `images` validation accepts any `https?://` URL (`0019` lines 225–235). There is no binding to `l.owner_id` folder prefix or Storage host/object ownership |
| Signed URL access does not create cross-user/cross-organization disclosure | **FAIL** | Supabase Storage policy `media visible via campaign post` (`0051` lines 173–176) calls `can_view_media_object`, which now grants read authority from injected listing image names (F-01). `get-media-url/handler.ts` calls `authorize_media_access` at lines 80–103 for ImageKit/B2 post lookups (lines 403–408, 472–477), allowing injected listing image URLs to authorize private ImageKit/B2 media (F-02) |
| Existing media authorization behavior remains intact | **Mostly pass, with preserved branches** | Existing `post_media_gate`, `clubs`, `events`, and `ad_campaigns` expressions are preserved. The new Marketplace branch expands the function's trust boundary and breaks the privacy invariant above |

**Signed URL channel details:**
1. **Supabase `media` bucket:** `can_view_media_object(name)` is evaluated by the `media` storage SELECT policy; an attacker can put `https://<any-host>/storage/v1/object/public/media/<victim-key>` in their own listing `images`. The regex at `0123` lines 304–305 strips the prefix and matches `<victim-key>`, and the owner branch at line 311 authorizes it even for a draft listing.
2. **ImageKit / B2 via `get-media-url`:** `authorize_media_access(canonical_url, post_id)` is called by the edge function when signing restricted ImageKit post/thumb URLs and B2 post media. The attacker can put the victim's canonical ImageKit/B2 URL into their own listing `images`; `p_post_id` is null on the request, and `l.images @> array[p_canonical_url]` plus `l.owner_id = auth.uid()` returns true (`0123` lines 430–457). The edge function then signs the private media with its server-side credentials (`handler.ts` lines 403–431 and 472–500).
3. **R2 media namespace:** `can_view_media_source('media', p_key)` delegates to `can_view_media_object(p_key)` in `0055_r2_media.sql` lines 50–56, so the same object-key trust flaw extends to the R2 media signing path for known keys.

**No resume/bucket-public escalation was found.** The Marketplace flaw is a read/sign confidentiality bypass for `media`/hybrid post media, not write/delete access and not a path to career-resumes objects.

---

## 5. Test-Quality Assessment

Reviewed tests: `src/lib/postQaRemediation.test.ts:320-407` (two Pass 4 tests).

| Quality dimension | Assessment |
|---|---|
| Execution against PostgreSQL / schema | **Not present.** Tests only `readFileSync` the migration and run regex/substring assertions; a malformed policy, missing column, wrong function signature, runtime `42P17`, or permission error would not be caught |
| Security behavior coverage | **Insufficient.** No simulated JWT/role matrix; no applicant vs unrelated student vs recruiter vs panelist vs placement-cell vs anon cases; no negative tests for withdrawn application resume denial, cross-org denial, or consent denial |
| Marketplace negative tests | **Missing.** Tests only assert presence of tokens such as `l.owner_id = auth.uid()`, `l.status = 'active'`, `moderation_status`, `audience`, and `profiles p` anywhere inside the function. They do not test that an attacker's listing image URL cannot authorize a different user's object, and the unsafe `l.images` predicate would pass every current assertion |
| Meaningfulness of claimed "breaks 42P17" test | **Low.** It checks absence of selected inline table strings in policy text and presence of helper calls, not actual PostgreSQL policy expansion or function execution as `authenticated` |
| Helper hardening assertions | Partial: checks `SECURITY DEFINER`, `set search_path = ''`, no `p_user`, revoke/grant text. Does not verify `auth.uid()` is actually used in each helper body, nor verify ownership/runtime behavior |
| Private bucket assertion | Weak: only `assert.doesNotMatch(sql0123, /update storage\.buckets\s+set public\s*=\s*true/i)`. This neither proves current bucket privacy nor proves that private objects cannot be read through RLS |
| Staging readiness conclusion | The reported 12/12 and 274/274 passing tests provide no assurance for the security properties of `0123`; they are static string checks and are insufficient as the sole gate before staging/production |

Recommended minimum before approval:
- Isolated staging PostgreSQL/PostgREST/Storage tests with real role JWTs for every actor in the matrix above.
- Explicit malicious cases: (a) attacker creates a draft listing with `images = ['https://.../storage/v1/object/public/media/<victim-key>']` and must receive **DENY** from `can_view_media_object`, storage signing, and R2 signing; (b) same with a victim's ImageKit restricted URL and B2 URL must receive **DENY** from `authorize_media_access` and `get-media-url`.
- Positive tests for legitimate own-listing images, same-college/global clean active listings, moderator access, owner draft access, and all ATS/resume actor scenarios including withdrawn/cross-org/unauthorized panellist.
- Keep static regex tests as supplementary smoke checks only.

---

## 6. Detailed Findings

The authoritative finding details, attack steps, impact, and recommended corrections are in **`docs/POST_PASS4_INDEPENDENT_SECURITY_FINDINGS.md`**. Summary:

- **F-01 (P1):** `0123:295-329` `public.can_view_media_object` — arbitrary Media object authorization via attacker-controlled `marketplace_listings.images` suffix; owner branch works even on draft/removed listing; impacts Supabase `media` signing/read policy (`0051:173-176`) and R2 `can_view_media_source('media', ...)` (`0055:51-56`).
- **F-02 (P1):** `0123:430-457` `public.authorize_media_access` — arbitrary private ImageKit restricted post/thumb or B2 post media signing via attacker listing image URL; `get-media-url` uses this RPC (`handler.ts:80-103, 403-408, 472-477`); attacker needs only an authenticated account and known/leaked canonical URL.
- **F-03 (P2):** `src/lib/postQaRemediation.test.ts:320-407` — static token/string tests only; no runtime/negative security coverage; would pass with F-01/F-02 present.
- **F-04 (P3, pre-existing):** `0121_advanced_recruitment_ats.sql:687-845` — legacy `can_access_application(uuid, uuid)`, `can_access_interview(uuid, uuid)`, `is_verified_placement_cell_member(uuid, uuid)`, and `can_placement_cell_view_application(uuid, uuid, uuid)` remain granted to `authenticated` with caller-supplied `p_user` parameters. New helpers avoid this, but old RPCs remain boolean oracles; not introduced by `0123`.
- **F-05 (P2, pre-existing/carried):** `0120_campus_careers_system.sql:746,756-761` and `0119_hybrid_events_and_orgs.sql:482,520-525` — `is_opportunity_visible_to` and `is_event_visible_to` have EXECUTE revoked from `authenticated` yet are used in table RLS policies, consistent with the documented direct REST `42501` failures. `0123` did not change these and Pass 4 explicitly treats them as out of scope; they must not be mistaken for `0123` regressions, but they remain live functional blockers for staging/API matrix checks.

---

## 7. Required Corrections Before Any Staging/Production Approval

1. **Fix Marketplace object authorization in both functions before running `0123` anywhere:**
   - Do not authorize an arbitrary `media` object solely because its key appears in `marketplace_listings.images`.
   - Bind the requested object to the listing owner (e.g., require the parsed media path's first segment to equal `l.owner_id::text`, matching the upload namespace in `0052`/upload policy) and require the URL to be a valid Storage `media` URL for the configured project origin. Validate listing image URLs on write in the same ownership/environment boundary.
   - Remove the Marketplace branch from `public.authorize_media_access` unless Marketplace media actually uses ImageKit/B2 and can be bound to a specific listing/object; do not let listing metadata authorize unrelated post/thumb/B2 canonical URLs. If needed for Marketplace only, use a separate listing-scoped signer/check that verifies the listing owner's path and provider.
   - Re-check that an attacker-owned draft/active listing can never confer access to another user's media path or URL, and that normal same-college/global/active listing viewers still work.
2. Add real staging database/Storage/Edge Function negative and positive authorization tests for all actors and the malicious listing-image cases; run the migration against a schema-equivalent staging clone to verify no `42P17`/`42501` and expected pass/deny behavior.
3. Explicitly verify in staging that function owners bypass RLS (standard Supabase ownership) and that all private buckets remain `public = false`.
4. Treat **F-04/F-05** as separate pre-existing hardening items; do not present `0123` as resolving them.

**Staging/Production approval:** **Not granted.** The review stops here after creating these requested reports. No staging or production execution is approved automatically.

---

## 8. Explicit Safety Confirmation

- No files were modified: source code, SQL migrations, tests, config, `.env`, or existing documentation were untouched.
- The only files created by this review are:
  - `docs/POST_PASS4_INDEPENDENT_SECURITY_REVIEW.md`
  - `docs/POST_PASS4_INDEPENDENT_SECURITY_FINDINGS.md`
- **No SQL was executed** — not against production, not against staging, and not against any local database.
- No credentials, tokens, cookies, secrets, or production data were accessed.
- No users, applications, listings, storage objects, payments, or QA-004 data were created, changed, tested live, or cleaned up.
- No deployment, commit, push, or browser test was performed.
