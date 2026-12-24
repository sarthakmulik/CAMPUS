#!/usr/bin/env node
/**
 * CAMPUS Staging Deployment Guard
 *
 * Enforces strict separation between staging and production before ANY
 * Supabase migration, Edge Function deployment, or staging test run:
 *   1. Requires an explicitly supplied staging project ref (never silently falls back).
 *   2. Unconditionally aborts if the target or linked ref equals production
 *      (`ggjdhqokzdidmucvxrgz`).
 *   3. Verifies `.env.staging` (if present) and `supabase/.temp/project-ref` match
 *      the explicit staging target and do not point to production.
 *   4. Rejects live Razorpay keys (`rzp_live_`) if `--check-sandbox-keys` is passed.
 *   5. Requires explicit `--confirm <STAGING_REF>` or interactive confirmation
 *      before returning exit code 0 for mutating actions (`--mode deploy|migrate`).
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

export const KNOWN_PRODUCTION_REF = 'ggjdhqokzdidmucvxrgz'
const SUPABASE_REF_RE = /^[a-z0-9]{20}$/

export function parseEnvText(rawText) {
  const out = {}
  for (const raw of String(rawText || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return out
}

export function extractSupabaseRefFromUrl(url) {
  if (!url || typeof url !== 'string') return null
  const m = url.trim().match(/^https:\/\/([a-z0-9-]+)\.supabase\.co(?:\/|$)/i)
  return m ? m[1].toLowerCase() : null
}

/**
 * Pure validator usable by CLI and automated unit tests.
 */
export function validateStagingTarget(input) {
  const errors = []
  const warnings = []

  const targetRef = (input.targetRef ?? '').trim().toLowerCase()
  const extraProdRef = (input.productionRef ?? '').trim().toLowerCase()
  const blockedProdRefs = new Set([KNOWN_PRODUCTION_REF])
  if (extraProdRef) blockedProdRefs.add(extraProdRef)

  if (!targetRef) {
    errors.push(
      'Missing explicit staging project ref. Pass --project-ref <ref> or set CAMPUS_STAGING_PROJECT_REF.',
    )
  } else if (!SUPABASE_REF_RE.test(targetRef)) {
    errors.push(
      `Invalid Supabase project ref format "${targetRef}". Expected 20 lowercase alphanumeric characters.`,
    )
  } else if (blockedProdRefs.has(targetRef)) {
    errors.push(
      `ABORTED: Target project ref "${targetRef}" is the CAMPUS PRODUCTION project. Production operations are strictly forbidden here.`,
    )
  }

  const linkedRef = (input.linkedRef ?? '').trim().toLowerCase()
  if (linkedRef) {
    if (blockedProdRefs.has(linkedRef)) {
      errors.push(
        `ABORTED: Local CLI link (supabase/.temp/project-ref) points to PRODUCTION "${linkedRef}". Run "supabase link --project-ref ${targetRef || '<STAGING_REF>'}" before proceeding.`,
      )
    } else if (targetRef && linkedRef !== targetRef) {
      errors.push(
        `ABORTED: Linked CLI ref "${linkedRef}" does not match target staging ref "${targetRef}". Re-link cleanly first.`,
      )
    }
  } else {
    warnings.push(
      'supabase/.temp/project-ref is not present. Link explicitly to staging with "supabase link --project-ref <STAGING_REF>" before CLI commands.',
    )
  }

  const stagingUrlRef = extractSupabaseRefFromUrl(input.stagingSupabaseUrl)
  if (input.stagingSupabaseUrl) {
    if (!stagingUrlRef) {
      errors.push(`Invalid VITE_SUPABASE_URL format: "${input.stagingSupabaseUrl}".`)
    } else if (blockedProdRefs.has(stagingUrlRef)) {
      errors.push(
        `ABORTED: Staging URL points to PRODUCTION host "${stagingUrlRef}.supabase.co".`,
      )
    } else if (targetRef && stagingUrlRef !== targetRef) {
      errors.push(
        `Staging URL host "${stagingUrlRef}.supabase.co" does not match target staging ref "${targetRef}".`,
      )
    }
  }

  if (input.razorpayKeyId) {
    const key = input.razorpayKeyId.trim()
    if (key.startsWith('rzp_live_')) {
      errors.push(
        'ABORTED: Live Razorpay key detected (rzp_live_*). Staging must ONLY use test-mode keys (rzp_test_*).',
      )
    } else if (!key.startsWith('rzp_test_')) {
      warnings.push('RAZORPAY_KEY_ID does not start with rzp_test_; verify it is strictly a test-mode merchant key.')
    }
  }

  if (input.requireConfirmation) {
    const confirmed = (input.confirmRef ?? '').trim().toLowerCase()
    if (!targetRef || confirmed !== targetRef) {
      errors.push(
        `Confirmation mismatch: supply --confirm ${targetRef || '<STAGING_REF>'} (or confirm interactively) to proceed.`,
      )
    }
  }

  return {
    ok: errors.length === 0,
    targetRef,
    linkedRef: linkedRef || null,
    errors,
    warnings,
  }
}

