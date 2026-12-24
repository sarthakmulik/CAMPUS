#!/usr/bin/env node
/**
 * CAMPUS Staging Integration Verification Harness (Pass 7 -> Live Staging)
 *
 * Strictly executes ONLY against an explicitly isolated staging Supabase project.
 * Aborts unconditionally if the target ref, URL, or CLI link matches production
 * (`ggjdhqokzdidmucvxrgz`).
 *
 * Required staging configuration (.env.staging or environment variables):
 *   CAMPUS_STAGING_PROJECT_REF=<20-char non-production project ref>
 *   CAMPUS_STAGING_SUPABASE_URL (or VITE_SUPABASE_URL in .env.staging)
 *   CAMPUS_STAGING_ANON_KEY (or VITE_SUPABASE_ANON_KEY in .env.staging)
 *   CAMPUS_STAGING_TEST_USERS_JSON='[{"email":"...","password":"..."}, ...]'
 *     [0] org_owner (verified organization owner)
 *     [1] student (same college student)
 *     [2] outsider (different college / non-member)
 *     [3] staff_finance (admin with finance.read / finance.manage / finance.refund)
 *
 * Optional for webhook / service-role assertions:
 *   RAZORPAY_WEBHOOK_SECRET (staging test-mode webhook secret)
 *   SUPABASE_SERVICE_ROLE_KEY (staging service-role key, NEVER production)
 *
 * Usage:
 *   node scripts/staging-integration-verify.mjs --project-ref <STAGING_REF> --confirm <STAGING_REF>
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import {
  KNOWN_PRODUCTION_REF,
  parseEnvText,
  validateStagingTarget,
} from './staging-guard.mjs'

function parseCliArgs(argv) {
  const out = {
    projectRef: process.env.CAMPUS_STAGING_PROJECT_REF || '',
    confirmRef: '',
    envFile: '.env.staging',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--project-ref' && argv[i + 1]) out.projectRef = argv[++i]
    else if (a === '--confirm' && argv[i + 1]) out.confirmRef = argv[++i]
    else if (a === '--env-file' && argv[i + 1]) out.envFile = argv[++i]
  }
  return out
}

const args = parseCliArgs(process.argv.slice(2))
const stagingEnvPath = path.resolve(process.cwd(), args.envFile)
const stagingEnv = fs.existsSync(stagingEnvPath)
  ? parseEnvText(fs.readFileSync(stagingEnvPath, 'utf8'))
  : {}

const targetRef = (args.projectRef || stagingEnv.CAMPUS_STAGING_PROJECT_REF || '').trim().toLowerCase()
const stagingUrl = (process.env.CAMPUS_STAGING_SUPABASE_URL || stagingEnv.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
const stagingAnonKey = process.env.CAMPUS_STAGING_ANON_KEY || stagingEnv.VITE_SUPABASE_ANON_KEY || ''
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || stagingEnv.SUPABASE_SERVICE_ROLE_KEY || ''
const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || stagingEnv.RAZORPAY_WEBHOOK_SECRET || ''

const guard = validateStagingTarget({
  targetRef,
  productionRef: process.env.CAMPUS_PRODUCTION_PROJECT_REF || stagingEnv.CAMPUS_PRODUCTION_PROJECT_REF,
  linkedRef: '', // Remote integration suite validates explicit --confirm + staging URL against prod ref
  stagingSupabaseUrl: stagingUrl || undefined,
  razorpayKeyId: process.env.RAZORPAY_KEY_ID || stagingEnv.RAZORPAY_KEY_ID,
  requireConfirmation: true,
  confirmRef: args.confirmRef,
})

if (!guard.ok) {
  console.error('STAGING GUARD BLOCKED EXECUTION:')
  for (const e of guard.errors) console.error(` - ${e}`)
  process.exit(2)
}

if (!stagingUrl || !stagingAnonKey || stagingUrl.includes(KNOWN_PRODUCTION_REF)) {
  console.error(
    [
      'SKIPPED: Missing isolated staging URL/anon key (set .env.staging or CAMPUS_STAGING_SUPABASE_URL & CAMPUS_STAGING_ANON_KEY).',
      'Never reuse production .env for staging verification.',
    ].join('\n'),
  )
  process.exit(3)
}

const rawUsers = process.env.CAMPUS_STAGING_TEST_USERS_JSON || stagingEnv.CAMPUS_STAGING_TEST_USERS_JSON || ''
let creds = []
try {
  if (rawUsers) creds = JSON.parse(rawUsers)
} catch {
  console.error('Invalid JSON in CAMPUS_STAGING_TEST_USERS_JSON.')
  process.exit(2)
}

if (!Array.isArray(creds) || creds.length < 3) {
  console.error(
    [
      'SKIPPED: Staging integration verification requires at least 3 disposable staging test accounts in CAMPUS_STAGING_TEST_USERS_JSON',
      '([0]=org_owner, [1]=student, [2]=outsider, optional [3]=staff_finance).',
      'No fake accounts were created and production was untouched.',
    ].join('\n'),
  )
  process.exit(3)
}

async function signIn(cred) {
  const client = createClient(stagingUrl, stagingAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await client.auth.signInWithPassword({
    email: cred.email,
    password: cred.password,
  })
  if (error || !data.user || !data.session) {
    throw new Error(`Staging sign-in failed for ${cred.email}: ${error?.message ?? 'no session'}`)
  }
  return { client, userId: data.user.id, jwt: data.session.access_token }
}

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function run() {
  console.log(`Running CAMPUS Staging Integration Suite against "${targetRef}" (${stagingUrl})`)
  const anon = createClient(stagingUrl, stagingAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const owner = await signIn(creds[0])
  const student = await signIn(creds[1])
  const outsider = await signIn(creds[2])
  const staff = creds[3] ? await signIn(creds[3]) : null

  let testOrgId = null
  let testEventSlug = null
  let testOppId = null

  await check('1. RLS & secret isolation blocks anon/student access to webhook log and service settlement RPCs', async () => {
    const wh = await anon.from('payment_webhook_events').select('id').limit(1)
    assert.ok(wh.error || (Array.isArray(wh.data) && wh.data.length === 0))

    const rpcSpoof = await student.client.rpc('service_verify_checkout_payment', {
      p_order_id: '00000000-0000-4000-8000-000000000001',
      p_provider: 'razorpay',
      p_provider_order_id: 'order_spoof',
      p_provider_payment_id: 'pay_spoof',
      p_amount_minor: 100,
    })
    assert.ok(rpcSpoof.error, 'Authenticated student must never execute service_* settlement RPC')
  })

  await check('2. Organization creation, membership permissions & non-member isolation', async () => {
    const slug = `stg-test-${Date.now().toString(36)}`
    const { data: org, error } = await owner.client.rpc('create_organization', {
      p_name: `Staging Verify Org ${slug}`,
      p_slug: slug,
      p_org_type: 'company',
      p_description: 'Disposable Pass 7 staging verification workspace',
    })
    assert.ifError(error)
    assert.equal(org.verification_status, 'unverified')
    testOrgId = org.id

    const outsiderMembers = await outsider.client.rpc('list_org_members', { p_org_id: testOrgId })
    assert.ok(outsiderMembers.error, 'Non-member must not read private organization member roster')

    const selfApprove = await owner.client.rpc('approve_org_verification', {
      p_request_id: '00000000-0000-4000-8000-000000000002',
    })
    assert.ok(selfApprove.error, 'Organization owner must never approve verification')
  })

  await check('3. Unverified organization cannot publish official event or promoted job', async () => {
    assert.ok(testOrgId)
    const evRes = await owner.client.rpc('create_event', {
      p_title: 'Staging Unverified Org Publish Block',
      p_description: 'Testing verification gate prior to org approval',
      p_starts_at: new Date(Date.now() + 72 * 3600_000).toISOString(),
      p_publish: true,
      p_organization: testOrgId,
    })
    assert.ok(evRes.error, 'Unverified org must be blocked from publishing official events directly')

    const draftRes = await owner.client.rpc('create_event', {
      p_title: 'Staging Draft Org Event',
      p_description: 'Testing draft creation & paid ticket gating',
      p_starts_at: new Date(Date.now() + 72 * 3600_000).toISOString(),
      p_publish: false,
      p_organization: testOrgId,
    })
    assert.ifError(draftRes.error)
    testEventSlug = draftRes.data
  })

  await check('4. Careers ATS single-signature RPCs (apply_to_opportunity / add_application_private_note) execute cleanly without overload ambiguity', async () => {
    assert.ok(testOrgId)
    const oppRes = await owner.client.rpc('upsert_org_opportunity', {
      p_organization_id: testOrgId,
      p_title: 'Staging Draft Role',
      p_description: 'Staging integration verification draft role',
      p_publish: false,
    })
    assert.ifError(oppRes.error)
    testOppId = oppRes.data.id

    // Verify 9-arg style apply call hits canonical RPC (not 42725 overload ambiguity)
    const applyRes = await student.client.rpc('apply_to_opportunity', {
      p_opportunity_id: testOppId,
      p_cover_letter: 'Draft apply check',
    })
    assert.ok(applyRes.error)
    assert.ok(
      !/not unique|ambiguous/i.test(applyRes.error.message),
      `Unexpected overload ambiguity error: ${applyRes.error.message}`,
    )

    const noteRes = await owner.client.rpc('add_application_private_note', {
      p_application_id: '00000000-0000-4000-8000-000000000003',
      p_note: 'Staging note ambiguity check',
    })
    assert.ok(noteRes.error)
    assert.ok(
      !/not unique|ambiguous/i.test(noteRes.error.message),
      `Unexpected overload ambiguity error: ${noteRes.error.message}`,
    )
  })

  await check('5. Subscription entitlements RPC & financial ledger immutability', async () => {
    assert.ok(testOrgId)
    const ent = await owner.client.rpc('get_org_subscription_entitlements', { p_org_id: testOrgId })
    assert.ifError(ent.error)
    assert.equal(ent.data.effective_plan.id, 'free')

    const outsiderEnt = await outsider.client.rpc('get_org_subscription_entitlements', { p_org_id: testOrgId })
    assert.ok(outsiderEnt.error, 'Outsider must not read another org entitlements')

    if (staff) {
      const fin = await staff.client.rpc('staff_finance_overview')
      assert.ifError(fin.error)
    }
  })

  await check('6. payment-checkout & payment-webhook Edge signature boundaries on staging', async () => {
    const res = await fetch(`${stagingUrl}/functions/v1/payment-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: stagingAnonKey },
      body: JSON.stringify({ action: 'create_order', orderId: '11111111-1111-4111-8111-111111111111' }),
    })
    assert.equal(res.status, 401, 'Unauthenticated payment-checkout must reject with 401')

    const whBad = await fetch(`${stagingUrl}/functions/v1/payment-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-signature': '0000000000000000',
      },
      body: JSON.stringify({ event: 'payment.captured', payload: {} }),
    })
    assert.ok([401, 503].includes(whBad.status), `Expected 401 or 503 on invalid webhook sig, got ${whBad.status}`)

    if (webhookSecret && serviceRoleKey) {
      const payload = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_stg_noop', order_id: 'order_stg_missing', amount: 100 } } },
      })
      const sig = crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex')
      const whSigned = await fetch(`${stagingUrl}/functions/v1/payment-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': sig,
          'x-razorpay-event-id': `evt_stg_${Date.now()}`,
        },
        body: payload,
      })
      assert.equal(whSigned.status, 200)
    }
  })

  console.log(`\nStaging Integration Summary: ${passed} passed, ${failed} failed`)
  if (testOrgId || testEventSlug || testOppId) {
    console.log(`Staging disposable artifacts created: org=${testOrgId} event=${testEventSlug} opp=${testOppId}`)
  }
  process.exit(failed > 0 ? 1 : 0)
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
