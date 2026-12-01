/* =====================================================================
   0086_campus_games_foundation.sql — Phase 1: CAMPUS GAMES Foundation
   ---------------------------------------------------------------------
   1. Additive, isolated tables for the CAMPUS GAMES platform:
        - game_catalog         (expandable multi-game & mode registry)
        - game_arenas          (curated presets + custom/anywhere arenas)
        - game_statistics      (extends public.profiles with zero duplicate users)
        - game_achievements    (achievement catalog)
        - game_user_achievements (earned awards per user)
   2. Balanced CAMPUS Leaderboard weights (`game_match_played`, `game_match_won`)
      seeded via existing `leaderboard_weights`.
   3. Privacy & integrity first:
        - RLS enabled on all new tables; direct client mutations on
          game_statistics / game_user_achievements / game_catalog are denied.
        - All reads/bootstrap go through SECURITY DEFINER RPCs (`games_home_summary`,
          `games_leaderboard`) respecting `user_blocks` and existing `follows`.
   ===================================================================== */

-- ---------------------------------------------------------------------
-- 1. Expandable Game Catalog
-- ---------------------------------------------------------------------
create table if not exists public.game_catalog (
  key           text primary key,
  title         text not null,
  tagline       text not null,
  description   text not null,
  category      text not null check (category in ('real_world_gps', 'campus_social', 'strategy', 'party')),
  min_players   integer not null default 2 check (min_players >= 2),
  max_players   integer not null default 10 check (max_players >= min_players),
  supports_gps  boolean not null default true,
  supports_3d   boolean not null default true,
  status        text not null default 'live' check (status in ('live', 'beta', 'coming_soon')),
  sort_order    integer not null default 10,
  config        jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);

alter table public.game_catalog enable row level security;
drop policy if exists game_catalog_read on public.game_catalog;
create policy game_catalog_read on public.game_catalog
  for select using (true);

insert into public.game_catalog (
  key, title, tagline, description, category,
  min_players, max_players, supports_gps, supports_3d, status, sort_order, config
) values
  (
    'manhunt',
    'Real-World Manhunt',
    'Hunters vs Runners across live 3D maps.',
    'Drop anywhere or pick a campus arena. Hunters track moving clues and closing safe zones while runners complete objectives and evade capture until the clock runs out.',
    'real_world_gps',
    2, 10, true, true, 'live', 1,
    jsonb_build_object(
      'defaultDurationMin', 20,
      'defaultHeadStartSec', 60,
      'defaultCaptureRadiusM', 15,
      'supportsModes', jsonb_build_array('classic', 'infection', 'bounty_hunter')
    )
  ),
  (
    'infection',
    'Campus Outbreak',
    'One hunter sparks the swarm — captured runners turn.',
    'An escalating survival mode built on the Manhunt GPS engine. Every captured runner joins the hunt until one survivor remains or time expires.',
    'real_world_gps',
    4, 24, true, true, 'coming_soon', 2,
    jsonb_build_object('baseEngine', 'manhunt')
  ),
  (
    'capture_the_signal',
    'Signal Capture',
    'Two squads race to control campus relay nodes.',
    'Team-vs-team tactical territory control with rotating signal towers and intercept clues.',
    'real_world_gps',
    4, 16, true, true, 'coming_soon', 3,
    jsonb_build_object('baseEngine', 'manhunt')
  ),
  (
    'hide_and_seek',
    'Timed Hide & Seek',
    'Shrink-ring stealth inside a compact campus block.',
    'Runners lock down a hiding sector after a countdown while seekers sweep clues and audio pings.',
    'real_world_gps',
    3, 12, true, true, 'coming_soon', 4,
    jsonb_build_object('baseEngine', 'manhunt')
  )
on conflict (key) do update set
  title = excluded.title,
  tagline = excluded.tagline,
  description = excluded.description,
  status = excluded.status,
  sort_order = excluded.sort_order,
  config = excluded.config;

