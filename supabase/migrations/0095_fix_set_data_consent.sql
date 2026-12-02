-- Fix PostgreSQL 42804 ("column revoked_at is of type timestamp with time zone but expression is of type text")
-- caused by untyped `case when ... then null else null end` in initial insert of public.set_data_consent.

create or replace function public.set_data_consent(
  p_personalization boolean,
  p_training boolean,
  p_version text default 'v1'
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_version text := coalesce(nullif(left(trim(p_version), 24), ''), 'v1');
  v_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  insert into public.user_data_consents (
    user_id,
    personalization_enabled,
    training_consent,
    consent_version,
    prompted_at,
    consented_at,
    revoked_at,
    updated_at
  ) values (
    v_uid,
    coalesce(p_personalization, true),
    coalesce(p_training, false),
    v_version,
    v_now,
    case when coalesce(p_training, false) then v_now else null::timestamptz end,
    null::timestamptz,
    v_now
  )
  on conflict (user_id) do update set
    personalization_enabled = excluded.personalization_enabled,
    training_consent = excluded.training_consent,
    consent_version = excluded.consent_version,
    prompted_at = coalesce(public.user_data_consents.prompted_at, v_now),
    consented_at = case
      when excluded.training_consent and not public.user_data_consents.training_consent then v_now
      when excluded.training_consent then coalesce(public.user_data_consents.consented_at, v_now)
      else public.user_data_consents.consented_at
    end,
    revoked_at = case
      when not excluded.training_consent and public.user_data_consents.training_consent then v_now
      when excluded.training_consent then null::timestamptz
      else public.user_data_consents.revoked_at
    end,
    updated_at = v_now;

  select count(*)::integer into v_count
  from public.model_training_signals
  where user_id = v_uid;

  return (
    select jsonb_build_object(
      'personalization_enabled', personalization_enabled,
      'training_consent', training_consent,
      'consent_version', consent_version,
      'prompted_at', prompted_at,
      'consented_at', consented_at,
      'revoked_at', revoked_at,
      'updated_at', updated_at,
      'collected_signal_count', v_count
    )
    from public.user_data_consents
    where user_id = v_uid
  );
end;
$$;
