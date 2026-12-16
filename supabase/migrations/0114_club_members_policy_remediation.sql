-- 0114: Communities Phase 8C — Complete public.club_members Direct-Write Lockdown & is_club_admin Retirement
--
-- Remediates all three legacy direct-write RLS policies on public.club_members and
-- retires the obsolete pre-0016 is_club_admin(uuid) helper:
--   1. Drops "open self-service membership" (INSERT):
--      Phase 8B migrated OnboardingWizard.tsx from direct .from('club_members')
--      inserts/deletes to join_club(), leave_club(), and cancel_join_request().
--      All legitimate membership creation now flows through SECURITY DEFINER RPCs
--      (create_club, join_club, respond_invite).
--   2. Drops "club admins change roles" (UPDATE using is_club_admin(club_id)):
--      0016_communities.sql intended "no UPDATE policy" on club_members, but missed
--      dropping this baseline policy. Pre-0016 is_club_admin() checked
--      role in ('admin', 'moderator') without status = 'active', permitting
--      moderators to PATCH club_members rows/roles/statuses directly.
--   3. Drops "users leave clubs" (DELETE using auth.uid() = user_id):
--      0016_communities.sql intended "no DELETE policy" on club_members, but missed
--      dropping this baseline policy. It permitted direct self-deletion by owners
--      (orphaning communities) and banned users (ban evasion).
--   4. Drops public.is_club_admin(uuid):
--      Verified via pg_depend, pg_policies, pg_proc, pg_views, pg_trigger,
--      supabase/functions/, and src/ that "club admins change roles" was its
--      sole remaining dependency.
--
-- Preserves:
--   - Existing SELECT posture on public.club_members (0 direct SELECT policies; RPC reads only)
--   - club_members_role_check, club_members_status_check, club_members_owner_unique
--   - All SECURITY DEFINER membership RPCs and legacy 'admin' owner-alias compatibility

begin;

drop policy if exists "open self-service membership" on public.club_members;
drop policy if exists "club admins change roles" on public.club_members;
drop policy if exists "users leave clubs" on public.club_members;

drop function if exists public.is_club_admin(uuid);

commit;