-- ---------------------------------------------------------------------
-- 2. Play Areas / Arenas (Curated presets + Custom "Play Anywhere")
-- ---------------------------------------------------------------------
create table if not exists public.game_arenas (
  id              uuid primary key default gen_random_uuid(),
  campus_id       uuid references public.campuses(id) on delete set null,
  name            text not null,
  locality        text not null default '',
  city            text not null default 'Anywhere',
  center_lat      double precision not null,
  center_lng      double precision not null,
  default_radius_m integer not null default 450 check (default_radius_m between 100 and 10000),
  boundary_geojson jsonb,
  exclusion_geojson jsonb,
  safety_notes    text not null default 'Stay in well-lit pedestrian paths. Never cross active traffic unsafely or enter restricted property.',
  is_preset       boolean not null default false,
  created_by      uuid references public.profiles(id) on delete set null,
  status          text not null default 'active' check (status in ('active', 'archived')),
  created_at      timestamptz not null default now()
);

create unique index if not exists game_arenas_preset_name_uq
  on public.game_arenas (lower(name), lower(city))
  where is_preset = true;
create index if not exists game_arenas_campus_idx on public.game_arenas (campus_id);

alter table public.game_arenas enable row level security;
drop policy if exists game_arenas_read on public.game_arenas;
create policy game_arenas_read on public.game_arenas
  for select to authenticated
  using (status = 'active');

drop policy if exists game_arenas_insert_own on public.game_arenas;
create policy game_arenas_insert_own on public.game_arenas
  for insert to authenticated
  with check (
    created_by = auth.uid()
    and is_preset = false
    and public.account_can_write(auth.uid())
  );

-- Seed starter preset arenas (supplemented by "Play Anywhere" custom pins)
insert into public.game_arenas (
  name, locality, city, center_lat, center_lng, default_radius_m, safety_notes, is_preset
) values
  (
    'SPPU Main Campus', 'Ganeshkhind', 'Pune', 18.5529, 73.8245, 550,
    'Stick to internal pedestrian campus paths and shaded quads. Avoid Ganeshkhind Road perimeter.', true
  ),
  (
    'COEP Tech Grounds', 'Shivajinagar', 'Pune', 18.5293, 73.8565, 400,
    'Use campus walkways and main ground perimeter safely. Respect academic building restrictions.', true
  ),
  (
    'Fergusson Hill & Campus', 'Deccan Gymkhana', 'Pune', 18.5227, 73.8389, 450,
    'Watch footing on FC Hill trails; avoid steep embankments after dusk.', true
  ),
  (
    'Vetal Tekdi Trail Park', 'Pashan', 'Pune', 18.5256, 73.8168, 600,
    'Play strictly on marked walking trails during daylight hours.', true
  )
on conflict do nothing;

-- ---------------------------------------------------------------------
-- 3. Player Gaming Statistics (linked directly to public.profiles)
-- ---------------------------------------------------------------------
create table if not exists public.game_statistics (
  user_id               uuid primary key references public.profiles(id) on delete cascade,
  games_played          integer not null default 0,
  games_won             integer not null default 0,
  hunter_wins           integer not null default 0,
  runner_wins           integer not null default 0,
  total_captures        integer not null default 0,
  total_escapes         integer not null default 0,
  objectives_completed  integer not null default 0,
  total_survival_sec    integer not null default 0,
  xp                    integer not null default 0,
  level                 integer not null default 1,
  season_xp             integer not null default 0,
  updated_at            timestamptz not null default now()
);

create index if not exists game_statistics_xp_idx on public.game_statistics (xp desc, games_won desc);
create index if not exists game_statistics_season_idx on public.game_statistics (season_xp desc, games_won desc);

alter table public.game_statistics enable row level security;
drop policy if exists game_statistics_read on public.game_statistics;
create policy game_statistics_read on public.game_statistics
  for select to authenticated
  using (true);
-- No client INSERT/UPDATE/DELETE policies: only server match RPCs mutate stats.

-- ---------------------------------------------------------------------
-- 4. Game Achievements Catalog & Unlocks
-- ---------------------------------------------------------------------
create table if not exists public.game_achievements (
  key          text primary key,
  title        text not null,
  description  text not null,
  xp_reward    integer not null default 50 check (xp_reward >= 0),
  icon         text not null default 'trophy',
  sort_order   integer not null default 10
);

