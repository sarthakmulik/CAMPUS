-- =====================================================================
-- 0106 — Academic & College Immutability + Indian Semester Timetable
-- ---------------------------------------------------------------------
-- 1. Hardens cross-college data isolation: once a student selects their
--    `college_id` (and `campus_id`), it cannot be changed by non-admin
--    users via the app OR direct Supabase API calls.
-- 2. Makes `department` / `course` / `year_of_study` / `semester` a
--    one-time setup: once populated, regular members cannot alter them.
-- 3. Records `academic_declared_at` + anchor year/semester and provides
--    `advance_indian_academic_semesters()` aligned to India's Odd
--    (Jul–Dec) and Even (Jan–Jun) college calendar.
-- =====================================================================

alter table public.profiles
  add column if not exists academic_declared_at timestamptz,
  add column if not exists academic_anchor_year smallint check (academic_anchor_year between 1 and 8),
  add column if not exists academic_anchor_semester smallint check (academic_anchor_semester between 1 and 10);

-- Backfill anchor columns cleanly for existing students who already filled semester
update public.profiles
set
  academic_declared_at = coalesce(academic_declared_at, onboarding_completed_at, college_declared_at, created_at),
  academic_anchor_year = coalesce(academic_anchor_year, year_of_study),
  academic_anchor_semester = coalesce(academic_anchor_semester, semester)
where college_id is not null
  and semester is not null
  and academic_declared_at is null;

-- Returns an integer monotonic term counter in IST (Asia/Kolkata):
--   Jan–Jun (Even semester half) = (year - 2000) * 2
--   Jul–Dec (Odd  semester half) = (year - 2000) * 2 + 1
create or replace function public.indian_academic_term_index(p_ts timestamptz default now())
returns integer
language sql
immutable
as $$
  select
    ((extract(year from (p_ts at time zone 'Asia/Kolkata'))::integer - 2000) * 2)
    + case
        when extract(month from (p_ts at time zone 'Asia/Kolkata'))::integer >= 7 then 1
        else 0
      end;
$$;

create or replace function public.infer_program_total_semesters(
  p_course text,
  p_year smallint,
  p_semester smallint
)
returns integer
language plpgsql
immutable
as $$
declare
  v_norm text := lower(coalesce(p_course, ''));
  v_sem  integer := coalesce(p_semester, 1);
begin
  if p_year = 6 or v_norm ~ '(^|[^a-z])(m\.?\s?(tech|e|ba|ca|sc|com|pharm|arch|des)|master|postgraduate|llm)([^a-z]|$)' then
    return greatest(4, least(6, v_sem));
  end if;
  if v_norm ~ '(^|[^a-z])(b\.?\s?arch|ba\s?llb|bba\s?llb|mbbs|bds|pharm\.?\s?d|5[- ]?year)([^a-z]|$)' or v_sem > 8 then
    return 10;
  end if;
  if v_norm ~ '(^|[^a-z])(diploma|bca|bba|b\.?\s?sc|b\.?\s?com|b\.?\s?a|bms|llb)([^a-z]|$)' and p_year is distinct from 4 and v_sem <= 6 then
    return greatest(6, v_sem);
  end if;
  return 8;
end;
$$;

