-- 0100_cursor_pagination_and_indexes.sql
-- Keyset cursor pagination RPCs + partial covering indexes for public Home feed
-- and Discover Reels so deep pagination avoids O(offset) Postgres row scans.

create index if not exists idx_posts_public_feed_cursor
  on public.posts (created_at desc, id desc)
  where is_published = true and community_id is null;

create index if not exists idx_posts_public_reels_cursor
  on public.posts (created_at desc, id desc)
  where is_published = true and kind = 'reel';

drop function if exists public.list_public_posts_cursor(integer, timestamptz, uuid, uuid);
create or replace function public.list_public_posts_cursor(
  p_limit integer default 20,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_college_id uuid default null
)
returns table (
  id uuid,
  body text,
  kind public.post_kind,
  media_urls text[],
  is_anonymous boolean,
  created_at timestamptz,
  edited_at timestamptz,
  author_id uuid,
  author_display_name text,
  author_username text,
  author_avatar_url text,
  author_is_verified boolean,
  college_id uuid,
  college_short_name text,
  like_count bigint,
  comment_count bigint,
  liked_by_me boolean,
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    case when p.is_anonymous then null else pr.is_verified end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.community_id is null
    and not public.author_hidden(p.author_id)
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
    and (p_college_id is null or p.college_id = p_college_id)
    and (
      p_before_created_at is null
      or (p.created_at, p.id) < (
        p_before_created_at,
        coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
      )
    )
  order by p.created_at desc, p.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50);
$$;

revoke all on function public.list_public_posts_cursor(integer, timestamptz, uuid, uuid) from public;
grant execute on function public.list_public_posts_cursor(integer, timestamptz, uuid, uuid) to anon, authenticated;

drop function if exists public.list_public_reels_cursor(integer, timestamptz, uuid);
create or replace function public.list_public_reels_cursor(
  p_limit integer default 20,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null
)
returns table (
  id uuid,
  body text,
  kind public.post_kind,
  media_urls text[],
  is_anonymous boolean,
  created_at timestamptz,
  edited_at timestamptz,
  author_id uuid,
  author_display_name text,
  author_username text,
  author_avatar_url text,
  college_id uuid,
  college_short_name text,
  like_count bigint,
  comment_count bigint,
  liked_by_me boolean,
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.kind = 'reel'
    and coalesce(array_length(p.media_urls, 1), 0) > 0
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
    and (
      p_before_created_at is null
      or (p.created_at, p.id) < (
        p_before_created_at,
        coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
      )
    )
  order by p.created_at desc, p.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50);
$$;

revoke all on function public.list_public_reels_cursor(integer, timestamptz, uuid) from public;
grant execute on function public.list_public_reels_cursor(integer, timestamptz, uuid) to anon, authenticated;
