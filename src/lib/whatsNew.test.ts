import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as { React?: unknown }).React = React
import {
  buildTourEligibilityContext,
  evaluateWhatsNewAutoTrigger,
  markReleaseCompleted,
  markReleaseInProgress,
  markReleasePostponed,
  markReleaseSkipped,
  MAX_POSTPONES,
  POSTPONE_COOLDOWN_MS,
  readWhatsNewState,
  resolveActiveRuntimeIdentity,
  type ActiveRuntimeIdentity,
} from './whatsNew'
import {
  getEligibleHighlights,
  getEligibleTourSteps,
  getLatestWhatsNewRelease,
  WHATS_NEW_RELEASES,
  type WhatsNewRelease,
} from './whatsNewReleases'
import { WhatsNewWelcome } from '../components/whatsNew/WhatsNewWelcome'
import { FeatureTooltip, computeTooltipPlacement } from '../components/whatsNew/FeatureTooltip'
import { TourProgress } from '../components/whatsNew/TourProgress'
import { SpotlightOverlay } from '../components/whatsNew/SpotlightOverlay'
import { WhatsNewHistory } from '../components/whatsNew/WhatsNewHistory'
import type { InstalledAndroidVersion } from '../platform/appUpdater'

class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length() {
    return this.map.size
  }
  clear(): void {
    this.map.clear()
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
}

const APK_49: InstalledAndroidVersion = {
  versionCode: 49,
  versionName: '1.0.48',
  packageName: 'com.campus.app',
  canRequestPackageInstalls: true,
  sdkInt: 34,
  runningOtaBundleCode: 0,
  runningOtaBundleVersion: '',
  stagedOtaBundleCode: 0,
  stagedOtaBundleVersion: '',
  hasNativeInstaller: true,
}

test('1 & 2. Fresh installation seeds quiet baseline whereas existing user receives What’s New once', () => {
  const freshStorage = new MemoryStorage()
  const runtime = resolveActiveRuntimeIdentity({ androidVersion: APK_49, releaseId: '2026.12-pilot' })
  const now = 1_766_600_000_000

  // Truly fresh install (brand new account created just now, no legacy storage keys)
  const freshDecision = evaluateWhatsNewAutoTrigger({
    runtime,
    userId: 'user-fresh',
    userCreatedAt: new Date(now - 30_000).toISOString(),
    storage: freshStorage,
    now,
  })
  assert.equal(freshDecision.kind, 'none')
  assert.equal(freshDecision.reason, 'fresh_install_baseline')
  assert.equal(readWhatsNewState('user-fresh', freshStorage).releases['2026.12-pilot']?.status, 'completed')

  // Existing user with legacy CAMPUS storage footprint upgrades to this release
  const existingStorage = new MemoryStorage()
  existingStorage.setItem('campus-seen-welcome', '1')
  const existingDecision = evaluateWhatsNewAutoTrigger({
    runtime,
    userId: 'user-existing',
    userCreatedAt: new Date(now - 10_000).toISOString(),
    storage: existingStorage,
    now,
  })
  assert.equal(existingDecision.kind, 'welcome')
  assert.equal(existingDecision.reason, 'existing_user_major_upgrade')

  // Existing account created earlier on a fresh device/browser profile
  const agedStorage = new MemoryStorage()
  const agedDecision = evaluateWhatsNewAutoTrigger({
    runtime,
    userId: 'user-old-acct',
    userCreatedAt: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
    storage: agedStorage,
    now,
  })
  assert.equal(agedDecision.kind, 'welcome')
  assert.equal(agedDecision.reason, 'existing_user_major_upgrade')
})