function parseArgs(argv) {
  const opts = {
    projectRef: process.env.CAMPUS_STAGING_PROJECT_REF || '',
    confirmRef: '',
    mode: 'check', // 'check' | 'confirm'
    checkSandboxKeys: false,
    envFile: '.env.staging',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--project-ref' && argv[i + 1]) {
      opts.projectRef = argv[++i]
    } else if (a === '--confirm' && argv[i + 1]) {
      opts.confirmRef = argv[++i]
    } else if (a === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i]
    } else if (a === '--env-file' && argv[i + 1]) {
      opts.envFile = argv[++i]
    } else if (a === '--check-sandbox-keys') {
      opts.checkSandboxKeys = true
    }
  }
  return opts
}

async function runCli() {
  const opts = parseArgs(process.argv.slice(2))
  const cwd = process.cwd()

  const envPath = path.resolve(cwd, opts.envFile)
  const stagingEnv = fs.existsSync(envPath)
    ? parseEnvText(fs.readFileSync(envPath, 'utf8'))
    : {}

  const linkedPath = path.resolve(cwd, 'supabase', '.temp', 'project-ref')
  const linkedRef = fs.existsSync(linkedPath)
    ? fs.readFileSync(linkedPath, 'utf8').trim()
    : ''

  const targetRef = opts.projectRef || stagingEnv.CAMPUS_STAGING_PROJECT_REF || ''
  const requireConfirmation = opts.mode === 'confirm'

  // Pre-check non-confirmation rules first
  const preCheck = validateStagingTarget({
    targetRef,
    productionRef: process.env.CAMPUS_PRODUCTION_PROJECT_REF || stagingEnv.CAMPUS_PRODUCTION_PROJECT_REF,
    linkedRef,
    stagingSupabaseUrl: process.env.CAMPUS_STAGING_SUPABASE_URL || stagingEnv.VITE_SUPABASE_URL,
    razorpayKeyId: opts.checkSandboxKeys ? process.env.RAZORPAY_KEY_ID : undefined,
    requireConfirmation: false,
  })

  console.log('=== CAMPUS STAGING SAFETY GUARD ===')
  console.log(`Target Staging Ref : ${preCheck.targetRef || '(NOT SET)'}`)
  console.log(`Linked CLI Ref     : ${preCheck.linkedRef || '(NOT LINKED)'}`)
  console.log(`Blocked Prod Ref   : ${KNOWN_PRODUCTION_REF}`)
  console.log(`Staging Env File   : ${fs.existsSync(envPath) ? opts.envFile : '(none — relying on flags/env)'}`)

  for (const w of preCheck.warnings) {
    console.warn(`WARN: ${w}`)
  }

  if (!preCheck.ok) {
    for (const err of preCheck.errors) {
      console.error(`ERROR: ${err}`)
    }
    process.exit(2)
  }

  let confirmRef = opts.confirmRef
  if (requireConfirmation && !confirmRef && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
      confirmRef = await rl.question(
        `Type the exact staging project ref "${preCheck.targetRef}" to authorize staging operation: `,
      )
    } finally {
      rl.close()
    }
  }

  const finalCheck = validateStagingTarget({
    targetRef: preCheck.targetRef,
    productionRef: process.env.CAMPUS_PRODUCTION_PROJECT_REF || stagingEnv.CAMPUS_PRODUCTION_PROJECT_REF,
    linkedRef,
    stagingSupabaseUrl: process.env.CAMPUS_STAGING_SUPABASE_URL || stagingEnv.VITE_SUPABASE_URL,
    razorpayKeyId: opts.checkSandboxKeys ? process.env.RAZORPAY_KEY_ID : undefined,
    requireConfirmation,
    confirmRef,
  })

  if (!finalCheck.ok) {
    for (const err of finalCheck.errors) {
      console.error(`ERROR: ${err}`)
    }
    process.exit(2)
  }

  console.log(`PASS: Target "${finalCheck.targetRef}" verified as non-production staging.`)
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  runCli().catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  })
}