create or replace function public.enforce_academic_profile_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean := false;
begin
  -- Allow server/pg_cron/SQL editor jobs (auth.uid() is null) or explicit CAMPUS admins
  if auth.uid() is null then
    return new;
  end if;

  begin
    v_is_admin := public.is_admin();
  exception when undefined_function then
    v_is_admin := false;
  end;

  if v_is_admin then
    return new;
  end if;

  -- 1. College isolation lock: once chosen, regular students cannot switch colleges
  if old.college_id is not null and new.college_id is distinct from old.college_id then
    raise exception 'Your college is locked after setup to protect campus data privacy.'
      using errcode = 'P0001';
  end if;

  if old.college_id is not null and old.campus_id is not null and new.campus_id is distinct from old.campus_id then
    raise exception 'Your campus cannot be changed after setup.'
      using errcode = 'P0001';
  end if;

  -- 2. One-time academic fields lock (department, course/program, year, semester)
  if old.college_id is not null then
    if (old.department_id is not null or nullif(trim(coalesce(old.department, '')), '') is not null)
       and (new.department_id is distinct from old.department_id
            or nullif(trim(coalesce(new.department, '')), '') is distinct from nullif(trim(coalesce(old.department, '')), '')) then
      raise exception 'Your department locks after one-time setup.'
        using errcode = 'P0001';
    end if;

    if (old.academic_program_id is not null or nullif(trim(coalesce(old.course, '')), '') is not null)
       and (new.academic_program_id is distinct from old.academic_program_id
            or nullif(trim(coalesce(new.course, '')), '') is distinct from nullif(trim(coalesce(old.course, '')), '')) then
      raise exception 'Your course locks after one-time setup.'
        using errcode = 'P0001';
    end if;

    if old.year_of_study is not null and new.year_of_study is distinct from old.year_of_study then
      raise exception 'Your academic year locks after one-time setup and advances automatically.'
        using errcode = 'P0001';
    end if;

    if old.semester is not null and new.semester is distinct from old.semester then
      raise exception 'Your semester locks after one-time setup and advances automatically with the Indian schedule.'
        using errcode = 'P0001';
    end if;
  end if;

  -- Preserve anchor once recorded; initialize automatically on first semester save
  if old.academic_declared_at is not null then
    new.academic_declared_at := old.academic_declared_at;
    new.academic_anchor_year := old.academic_anchor_year;
    new.academic_anchor_semester := old.academic_anchor_semester;
  elsif new.semester is not null then
    new.academic_declared_at := coalesce(new.academic_declared_at, now());
    new.academic_anchor_year := coalesce(new.academic_anchor_year, new.year_of_study);
    new.academic_anchor_semester := coalesce(new.academic_anchor_semester, new.semester);
  end if;

  return new;
end;
$$;

drop trigger if exists tr_profiles_academic_lock on public.profiles;
create trigger tr_profiles_academic_lock
  before update on public.profiles
  for each row
  execute function public.enforce_academic_profile_lock();

-- Syncs stored year_of_study & semester across all Indian college profiles
-- (safe to schedule via pg_cron every Jan 1 / Jul 1 IST or invoke manually by admin).
create or replace function public.advance_indian_academic_semesters()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cur_term integer := public.indian_academic_term_index(now());
  v_updated integer := 0;
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'Only admins can trigger global semester progression.'
      using errcode = '42501';
  end if;

  with calc as (
    select
      p.id,
      least(
        public.infer_program_total_semesters(p.course, coalesce(p.academic_anchor_year, p.year_of_study), p.academic_anchor_semester),
        p.academic_anchor_semester + greatest(0, v_cur_term - public.indian_academic_term_index(p.academic_declared_at))
      )::smallint as next_sem,
      case
        when coalesce(p.academic_anchor_year, p.year_of_study) = 6 then 6::smallint
        else ceil(
          least(
            public.infer_program_total_semesters(p.course, coalesce(p.academic_anchor_year, p.year_of_study), p.academic_anchor_semester),
            p.academic_anchor_semester + greatest(0, v_cur_term - public.indian_academic_term_index(p.academic_declared_at))
          ) / 2.0
        )::smallint
      end as next_year
    from public.profiles p
    where p.role = 'member'
      and p.college_id is not null
      and p.academic_declared_at is not null
      and p.academic_anchor_semester is not null
  )
  update public.profiles p
  set
    semester = calc.next_sem,
    year_of_study = coalesce(calc.next_year, p.year_of_study)
  from calc
  where p.id = calc.id
    and (p.semester is distinct from calc.next_sem or p.year_of_study is distinct from calc.next_year);

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

revoke all on function public.advance_indian_academic_semesters() from public;
grant execute on function public.advance_indian_academic_semesters() to authenticated;