test('3, 4, 5 & 6. Postpone ("Maybe Later"), Skip, Complete, and Reopen persistence rules', () => {
  const storage = new MemoryStorage()
  storage.setItem('campus-seen-welcome', '1')
  const runtime = resolveActiveRuntimeIdentity({ webBuildVersion: '1.0.48', releaseId: '2026.12-pilot' })
  const t0 = 1_766_600_000_000

  // Postpone once ("Maybe Later")
  markReleasePostponed({ releaseId: '2026.12-pilot', runtime, userId: 'u1', storage, now: t0 })

  // Same session never re-opens
  assert.deepEqual(
    evaluateWhatsNewAutoTrigger({ runtime, userId: 'u1', storage, sessionDismissed: true, now: t0 + 1000 }),
    { kind: 'none', reason: 'session_postponed' },
  )

  // Reopen inside cooldown window stays quiet
  assert.deepEqual(
    evaluateWhatsNewAutoTrigger({ runtime, userId: 'u1', storage, now: t0 + POSTPONE_COOLDOWN_MS - 60_000 }),
    { kind: 'none', reason: 'postpone_cooldown' },
  )

  // After cooldown window elapses, prompt reappears
  const afterCooldown = evaluateWhatsNewAutoTrigger({
    runtime,
    userId: 'u1',
    storage,
    now: t0 + POSTPONE_COOLDOWN_MS + 1000,
  })
  assert.equal(afterCooldown.kind, 'welcome')
  assert.equal(afterCooldown.reason, 'postpone_cooldown_elapsed')

  // Hitting MAX_POSTPONES retires nagging automatically
  markReleasePostponed({ releaseId: '2026.12-pilot', runtime, userId: 'u1', storage, now: t0 + 2 * POSTPONE_COOLDOWN_MS })
  markReleasePostponed({ releaseId: '2026.12-pilot', runtime, userId: 'u1', storage, now: t0 + 4 * POSTPONE_COOLDOWN_MS })
  assert.equal(MAX_POSTPONES, 3)
  assert.equal(readWhatsNewState('u1', storage).releases['2026.12-pilot']?.status, 'skipped')
  assert.deepEqual(
    evaluateWhatsNewAutoTrigger({ runtime, userId: 'u1', storage, now: t0 + 10 * POSTPONE_COOLDOWN_MS }),
    { kind: 'none', reason: 'already_resolved' },
  )

  // Separate account: Skip Tour suppresses permanently across relaunches
  storage.setItem('campus-seen-welcome', '1')
  markReleaseSkipped({ releaseId: '2026.12-pilot', runtime, userId: 'u2', storage, now: t0 })
  assert.equal(
    evaluateWhatsNewAutoTrigger({ runtime, userId: 'u2', storage, now: t0 + 99 * POSTPONE_COOLDOWN_MS }).kind,
    'none',
  )

  // Separate account: Complete Tour suppresses permanently across relaunches
  markReleaseCompleted({ releaseId: '2026.12-pilot', runtime, userId: 'u3', storage, now: t0 })
  assert.equal(
    evaluateWhatsNewAutoTrigger({ runtime, userId: 'u3', storage, now: t0 + 99 * POSTPONE_COOLDOWN_MS }).kind,
    'none',
  )
})

test('8, 9 & 10. Logged-out vs Logged-in filtering & disabled/unavailable feature honesty', () => {
  const release = getLatestWhatsNewRelease()

  const loggedOutCtx = buildTourEligibilityContext({ isAuthenticated: false, configured: true })
  assert.equal(loggedOutCtx.paymentsEnabled, false)
  assert.equal(loggedOutCtx.marketplaceMediaEnabled, false)
  assert.equal(loggedOutCtx.careerResumeDownloadsReady, false)

  const guestSteps = getEligibleTourSteps(release, loggedOutCtx)
  assert.equal(guestSteps.some(s => s.navTarget === 'Org Studio'), false)
  assert.equal(guestSteps.some(s => s.navTarget === 'Notifications'), false)
  assert.deepEqual(
    guestSteps.map(s => s.navTarget),
    ['Marketplace', 'Events', 'Opportunities', 'Communities'],
  )

  const loggedInCtx = buildTourEligibilityContext({ isAuthenticated: true, configured: true })
  const memberSteps = getEligibleTourSteps(release, loggedInCtx)
  assert.equal(memberSteps.length, 6)
  assert.deepEqual(
    memberSteps.map(s => s.navTarget),
    ['Marketplace', 'Org Studio', 'Events', 'Opportunities', 'Notifications', 'Communities'],
  )

  // When backend is unconfigured, Marketplace step is omitted
  const unconfiguredCtx = buildTourEligibilityContext({ isAuthenticated: false, configured: false })
  const offlineSteps = getEligibleTourSteps(release, unconfiguredCtx)
  assert.equal(offlineSteps.some(s => s.navTarget === 'Marketplace'), false)

  // Never advertise disabled payment flows or Marketplace photo uploads
  const combinedCopy = [
    release.headline,
    release.subtitle,
    ...release.highlights.flatMap(h => [h.title, h.summary, h.badge ?? '']),
    ...release.tourSteps.flatMap(s => [s.title, s.description, s.honestNote ?? '']),
  ].join(' ').toLowerCase()
  for (const forbidden of ['razorpay', 'online checkout', 'paid ticket', 'settlement', 'commission', 'upload photo', 'upload images']) {
    assert.equal(combinedCopy.includes(forbidden), false, `Must not advertise disabled flow "${forbidden}"`)
  }
  assert.match(combinedCopy, /does not collect or process payments/)
  assert.match(combinedCopy, /private resume file downloads are currently paused/)
})

