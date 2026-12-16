-- 0112: Enforce concurrency-safe uniqueness for active community names.
-- Precondition: The duplicate-name audit returned zero rows.

create unique index if not exists clubs_active_name_scope_uniq
  on public.clubs (
    lower(btrim(name)),
    scope,
    coalesce(college_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(department_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  where archived_at is null;