create table if not exists public.game_user_achievements (
  user_id          uuid not null references public.profiles(id) on delete cascade,
  achievement_key  text not null references public.game_achievements(key) on delete cascade,
  awarded_at       timestamptz not null default now(),
  primary key (user_id, achievement_key)
);

alter table public.game_achievements enable row level security;
alter table public.game_user_achievements enable row level security;

drop policy if exists game_achievements_read on public.game_achievements;
create policy game_achievements_read on public.game_achievements
  for select using (true);

drop policy if exists game_user_achievements_read on public.game_user_achievements;
create policy game_user_achievements_read on public.game_user_achievements
  for select to authenticated
  using (true);

insert into public.game_achievements (key, title, description, xp_reward, icon, sort_order) values
  ('first_deploy',    'First Drop',        'Complete your first live match in CAMPUS Games.', 50,  'compass',   1),
  ('first_capture',   'Clean Tag',         'Capture a runner inside an active Manhunt match.', 75,  'crosshair', 2),
  ('ghost_survivor',  'Zero Trace',        'Survive an entire Manhunt match as a runner without being captured.', 100, 'shield', 3),
  ('objective_pro',   'Field Operative',   'Complete 5 live map objectives across matches.', 80,  'flag',      4),
  ('campus_veteran',  'Field Veteran',     'Play 10 matches with classmates or friends.', 120, 'trophy',    5),
  ('win_streak_3',    'Lock-In Streak',    'Win 3 CAMPUS Games matches.', 150, 'flame',     6)
on conflict (key) do update set
  title = excluded.title,
  description = excluded.description,
  xp_reward = excluded.xp_reward,
  icon = excluded.icon,
  sort_order = excluded.sort_order;

-- ---------------------------------------------------------------------
-- 5. Connect CAMPUS Leaderboard weights cleanly (balanced non-farmable)
-- ---------------------------------------------------------------------
insert into public.leaderboard_weights (activity_type, label, points, daily_cap) values
  ('game_match_played', 'Complete a CAMPUS Games match', 6, 4),
  ('game_match_won',    'Win a CAMPUS Games match',      8, 4)
on conflict (activity_type) do nothing;

-- ---------------------------------------------------------------------
-- 6. RPCs: Games Home Summary & Scoped Leaderboards
-- ---------------------------------------------------------------------
create or replace function public.games_home_summary()
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_stats jsonb;
  v_catalog jsonb;
  v_arenas jsonb;
  v_achievements jsonb;
  v_friends_count int := 0;
begin
  if v_user is null then
    return jsonb_build_object('error', 'signin');
  end if;

  insert into public.game_statistics (user_id)
  values (v_user)
  on conflict (user_id) do nothing;

  select jsonb_build_object(
    'gamesPlayed', s.games_played,
    'gamesWon', s.games_won,
    'hunterWins', s.hunter_wins,
    'runnerWins', s.runner_wins,
    'totalCaptures', s.total_captures,
    'totalEscapes', s.total_escapes,
    'objectivesCompleted', s.objectives_completed,
    'totalSurvivalSec', s.total_survival_sec,
    'xp', s.xp,
    'level', s.level,
    'seasonXp', s.season_xp
  ) into v_stats
  from public.game_statistics s
  where s.user_id = v_user;

  select coalesce(jsonb_agg(jsonb_build_object(
    'key', g.key,
    'title', g.title,
    'tagline', g.tagline,
    'description', g.description,
    'category', g.category,
    'minPlayers', g.min_players,
    'maxPlayers', g.max_players,
    'supportsGps', g.supports_gps,
    'supports3d', g.supports_3d,
    'status', g.status,
    'config', g.config
  ) order by g.sort_order), '[]'::jsonb)
  into v_catalog
  from public.game_catalog g;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'campusId', a.campus_id,
    'name', a.name,
    'locality', a.locality,
    'city', a.city,
    'centerLat', a.center_lat,
    'centerLng', a.center_lng,
    'defaultRadiusM', a.default_radius_m,
    'safetyNotes', a.safety_notes,
    'isPreset', a.is_preset
  ) order by a.is_preset desc, a.name asc), '[]'::jsonb)
  into v_arenas
  from public.game_arenas a
  where a.status = 'active'
    and (a.is_preset = true or a.created_by = v_user);

  select coalesce(jsonb_agg(jsonb_build_object(
    'key', a.key,
    'title', a.title,
    'description', a.description,
    'xpReward', a.xp_reward,
    'icon', a.icon,
    'earnedAt', ua.awarded_at
  ) order by a.sort_order), '[]'::jsonb)
  into v_achievements
  from public.game_achievements a
  left join public.game_user_achievements ua
    on ua.achievement_key = a.key and ua.user_id = v_user;

  -- Count eligible friends (mutual follows) so lobby invites know real friend count
  select count(*)::int into v_friends_count
  from public.follows f1
  join public.follows f2
    on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
  where f1.follower_id = v_user;

  return jsonb_build_object(
    'stats', v_stats,
    'catalog', v_catalog,
    'arenas', v_arenas,
    'achievements', v_achievements,
    'friendsCount', v_friends_count,
    -- Real arrays populated cleanly as rooms/matches rollout in Phases 2 & 4
    'activeRooms', '[]'::jsonb,
    'friendsPlaying', '[]'::jsonb,
    'recentMatches', '[]'::jsonb
  );
