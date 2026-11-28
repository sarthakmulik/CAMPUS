-- ============================================================================
-- 0080 — HYBRID MEDIA STORAGE PREPARATION (Phase 1 — Additive Schema Prep)
--
-- Target architecture:
--   - ImageKit        -> post images, avatars, thumbnails (image/webp|jpeg)
--   - Backblaze B2    -> reels / short-form videos (video/mp4 H.264/AAC)
--   - Supabase        -> auth, relational metadata, RLS, edge functions,
--                        and legacy media ('supabase' provider default)
--
-- Non-destructive & zero-downtime guarantees:
--   - Purely additive (PostgreSQL 11+ metadata-only fast defaults).
--   - Preserves all existing rows and legacy Supabase Storage URLs untouched.
--   - Does NOT drop buckets, remove columns, rewrite URLs, or alter RLS.
--   - Grants column-level SELECT on the new posts columns to preserve 0046
--     confession-anonymity column grants without blocking RETURNING selects.
-- ============================================================================

-- 1. public.posts (stores both image/carousel posts AND kind = 'reel' videos)
alter table public.posts
  add column if not exists storage_provider text not null default 'supabase',
  add column if not exists thumbnail_url text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.posts'::regclass
      and conname = 'posts_storage_provider_check'
  ) then
    alter table public.posts
      add constraint posts_storage_provider_check
      check (storage_provider in ('supabase', 'imagekit', 'b2')) not valid;
  end if;
end $$;

alter table public.posts validate constraint posts_storage_provider_check;

-- 0046_confession_anonymity.sql revoked table-level SELECT on public.posts and
-- granted column-level SELECT on all columns except author_id. Explicitly grant
-- SELECT on the newly added metadata columns so client .select(...) continues
-- working while author_id stays strictly inaccessible.
grant select (storage_provider, thumbnail_url) on public.posts to anon, authenticated;

-- 2. public.profiles (stores user avatar_url)
alter table public.profiles
  add column if not exists storage_provider text not null default 'supabase';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.profiles'::regclass
      and conname = 'profiles_storage_provider_check'
  ) then
    alter table public.profiles
      add constraint profiles_storage_provider_check
      check (storage_provider in ('supabase', 'imagekit')) not valid;
  end if;
end $$;

alter table public.profiles validate constraint profiles_storage_provider_check;