test('14 & 15. Mid-tour app restart resumes cleanly & OTA bundle activation triggers only after boot activation', () => {
  const storage = new MemoryStorage()
  const now = 1_766_600_000_000

  // Staged OTA does NOT change active runtime identity before restart
  const stagedOnlyRuntime = resolveActiveRuntimeIdentity({
    androidVersion: {
      ...APK_49,
      runningOtaBundleCode: 0,
      stagedOtaBundleCode: 50,
      stagedOtaBundleVersion: '1.0.49',
    },
    releaseId: '2026.12-pilot',
  })
  assert.equal(stagedOnlyRuntime.runtimeBundleKey, 'android:apk:49:1.0.48')
  assert.equal(stagedOnlyRuntime.effectiveBuildCode, 49)

  // User starts tour & restarts app while on step 3 ("step-careers")
  markReleaseInProgress({
    releaseId: '2026.12-pilot',
    runtime: stagedOnlyRuntime,
    stepId: 'step-careers',
    stepIndex: 3,
    userId: 'u-resume',
    storage,
    now,
  })
  const resumeDecision = evaluateWhatsNewAutoTrigger({
    runtime: stagedOnlyRuntime,
    userId: 'u-resume',
    storage,
    now: now + 5000,
  })
  assert.deepEqual(resumeDecision, {
    kind: 'resume_tour',
    reason: 'interrupted_walkthrough',
    release: getLatestWhatsNewRelease(),
    stepId: 'step-careers',
    stepIndex: 3,
  })

  // Complete 2026.12-pilot on APK 49
  markReleaseCompleted({
    releaseId: '2026.12-pilot',
    runtime: stagedOnlyRuntime,
    userId: 'u-ota',
    storage,
    now,
  })

  // Silent hotfix OTA without a new release announcement stays quiet
  const activatedHotfixOta = resolveActiveRuntimeIdentity({
    androidVersion: {
      ...APK_49,
      runningOtaBundleCode: 50,
      runningOtaBundleVersion: '1.0.48.1',
    },
    releaseId: '2026.12-pilot',
  })
  assert.equal(activatedHotfixOta.runtimeBundleKey, 'android:ota:50:1.0.48.1')
  assert.equal(
    evaluateWhatsNewAutoTrigger({ runtime: activatedHotfixOta, userId: 'u-ota', storage, now: now + 10_000 }).kind,
    'none',
  )

  // Feature OTA bundle with a new release entry triggers automatically once active
  const nextRelease: WhatsNewRelease = {
    ...WHATS_NEW_RELEASES[0],
    releaseId: '2027.01-ota-wave',
    versionLabel: '1.0.49',
  }
  const activatedFeatureOta: ActiveRuntimeIdentity = resolveActiveRuntimeIdentity({
    androidVersion: {
      ...APK_49,
      runningOtaBundleCode: 51,
      runningOtaBundleVersion: '1.0.49',
    },
    releaseId: nextRelease.releaseId,
  })
  const otaDecision = evaluateWhatsNewAutoTrigger({
    runtime: activatedFeatureOta,
    release: nextRelease,
    userId: 'u-ota',
    storage,
    now: now + 20_000,
  })
  assert.equal(otaDecision.kind, 'welcome')
  assert.equal(otaDecision.reason, 'upgraded_runtime')
})

test('12 & 13. Small-screen Android, Tablet, and Landscape tooltip placement never clips off-screen', () => {
  // Portrait small Android phone (360x640), target near bottom triggers flip above
  const nearBottom = computeTooltipPlacement({
    targetRect: { top: 460, left: 16, width: 328, height: 60 },
    viewportWidth: 360,
    viewportHeight: 640,
  })
  assert.equal(nearBottom.mode, 'anchored')
  assert.equal(nearBottom.arrowSide, 'bottom')
  assert.ok(nearBottom.left >= 12 && nearBottom.left + nearBottom.width <= 348)

  // Portrait small phone (390x844), target header near top places below
  const nearTop = computeTooltipPlacement({
    targetRect: { top: 72, left: 14, width: 362, height: 68 },
    viewportWidth: 390,
    viewportHeight: 844,
  })
  assert.equal(nearTop.mode, 'anchored')
  assert.equal(nearTop.arrowSide, 'top')
  assert.ok((nearTop.top ?? 0) >= 150)

  // Landscape phone (844x390) gracefully centers card without squishing
  const landscape = computeTooltipPlacement({
    targetRect: { top: 64, left: 40, width: 500, height: 70 },
    viewportWidth: 844,
    viewportHeight: 390,
  })
  assert.equal(landscape.mode, 'centered')
  assert.equal(landscape.arrowSide, 'none')
  assert.ok(landscape.left >= 16)

  // Tablet (768x1024)
  const tablet = computeTooltipPlacement({
    targetRect: { top: 80, left: 120, width: 520, height: 90 },
    viewportWidth: 768,
    viewportHeight: 1024,
  })
  assert.equal(tablet.mode, 'anchored')
  assert.ok(tablet.width <= 390)
})

