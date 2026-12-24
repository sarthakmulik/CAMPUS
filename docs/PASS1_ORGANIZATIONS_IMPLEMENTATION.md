# CAMPUS — Pass 1: Organization Foundation & Memberships

This document records the Pass 1 implementation for organization workspaces inside CAMPUS (`0116_organizations_foundation.sql`, `0117_organization_memberships.sql`, `src/lib/organizations.ts`, `WorkspaceSwitcher.tsx`, and `OrgStudio.tsx`).

## 1. Schema Summary

- **`public.organizations` (`0116_organizations_foundation.sql`)**
  - Stores independent and institutional organization workspaces (`institution`, `club`, `committee`, `placement_cell`, `company`, `startup`, `organizer`, `recruiter`, `brand`).
  - Enforces case-insensitive unique slugs (`organizations_slug_uniq` on `lower(slug)`).
  - Supports nullable coexistence links (`linked_club_id -> public.clubs`, `linked_brand_id -> public.ad_brands`) without modifying or migrating existing clubs or brands.
  - Enforces cycle-free 2-level hierarchy (`parent_org_id` only references an active top-level `'institution'` with `parent_org_id IS NULL`) and verification-field protection (`enforce_organization_integrity()` blocks non-admin writes to `verification_status`, `verified_at`, and `verified_by`).
- **`public.organization_members` & `public.organization_invitations` (`0117_organization_memberships.sql`)**
  - Roles: `owner`, `admin`, `editor`, `recruiter`, `viewer` (invitations exclude `owner`).
  - Non-recursive `SECURITY DEFINER` role helpers (`has_org_role`, `is_org_member`, `is_org_owner`, `is_org_admin`) with `search_path = ''`, explicit `REVOKE ALL FROM public, anon`, active membership enforcement, and suspension filtering (`account_status <> 'suspended'`).
  - Trigger + RPC-locked last-owner protection (`prevent_last_active_org_owner_loss`) ensures an organization never loses its last active owner.
  - RPC-only mutation boundary: zero permissive `INSERT`/`UPDATE`/`DELETE` RLS policies across all three organization tables.

## 2. RPC Contracts

- `create_organization(...)` — validates slug/URL/email, optional club/brand ownership, and creates both organization (`unverified`, `active`) and creator `owner` membership.
- `update_organization(...)` — restricted to active org `owner`/`admin`; edits profile fields only (never verification or hierarchy).
- `create_child_organization(...)` — creates `club`, `committee`, or `placement_cell` strictly under a top-level active `institution`.
- `invite_org_member(...)` / `respond_org_invite(...)` / `revoke_org_invite(...)` / `list_my_org_invites()` / `list_org_invites(...)`.
- `set_org_member_role(...)` / `remove_org_member(...)` — prevents non-owner admins from granting/modifying `'owner'`, locks the org row, and preserves at least one active owner.
- `list_my_organizations()` / `list_org_members(p_org_id)` — scoped to active memberships cleanly without RLS recursion.

## 3. Future Support for External Recruiters & College Affiliation

Currently, `src/lib/auth.tsx` (`loadMember`) requires `Boolean(row?.username && row?.college_id)` for non-staff accounts, which guarantees college-scoped student onboarding. Pass 1 intentionally preserves this rule.

In a future onboarding pass (Pass 2+), external recruiters, companies, and organizers who do not attend a college can be supported cleanly without weakening student onboarding by:
1. Adding an explicit `account_kind` (`'student' | 'organization_member'`) step at signup/intent selection in `OnboardingWizard`.
2. Allowing `account_kind = 'organization_member'` profiles to finish onboarding with `college_id = null` ONLY when linked to a created organization or an accepted `organization_invitations` record (or pending org application), keeping student feeds/discovery strictly scoped to `account_kind = 'student'` + `college_id`.
3. Never relaxing the `college_id` check for student accounts.
