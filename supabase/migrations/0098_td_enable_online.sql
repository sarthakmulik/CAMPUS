/* =====================================================================
   CAMPUS Truth or Dare — Phase 3D Online Rollout Enablement
   Migration 0098_td_enable_online.sql
   ---------------------------------------------------------------------
   Enables online multiplayer (`config.onlineEnabled = true`) on the
   existing `truth_or_dare` entry in `public.game_catalog`, keeping
   all Pass & Play functionality and `mode` intact.

   Idempotent & Non-destructive Rollback:
     update public.game_catalog
        set config = coalesce(config, '{}'::jsonb) || '{"onlineEnabled": false}'::jsonb
      where key = 'truth_or_dare';
   ===================================================================== */

update public.game_catalog
   set config = coalesce(config, '{}'::jsonb) || jsonb_build_object(
     'mode', coalesce(config ->> 'mode', 'pass_play'),
     'onlineEnabled', true
   )
 where key = 'truth_or_dare';