end $$;

create or replace function public.games_leaderboard(
  p_scope text default 'global',
  p_limit integer default 25
)
returns table (
  user_id uuid,
  display_name text,
  username text,
  avatar_url text,
  college_short_name text,
  xp integer,
  season_xp integer,
  level integer,
  games_played integer,
  games_won integer,
  total_captures integer,
  total_escapes integer,
  rank_position bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_scope text := coalesce(nullif(btrim(p_scope), ''), 'global');
  v_limit int := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_my_college uuid;
begin
  if v_me is null then
    raise exception 'Sign in to view CAMPUS Games leaderboards.';
  end if;
  if v_scope not in ('friends', 'campus', 'global', 'seasonal') then
    v_scope := 'global';
  end if;

  if v_scope = 'campus' then
    select p.college_id into v_my_college from public.profiles p where p.id = v_me;
    if v_my_college is null then
      return;
    end if;
  end if;

  return query
  with eligible as (
    select
      s.user_id,
      p.display_name,
      p.username,
      p.avatar_url,
      c.short_name as college_short_name,
      s.xp,
      s.season_xp,
      s.level,
      s.games_played,
      s.games_won,
      s.total_captures,
      s.total_escapes
    from public.game_statistics s
    join public.profiles p on p.id = s.user_id
    left join public.colleges c on c.id = p.college_id
    where s.games_played > 0
      and coalesce(p.account_status, 'active') = 'active'
      and not exists (
        select 1 from public.user_blocks b
         where (b.blocker_id = v_me and b.blocked_id = s.user_id)
            or (b.blocker_id = s.user_id and b.blocked_id = v_me)
      )
      and (
        v_scope in ('global', 'seasonal')
        or (v_scope = 'campus' and p.college_id = v_my_college)
        or (v_scope = 'friends' and (
          s.user_id = v_me
          or exists (
            select 1 from public.follows f1
             where f1.follower_id = v_me and f1.followed_id = s.user_id
          )
        ))
      )
  )
  select
    e.user_id,
    e.display_name,
    e.username,
    e.avatar_url,
    e.college_short_name,
    e.xp,
    e.season_xp,
    e.level,
    e.games_played,
    e.games_won,
    e.total_captures,
    e.total_escapes,
    row_number() over (
      order by
        case when v_scope = 'seasonal' then e.season_xp else e.xp end desc,
        e.games_won desc,
        e.total_captures desc,
        e.user_id asc
    ) as rank_position
  from eligible e
  order by rank_position asc
  limit v_limit;
end $$;

grant execute on function public.games_home_summary() to authenticated;
grant execute on function public.games_leaderboard(text, integer) to authenticated;
