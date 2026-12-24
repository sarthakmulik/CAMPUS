# CAMPUS — Pass 3: Hybrid Events & Organization Event Publishing

This document covers Pass 3 integration of verified official organization events into the shared CAMPUS `public.events` and `public.event_rsvps` architecture alongside student-submitted events and community/club events.

## 1. Existing Architecture & Pre-Pass Audit Findings

- `0116_organizations_foundation.sql` already includes `'rejected'` in `organizations.verification_status` (`unverified`, `pending`, `verified`, `rejected`, `suspended`), aligning with Pass 2 (`0118_organization_verification.sql`).
- Pre-Pass-3 audit identified four live issues in the existing Events stack, all resolved safely in **`supabase/migrations/0119_hybrid_events_and_orgs.sql`**:
  1. `0062` group/campus scope parity: `list_events()` and `events` RLS supported `'group'` and `'campus'` audiences, whereas `event_detail()`, `report_event()`, and `list_saved_items()` omitted them. Unified all visibility evaluation through `public.is_event_visible_to(uuid, uuid)`.
  2. Concurrent capacity race: `register_event()` and `cancel_registration()` read `public.events` without `FOR UPDATE`; added row locks (`FOR UPDATE OF e`) and suspended-org registration locks.
  3. Event cover media authorization: `can_view_media_object()` and `authorize_media_access()` only checked posts, ads, and club branding; extended both to authorize visible `public.events.cover_url` assets cleanly plus uploader-scoped cover validation (`is_valid_event_cover_url`).
  4. `save_club_event()` omitted `slug` generation and source tags; updated cleanly while preserving its exact 10-argument signature for `CommunityDetail.tsx`.

## 2. Schema Changes (`0119_hybrid_events_and_orgs.sql`)

- **Role expansion**: Widens `organization_members` and `organization_invitations` role checks to support `event_manager` (`owner | admin | event_manager | editor | recruiter | viewer`), plus `invite_org_member` and `set_org_member_role`.
- **Additive `public.events` columns**:
  - `organization_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL`
  - `event_source text NOT NULL DEFAULT 'student' CHECK (event_source IN ('student', 'club', 'organization'))`
  - `publication_status text NOT NULL DEFAULT 'published' CHECK (publication_status IN ('draft', 'pending', 'published', 'cancelled', 'archived'))`
  - `published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL`
- Historical rows backfilled safely (`club_id -> 'club'`, else `'student'`; `cancelled_at -> 'cancelled'`, `not published -> 'draft'`, else `'published'`).

## 3. Organization Event Publishing Lifecycle & Permissions

- Only `owner`, `admin`, and `event_manager` active members of an active non-suspended organization pass `public.can_manage_org_events(p_org_id, auth.uid())`. Ordinary `editor`, `recruiter`, and `viewer` roles cannot create, edit, or publish organization events or access private attendee lists.
- Active unverified organizations may prepare and save drafts (`p_publish = false`), while live publication (`create_event(..., p_publish = true)`, `publish_event(id, true)`, and `enforce_event_source_integrity` trigger) strictly requires `verification_status = 'verified'` and `status = 'active'`.
- **Suspended Organization Policy**:
  - Existing events are **never deleted**.
  - Creating, editing, or publishing new events is blocked (`42501`).
  - Existing upcoming events are hidden from public discovery tabs (`discover`, `foryou`, `upcoming`, `mycollege`, `following`) and `is_event_visible_to` for non-attendee outsiders, while existing registered attendees retain access to event details and new registrations are blocked (`register_event`).

## 4. RPC Contracts, RLS & Media Security

- Replaced with single non-overloaded signatures (dropping prior signatures first to prevent `PGRST203`):
  - `create_event(..., p_organization uuid DEFAULT NULL)`
  - `update_event(..., p_organization uuid DEFAULT NULL)`
  - `list_events(..., p_source text DEFAULT NULL)` (`'any' | 'organization' | 'club' | 'student'`)
  - `event_detail(p_slug text)`
  - `publish_event`, `register_event`, `cancel_registration`, `report_event`, `list_saved_items`, `save_club_event`
- Added `list_org_events(p_org_id uuid, p_status text DEFAULT 'all')` gated by `is_org_member(p_org_id)` returning counts (`seats_taken`, `waitlisted_count`, `going_count`, `interested_count`, `attended_count`).
- No direct client `INSERT`, `UPDATE`, or `DELETE` policies exist on `public.events`; `tr_block_suspended_writes` applies to both `public.events` and `public.event_rsvps`.

## 5. Notifications & Discovery UI

- Reuses `notify_member` with existing event types (`event_updated` for active org team members upon official publication and for attendees on updates, `event_cancelled`, `event_registered`, `event_promoted`), honoring block/mute lists and `notification_prefs`.
- Reuses `CreateEventWizard.tsx` (publisher selector + verified publish guard), `Events.tsx` (source filters + verified badges alongside student and club events), `EventDetail.tsx` (verified org header, website, contact email, suspended pause banner), and adds an `Events` tab inside `OrgStudio.tsx` via `OrgEventsPanel.tsx`.
- No paid ticketing, payment gateways, refunds, billing, or Careers features were added.

## 6. Deployment & Manual Testing Steps

- Apply sequentially after Pass 1 & Pass 2: `0116` -> `0117` -> `0118` -> `0119`.
- Verify live with two accounts: (1) unverified org manager saving draft and failing publish, (2) verified org `event_manager` publishing public and college-scoped events, (3) concurrent registration honoring `capacity` + waitlist promotion on `cancel_registration`, (4) student/club events appearing equally in `Events`, (5) ordinary member / competing org blocked from attendee list and mutations, and (6) suspended org losing new publishing/registration while keeping attendee history.
