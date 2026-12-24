# CAMPUS — Pass 2: Organization Verification & Admin Review

This document describes the additive Pass 2 implementation covering verification request submission, private document storage, reviewer workflows, suspension controls, and immutable audit history.

## 1. Migration Number & Database Changes (`0118_organization_verification.sql`)

Verified latest migration prior to Pass 2 was `0117_organization_memberships.sql`; Pass 2 creates **`supabase/migrations/0118_organization_verification.sql`**. Historical migrations `0001`–`0117` were not edited.

### Tables Added
- **`public.organization_verification_requests`**
  - Captures `organization_id`, `submitted_by`, `legal_name`, `organization_type`, `official_website`, `official_email`, `contact_person_name`, `contact_person_role`, `contact_email`, `contact_phone`, `registration_number`, `description`, `document_references` (`jsonb`), `status` (`draft | pending | under_review | additional_information_required | approved | rejected | withdrawn`), `reviewed_by`, `reviewed_at`, `review_notes`, `rejection_reason`, `submitted_at`, `created_at`, `updated_at`.
  - Unique partial index `org_verif_active_request_uniq` restricts one active in-flight request (`draft`, `pending`, `under_review`, `additional_information_required`) per organization while keeping all historical `approved`, `rejected`, and `withdrawn` requests untouched.
- **`public.organization_verification_history`**
  - Append-only timeline recording `organization_id`, `request_id`, `actor_id`, `actor_kind`, `action`, `previous_request_status`, `new_request_status`, `previous_org_status`, `new_org_status`, `notes`, and `created_at`.
  - Trigger `org_verif_history_immutable` rejects `UPDATE` and `DELETE` attempts.

### Integrity & Lifecycle Rules
- Organization lifecycle `status` (`active | archived | suspended`) remains distinct from `verification_status` (`unverified | pending | verified | rejected | suspended`).
- `enforce_organization_integrity()` was extended (`CREATE OR REPLACE`) to permit transaction-local GUC transitions strictly from `submit_org_verification` (`app.trusted_org_verification = 'member_submit'`) and `withdraw_org_verification` (`'member_withdraw'`) while preventing non-admins from setting `verified`, `rejected`, `suspended`, `verified_at`, or `verified_by`.
- Approving updates `verification_status = 'verified'`, `verified_at = now()`, `verified_by = auth.uid()` without modifying lifecycle status or granting CAMPUS staff roles.
- Rejecting updates `verification_status = 'rejected'` without archiving or deleting the organization, and resubmissions retain previous rejected rows cleanly.

## 2. Storage Bucket & Document Security

- Private bucket: **`org-verification-docs`** (`public = false`, max `10 MB`, allowed MIME types: `application/pdf`, `image/jpeg`, `image/png`, `image/webp`).
- Object key convention: `<organization_id>/<uploader_user_id>/<timestamp>-<filename>`.
- Storage RLS (`storage.objects`):
  - `INSERT`: `authenticated` users only when `account_can_write(auth.uid())`, folder 1 is an active non-suspended organization where caller passes `is_org_admin(org_id)`, and folder 2 equals `auth.uid()::text`.
  - `SELECT`: limited to `can_review_org_verification()` OR `is_org_admin(org_id)` (ordinary `editor`/`recruiter`/`viewer` roles and competing organizations cannot access or sign documents).
  - `UPDATE`: no update policy (documents cannot be silently overwritten in place).
  - `DELETE`: allowed only by `is_org_admin(org_id)` when the object path is not referenced in any `pending`, `under_review`, `additional_information_required`, or `approved` verification request.
- Preview/download uses short-lived signed URLs (`createSignedUrl(path, 180)`). Document paths are excluded from public organization queries.

## 3. Staff Authorization, Anti-Self-Approval & RPC Contracts

- Gate function `public.can_review_org_verification()` requires `auth.uid() IS NOT NULL`, `public.is_admin()`, and active staff scope via `has_op('org.verify')`, `has_op('colleges.manage')`, or `has_op('moderation.act')` (compatible with existing `0043` default admin scopes and `*` super-admin accounts).
- Review RPCs (`mark_org_verification_under_review`, `request_org_verification_information`, `approve_org_verification`, `reject_org_verification`, `suspend_verified_organization`) reject callers if `submitted_by = auth.uid()`, `created_by = auth.uid()`, or `is_org_member(organization_id)` is true.
- Client-supplied `reviewed_by` / `verified_by` / approval statuses are never accepted; all mutations record immutable rows in `organization_verification_history` and `staff_audit_log`.
- Direct table `INSERT`, `UPDATE`, and `DELETE` are revoked on both verification tables (`SELECT` RLS scoped to `can_review_org_verification() OR is_org_admin(organization_id)`).

## 4. Verification Lifecycle

1. `unverified` -> Org owner/admin saves `draft` via `update_org_verification_draft` or submits via `submit_org_verification` -> request `pending`, org `pending`.
2. Staff reviewer marks `under_review` (`mark_org_verification_under_review`), or requests details (`request_org_verification_information` -> request `additional_information_required`).
3. Org owner/admin may withdraw (`withdraw_org_verification` -> request `withdrawn`, org restored to `unverified` or prior `rejected`) or update and resubmit (`resubmitted`).
4. Staff reviewer approves (`approve_org_verification` -> request `approved`, org `verified`) or rejects with mandatory reason (`reject_org_verification` -> request `rejected`, org `rejected`).
5. Staff may separately suspend a verified organization (`suspend_verified_organization` -> org `verification_status = 'suspended'`).

## 5. Deployment Dependencies & Manual Test Checklist

- **Dependency Order**: Apply `0116_organizations_foundation.sql`, then `0117_organization_memberships.sql`, then `0118_organization_verification.sql`. Ensure `0043_staff_foundation.sql` (`is_admin()`, `has_op()`, `account_can_write()`, `log_staff_action()`) is present (already live in production).
- **Manual Verification After Remote Deployment**:
  1. Sign in as Org Owner A: create an org, upload PDF/PNG to Verification tab, Save Draft, Withdraw, then Submit.
  2. Sign in as Org Member (`viewer`) of Org A: confirm private documents and edit form are inaccessible.
  3. Sign in as Org Owner B: confirm reading Org A's verification request or generating a signed URL for Org A's document fails (`403` / RLS error).
  4. Sign in as Staff Reviewer (`colleges.manage` / `org.verify`): attempt self-review if owner -> must be blocked; inspect another org's submission in `Staff Console -> Organization Verification`, view signed document, request info, approve resubmission, verify history timeline + `staff_audit_log`, then test rejection with mandatory reason and suspension flow.
