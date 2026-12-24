import test from 'node:test'
import assert from 'node:assert/strict'

import {
  KNOWN_PRODUCTION_REF,
  extractSupabaseRefFromUrl,
  validateStagingTarget,
} from '../../scripts/staging-guard.mjs'

const FAKE_STAGING_REF = 'stgtestproject123456'

test('staging-guard blocks production ref unconditionally even if passed as staging', () => {
  const res = validateStagingTarget({
    targetRef: KNOWN_PRODUCTION_REF,
    linkedRef: KNOWN_PRODUCTION_REF,
    requireConfirmation: true,
    confirmRef: KNOWN_PRODUCTION_REF,
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some(e => e.includes('PRODUCTION')))
})

test('staging-guard blocks silent fallback or missing explicit staging project ref', () => {
  const res = validateStagingTarget({
    targetRef: '',
    linkedRef: KNOWN_PRODUCTION_REF,
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some(e => e.includes('Missing explicit staging project ref')))
})

test('staging-guard blocks when CLI local link points to production or mismatched project', () => {
  const prodLinked = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: KNOWN_PRODUCTION_REF,
  })
  assert.equal(prodLinked.ok, false)
  assert.ok(prodLinked.errors.some(e => e.includes('Local CLI link')))

  const mismatched = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: 'otherproject98765432',
  })
  assert.equal(mismatched.ok, false)
  assert.ok(mismatched.errors.some(e => e.includes('does not match')))
})

test('staging-guard blocks production Supabase URL and live Razorpay keys', () => {
  assert.equal(extractSupabaseRefFromUrl(`https://${KNOWN_PRODUCTION_REF}.supabase.co`), KNOWN_PRODUCTION_REF)

  const badUrl = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: FAKE_STAGING_REF,
    stagingSupabaseUrl: `https://${KNOWN_PRODUCTION_REF}.supabase.co`,
  })
  assert.equal(badUrl.ok, false)

  const liveRazorpay = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: FAKE_STAGING_REF,
    razorpayKeyId: 'rzp_live_1234567890',
  })
  assert.equal(liveRazorpay.ok, false)
  assert.ok(liveRazorpay.errors.some(e => e.includes('rzp_live_*')))
})

test('staging-guard requires exact confirmation ref in confirm mode and passes when clean', () => {
  const unconfirmed = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: FAKE_STAGING_REF,
    requireConfirmation: true,
    confirmRef: 'wrong',
  })
  assert.equal(unconfirmed.ok, false)

  const clean = validateStagingTarget({
    targetRef: FAKE_STAGING_REF,
    linkedRef: FAKE_STAGING_REF,
    stagingSupabaseUrl: `https://${FAKE_STAGING_REF}.supabase.co`,
    razorpayKeyId: 'rzp_test_sandbox123',
    requireConfirmation: true,
    confirmRef: FAKE_STAGING_REF,
  })
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.errors, [])
})
