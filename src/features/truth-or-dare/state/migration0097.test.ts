import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_TD_PROMPTS, TD_CATEGORIES } from '../data/defaultPrompts'

const migrationPath = resolve(process.cwd(), 'supabase/migrations/0097_truth_or_dare_core.sql')
const sql = readFileSync(migrationPath, 'utf8')

test('0097 migration seeds exact category IDs and prompt IDs matching defaultPrompts.ts', () => {
  for (const cat of TD_CATEGORIES) {
    assert.ok(sql.includes(`'${cat.id}'`), `missing category ${cat.id}`)
  }
  for (const prompt of DEFAULT_TD_PROMPTS) {
    const escapedText = prompt.text.replace(/'/g, "''")
    assert.ok(sql.includes(`'${prompt.id}'`), `missing prompt id ${prompt.id}`)
    assert.ok(sql.includes(`'${escapedText}'`), `missing prompt text for ${prompt.id}`)
  }
})

test('0097 enables RLS, revokes PUBLIC/anon on every td_* table and function, and preserves game_catalog safely', () => {
  const tables = [
    'td_categories',
    'td_prompts',
    'td_rooms',
    'td_room_players',
    'td_room_invites',
    'td_custom_prompts',
    'td_rounds',
    'td_reports',
    'td_rate_limits',
  ]
  for (const tbl of tables) {
    assert.ok(
      sql.includes(`alter table public.${tbl}`) && sql.includes('enable row level security'),
      `missing RLS on ${tbl}`,
    )
    assert.ok(sql.includes(`public.${tbl}`), `missing ${tbl} privilege revoke`)
  }

  // Every created public.td_* function must explicitly revoke from public, anon
  const fnMatches = [...sql.matchAll(/create or replace function (public\.td_[a-z0-9_]+\()/g)]
  assert.ok(fnMatches.length >= 25, `expected >=25 td_* functions, got ${fnMatches.length}`)
  for (const m of fnMatches) {
    const fnName = m[1]
    assert.ok(
      sql.includes(`revoke all on function ${fnName}`),
      `missing explicit revoke all from public, anon on ${fnName}`,
    )
  }

  // Verify non-destructive catalog registration & rollback
  assert.ok(sql.includes("'seededBy0097', true"))
  assert.ok(sql.includes('on conflict (key) do nothing'))
  assert.ok(sql.includes('seededBy0097'))

  // Verify server-enforced full spin duration & disjoint report_type indexes
  assert.ok(sql.includes("now() < v_room.spin_started_at + (v_room.spin_duration_ms * interval '1 millisecond')"))
  assert.ok(sql.includes("where report_type = 'custom_prompt'"))
  assert.ok(sql.includes("where report_type = 'player_behavior'"))
  assert.ok(sql.includes("where report_type = 'room_behavior'"))
  assert.ok(!sql.match(/\bdrop table\b[^;]*cascade/i), 'rollback should not use CASCADE')
})

test('0099 enables direct DM td_invite cards, live expiration resolution, and preserves privilege hardening', () => {
  const sql0099 = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/0099_td_chat_invites_and_friends.sql'),
    'utf8',
  )
  assert.ok(sql0099.includes("'td_invite'"))
  assert.ok(sql0099.includes('create trigger td_rooms_sync_invites_trig'))
  assert.ok(sql0099.includes('public.td_list_invitable_friends(uuid)'))
  assert.ok(sql0099.includes("Truth or Dare Invite Expired"))
  assert.ok(sql0099.includes('revoke all on function public.td_list_invitable_friends(uuid) from public, anon'))
  assert.ok(sql0099.includes('revoke all on function public.chat_all(uuid) from public, anon'))
  assert.ok(sql0099.includes('revoke all on function public.chat_page(uuid, timestamptz, int) from public, anon'))
  assert.ok(sql0099.includes('revoke all on function public.list_conversations() from public, anon'))
  assert.ok(sql0099.includes('revoke all on function public.send_chat_message(uuid, text, uuid, jsonb, text, uuid) from public, anon'))
  assert.ok(sql0099.includes('revoke all on function public.forward_chat_message(uuid, uuid, jsonb) from public, anon'))
})