test('7 & 11. All UI components render cleanly under SSR & real data-tour / Back guard contracts exist', () => {
  const release = getLatestWhatsNewRelease()
  const ctx = buildTourEligibilityContext({ isAuthenticated: true, configured: true })
  const highlights = getEligibleHighlights(release, ctx)
  const steps = getEligibleTourSteps(release, ctx)

  const welcomeHtml = renderToStaticMarkup(
    React.createElement(WhatsNewWelcome, {
      release,
      highlights,
      versionBadge: 'v1.0.48',
      hasTourSteps: true,
      onExplore: () => {},
      onMaybeLater: () => {},
    }),
  )
  assert.match(welcomeHtml, /CAMPUS JUST GOT A MAJOR UPGRADE/)
  assert.match(welcomeHtml, /Explore What&#x27;s New/)
  assert.match(welcomeHtml, /Maybe Later/)

  const tooltipHtml = renderToStaticMarkup(
    React.createElement(FeatureTooltip, {
      step: steps[0],
      currentIndex: 0,
      totalSteps: steps.length,
      targetRect: { top: 80, left: 16, width: 340, height: 70 },
      onBack: () => {},
      onNext: () => {},
      onSkip: () => {},
    }),
  )
  assert.match(tooltipHtml, /Student Marketplace/)
  assert.match(tooltipHtml, /1 of 6/)

  const progressHtml = renderToStaticMarkup(
    React.createElement(TourProgress, {
      currentIndex: 5,
      totalSteps: 6,
      canGoBack: true,
      isLastStep: true,
      onBack: () => {},
      onNext: () => {},
      onSkip: () => {},
    }),
  )
  assert.match(progressHtml, /Finish/)
  assert.match(progressHtml, /Skip Tour/)

  const spotlightHtml = renderToStaticMarkup(
    React.createElement(SpotlightOverlay, {
      targetRect: { top: 64, left: 20, width: 300, height: 80 },
    }),
  )
  assert.match(spotlightHtml, /wn-spotlight-hole/)

  const historyHtml = renderToStaticMarkup(
    React.createElement(WhatsNewHistory, {
      userId: 'u1',
      eligibility: ctx,
      versionBadge: 'v1.0.48',
      onStartTour: () => {},
      onClose: () => {},
    }),
  )
  assert.match(historyHtml, /What&#x27;s New in CAMPUS/)
  assert.match(historyHtml, /Start Interactive Tour|Replay Interactive Tour/)

  // Verify every configured targetSelector actually exists in live CAMPUS TSX sources
  const srcFiles = [
    'src/components/Marketplace.tsx',
    'src/components/organizations/OrgStudio.tsx',
    'src/components/Events.tsx',
    'src/components/Opportunities.tsx',
    'src/components/NotificationCenter.tsx',
    'src/components/Communities.tsx',
  ].map(p => readFileSync(resolve(process.cwd(), p), 'utf8')).join('\n')

  for (const step of steps) {
    const match = /\[data-tour="([^"]+)"\]/.exec(step.targetSelector)
    assert.ok(match, `Expected data-tour selector on ${step.id}`)
    assert.ok(srcFiles.includes(`data-tour="${match[1]}"`), `Missing live DOM marker data-tour="${match[1]}"`)
  }

  // Verify Settings entry & Android hardware Back guards in App.tsx / WhatsNewManager.tsx
  const settingsSrc = readFileSync(resolve(process.cwd(), 'src/components/ProfileSettings.tsx'), 'utf8')
  assert.match(settingsSrc, /campus:open-whats-new/)
  assert.match(settingsSrc, /What&apos;s New in CAMPUS|What's New in CAMPUS/)

  const managerSrc = readFileSync(resolve(process.cwd(), 'src/components/whatsNew/WhatsNewManager.tsx'), 'utf8')
  assert.match(managerSrc, /useOverlayBackGuard\(stage\.kind === 'welcome'/)
  assert.match(managerSrc, /useOverlayBackGuard\(stage\.kind === 'tour'/)
  assert.match(managerSrc, /useOverlayBackGuard\(stage\.kind === 'history'/)

  const appSrc = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  assert.match(appSrc, /whatsNewTourActiveRef\.current/)
  assert.match(appSrc, /<WhatsNewManager/)
})
