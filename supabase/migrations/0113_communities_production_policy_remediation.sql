-- 0113: Communities Phase 2A — Production RLS & Storage Policy Remediation
--
-- Fixes two issues discovered during live production pg_policies verification:
--   1. Drops three legacy permissive direct-write policies on public.clubs
--      ("club admins update clubs", "users create clubs", "club creators delete clubs")
--      that survived 0016 and bypassed create_club(), update_club(), and
--      archive_club() server-side validation.
--   2. Qualifies storage.objects.name explicitly inside both `resources` bucket
--      Storage policies ("community members upload resources",
--      "resource owner or moderator deletes") where unqualified `name` inside
--      EXISTS (SELECT 1 FROM public.clubs c ...) previously resolved to c.name
--      and raised 22P02 UUID conversion errors.
--
-- Preserves:
--   - Existing SELECT policy ("communities readable per privacy") on public.clubs
--   - Existing active-member, moderator, owner, banned, and archived guards
--   - Existing create_club(), update_club(), archive_club(), delete_club_resource() RPCs

begin;

-- -------------------------------------------------------------------------- --
-- 1. Close legacy direct-write policies on public.clubs                      --
-- -------------------------------------------------------------------------- --
-- Codebase audit confirmed zero direct client INSERT/UPDATE/DELETE operations
-- on public.clubs (only SELECT via loadClubs()); all mutations go through
-- create_club(), update_club(), and archive_club() SECURITY DEFINER RPCs.
-- No replacement permissive write policies are created.

drop policy if exists "club admins update clubs" on public.clubs;
drop policy if exists "users create clubs" on public.clubs;
drop policy if exists "club creators delete clubs" on public.clubs;

-- -------------------------------------------------------------------------- --
-- 2. Fix outer storage.objects.name qualification on resources policies      --
-- -------------------------------------------------------------------------- --
-- Ensures (storage.foldername(storage.objects.name))[1]::uuid evaluates the
-- storage object path rather than public.clubs.name, while keeping bucket,
-- UUID prefix, user folder, active membership, ban, and archived checks intact.

drop policy if exists "community members upload resources" on storage.objects;
create policy "community members upload resources" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'resources'
    and (storage.foldername(storage.objects.name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (storage.foldername(storage.objects.name))[2] = auth.uid()::text
    and not public.am_i_club_banned((storage.foldername(storage.objects.name))[1]::uuid)
    and public.is_club_active_member((storage.foldername(storage.objects.name))[1]::uuid, auth.uid())
    and exists (
      select 1
      from public.clubs c
      where c.id = (storage.foldername(storage.objects.name))[1]::uuid
        and c.archived_at is null
    )
  );

drop policy if exists "resource owner or moderator deletes" on storage.objects;
create policy "resource owner or moderator deletes" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'resources'
    and (storage.foldername(storage.objects.name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and not public.am_i_club_banned((storage.foldername(storage.objects.name))[1]::uuid)
    and exists (
      select 1
      from public.clubs c
      where c.id = (storage.foldername(storage.objects.name))[1]::uuid
        and c.archived_at is null
    )
    and (
      (
        (storage.foldername(storage.objects.name))[2] = auth.uid()::text
        and public.is_club_active_member((storage.foldername(storage.objects.name))[1]::uuid, auth.uid())
      )
      or public.is_club_moderator((storage.foldername(storage.objects.name))[1]::uuid, auth.uid())
    )
  );

commit;
