-- Restore super_admin coverage in public.is_admin() while preserving hardened empty search_path.
-- Fixes "Admin access required" errors in Algorithm & AI, Ads, and other is_admin()-gated RPCs
-- when signed in as a super_admin.

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.role in ('admin', 'super_admin')
  );
$$;

revoke all on function public.is_admin() from anon;
grant execute on function public.is_admin() to authenticated;
