import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  AD_EXIT_CLASSES,
  AD_PLACEMENTS,
  BRAND_CATEGORIES,
  CAMPAIGN_OBJECTIVES,
  EXTENDED_STATUS_LABELS,
  normalizeBrandHandle,
  validateBrandInput,
} from './brandMarketing'

test('normalizeBrandHandle sanitizes user input cleanly', () => {
  assert.equal(normalizeBrandHandle(' @BrewLab Coffee! '), 'brewlab_coffee')
  assert.equal(normalizeBrandHandle('___Tech-Fest 2026___'), 'tech-fest_2026')
  assert.equal(normalizeBrandHandle('A'.repeat(45)).length, 32)
})

test('validateBrandInput enforces name, handle, URL, and email rules', () => {
  assert.deepEqual(
    validateBrandInput({
      name: 'BrewLab Pune',
      handle: 'brewlab_pune',
      website_url: 'https://brewlab.example.com',
      contact_email: 'team@brewlab.example.com',
    }),
    [],
  )

  const bad = validateBrandInput({
    name: 'X',
    handle: 'ab',
    website_url: 'ftp://invalid.com',
    contact_email: 'not-an-email',
  })
  assert.equal(bad.length, 4)
})

test('Ad Exit Classes cover Meta-style preference, frequency, brand mute, and policy classes', () => {
  const keys = AD_EXIT_CLASSES.map(c => c.key)
  assert.deepEqual(keys, ['irrelevant', 'seen_too_often', 'hide_brand', 'misleading', 'inappropriate'])
  assert.equal(AD_EXIT_CLASSES.find(c => c.key === 'misleading')?.requiresNote, true)
  assert.equal(AD_EXIT_CLASSES.find(c => c.key === 'inappropriate')?.requiresNote, true)
  assert.equal(AD_EXIT_CLASSES.find(c => c.key === 'hide_brand')?.severity, 'brand_mute')
})

test('Brand categories, campaign objectives, placements, and statuses are complete', () => {
  assert.ok('cafe_food' in BRAND_CATEGORIES)
  assert.ok('offer' in CAMPAIGN_OBJECTIVES)
  assert.ok('feed' in AD_PLACEMENTS && 'discover' in AD_PLACEMENTS && 'reels' in AD_PLACEMENTS)
  assert.equal(EXTENDED_STATUS_LABELS.pending_review, 'In Review')
  assert.equal(EXTENDED_STATUS_LABELS.rejected, 'Needs Changes')
})

test('SQL migration 0103 enforces self-serve boundaries, RLS, QR, and Exit Classes', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0103_brand_marketing_system.sql'),
    'utf8',
  )
  // Schema completeness
  assert.match(sql, /create table if not exists public\.ad_brands/i)
  assert.match(sql, /create table if not exists public\.ad_exits/i)
  assert.match(sql, /create table if not exists public\.ad_qr_events/i)

  // Security guards: self-serve campaigns always start draft and submit only to pending_review
  assert.match(sql, /'draft',[\s\S]*p_start_at/i)
  assert.match(sql, /set status = 'pending_review'/i)
  assert.match(sql, /if not public\.is_admin\(\) then[\s\S]*review_sponsored_campaign_admin/i)

  // Delivery RPC respects placement + exit classes + brand mutes
  assert.match(sql, /create or replace function public\.serve_sponsored_ads\(/i)
  assert.match(sql, /from public\.ad_exits e/i)
  assert.match(sql, /e\.exit_class = 'hide_brand'/i)
})

import { optimizeAdImageUrl, isB2MediaUrl } from './adMediaUpload'
import { AD_FORMATS } from './brandMarketing'

test('All 7 Meta-style ad formats are registered and expose zero internal backend names to users', () => {
  const keys = Object.keys(AD_FORMATS)
  assert.deepEqual(
    keys.sort(),
    ['carousel', 'collection', 'image', 'reels', 'slideshow', 'story', 'video'],
  )
  assert.ok(AD_FORMATS.reels.defaultPlacements.includes('reels'))
  const leakedVendorRe = /\b(imagekit|backblaze|b2|supabase|cdn)\b/i
  for (const meta of Object.values(AD_FORMATS)) {
    assert.doesNotMatch(meta.label, leakedVendorRe)
    assert.doesNotMatch(meta.tagline, leakedVendorRe)
    assert.doesNotMatch(meta.aspectHint, leakedVendorRe)
    assert.doesNotMatch(meta.storageLabel, leakedVendorRe)
  }
  const wizardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CampaignWizard.tsx'),
    'utf8',
  )
  assert.doesNotMatch(wizardSrc, /Auto-compressed to ImageKit|ImageKit CDN|Backblaze B2 video/i)
})

test('optimizeAdImageUrl appends CDN WebP transforms ONLY to public ImageKit URLs and never alters B2 or restricted URLs', () => {
  const ikPublic = 'https://ik.imagekit.io/campus/campus/public/posts/123/photo.webp'
  const optimized = optimizeAdImageUrl(ikPublic, 900, 80)
  assert.ok(optimized && optimized.includes('tr=w-900%2Cq-80%2Cf-auto') || optimized?.includes('tr=w-900,q-80,f-auto'))

  const ikRestricted = 'https://ik.imagekit.io/campus/campus/restricted/posts/123/secret.webp?ik-t=abc'
  assert.equal(optimizeAdImageUrl(ikRestricted, 900, 80), ikRestricted)

  const b2Url = 'https://s3.us-west-004.backblazeb2.com/campus-private/posts/public/u1/vid.mp4?X-Amz-Signature=xyz'
  assert.equal(optimizeAdImageUrl(b2Url, 900, 80), b2Url)
  assert.equal(isB2MediaUrl(b2Url), true)
})

test('SQL migration 0104 configures 7 formats, ImageKit/B2 URL constraints, and authorize_media_access ad signing', () => {
  const sql0104 = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0104_ad_formats_and_hybrid_storage.sql'),
    'utf8',
  )
  assert.match(sql0104, /'image',\s*'video',\s*'carousel',\s*'slideshow',\s*'collection',\s*'story',\s*'reels'/i)
  assert.match(sql0104, /authorize_media_access\(/i)
  assert.match(sql0104, /from public\.ad_campaigns c/i)
  assert.match(sql0104, /creative_slides/i)
  assert.match(sql0104, /collection_items/i)
  assert.match(sql0104, /serve_sponsored_ads\(/i)
})

test('SQL migration 0105 isolates brand college targeting from admin directory & profile counts', () => {
  const sql0036 = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0036_ads_functions.sql'),
    'utf8',
  )
  assert.match(sql0036, /if not public\.is_admin\(\) then\s+raise exception 'College directory search is admin-only\.'/i)

  const sql0105 = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0105_brand_college_targeting_security.sql'),
    'utf8',
  )
  // Requires authenticated user + active non-suspended brand ownership (or admin)
  assert.match(sql0105, /create or replace function public\.search_colleges_for_brand_targeting\(/i)
  assert.match(sql0105, /if v_uid is null then[\s\S]*unauthorized/i)
  assert.match(sql0105, /from public\.ad_brands b[\s\S]*b\.owner_id = v_uid[\s\S]*b\.verification_status <> 'suspended'/i)

  // Never exposes raw student counts from profiles and only searches verified colleges
  assert.match(sql0105, /null::bigint as member_count/i)
  assert.doesNotMatch(sql0105, /from public\.profiles/i)
  assert.match(sql0105, /verification_status = 'verified' or g\.verified = true/i)
  assert.match(sql0105, /coalesce\(g\.verification_status, 'pending_review'\) <> 'rejected'/i)
  assert.match(sql0105, /escape '\\'/i)

  // Hardens set_my_campaign_targets against unverified / rejected campus IDs
  assert.match(sql0105, /create or replace function public\.set_my_campaign_targets\(/i)
  assert.match(sql0105, /invalid_targets/i)

  // UI routes brand mode through privacy-safe search instead of admin RPC
  const pickerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CollegePicker.tsx'),
    'utf8',
  )
  assert.match(pickerSrc, /mode === 'brand'[\s\S]*searchCollegesForBrandTargeting/i)
  const wizardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CampaignWizard.tsx'),
    'utf8',
  )
  assert.match(wizardSrc, /<CollegePicker mode=\{ownerMode\}/i)
})

test('AdMediaPlayer uses custom ReelPlayer UI without raw browser controls, and ad links pass safeHttpUrl', () => {
  const playerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ads/AdMediaPlayer.tsx'),
    'utf8',
  )
  assert.match(playerSrc, /import ReelPlayer from ['"]\.\.\/ReelPlayer['"]/i)
  assert.match(playerSrc, /<ReelPlayer\b/)
  assert.doesNotMatch(playerSrc, /<video[^>]*\bcontrols\b/i)
  assert.match(playerSrc, /v\.muted\s*=\s*muted/)

  const landingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ads/BrandLandingModal.tsx'),
    'utf8',
  )
  assert.match(landingSrc, /safeHttpUrl\(brand\.website_url\)/)
  assert.match(landingSrc, /safeHttpUrl\(item\.destination_url \|\| c\.destination_url\)/)
  assert.match(landingSrc, /safeHttpUrl\(c\.destination_url\)/)

  const reviewSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ads/ReviewQueuePanel.tsx'),
    'utf8',
  )
  assert.match(reviewSrc, /safeHttpUrl\(c\.destination_url\)/)

  const studioSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ads/BrandStudio.tsx'),
    'utf8',
  )
  assert.match(studioSrc, /runCampaignAction\(c,\s*['"]archive['"]\)/)

  const cardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/SponsoredCard.tsx'),
    'utf8',
  )
  assert.match(cardSrc, /ad-ig-cta-bar/)
  assert.match(cardSrc, /ad-sponsored-label/)

  const sheetSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ads/AdExitSheet.tsx'),
    'utf8',
  )
  assert.match(sheetSrc, /useSwipeSheet/)

  const postCardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/PostCard.tsx'),
    'utf8',
  )
  assert.match(postCardSrc, /\{post\.handle && <><span>\{post\.handle\}<\/span><i>·<\/i><\/>\}/)
  assert.match(postCardSrc, /hideConfessionBadges/)

  const confSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/Confessions.tsx'),
    'utf8',
  )
  assert.match(confSrc, /conf-feed-tabs/)
  assert.match(confSrc, /conf-inline-prompt/)
  assert.match(confSrc, /hideConfessionBadges/)
  assert.match(confSrc, /role="switch"/)
  assert.match(confSrc, /onPublishConfession/)

  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/App.tsx'),
    'utf8',
  )
  assert.match(appSrc, /publishInlineConfession/)
  assert.match(appSrc, /stayOnConfessions:\s*true/)
  assert.doesNotMatch(appSrc, /onSwipeMove,\s*\{\s*passive:\s*false\s*\}/)
  assert.doesNotMatch(appSrc, /chromePersistent\s*=\s*Boolean\([^)]*confessionsOpen/)
  assert.match(appSrc, /nativeImeVisible \|\| \(focusEditable && viewportShrunk\)/)

  const ui4Src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/styles.ui4.css'),
    'utf8',
  )
  assert.doesNotMatch(ui4Src, /\.app-shell\.chrome-away\s*\{\s*padding-top:/i)
  assert.match(ui4Src, /\.app-shell\.chrome-away\s+\.conf-header/)
  assert.match(ui4Src, /content-visibility:\s*auto/)
})

test('My College redesign + 120fps physics and native Android refresh rate guards', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')

  const mainActivity = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/MainActivity.java'),
    'utf8',
  )
  assert.match(mainActivity, /private void enableHighRefreshRate\(\)/)
  assert.match(mainActivity, /preferredDisplayModeId/)
  assert.match(mainActivity, /preferredRefreshRate/)
  assert.match(mainActivity, /super\.onCreate\(savedInstanceState\)[\s\S]*enableHighRefreshRate\(\)/)
  assert.match(mainActivity, /super\.onResume\(\)[\s\S]*enableHighRefreshRate\(\)/)

  const postCardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/PostCard.tsx'),
    'utf8',
  )
  assert.match(postCardSrc, /hideCampusChip\?: boolean/)
  assert.match(postCardSrc, /tapHaptic\(8\)/)
  assert.match(postCardSrc, /\(hideConfessionBadges \|\| hideCampusChip\)\s*&&\s*post\.college/)

  const myCollegeSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/MyCollege.tsx'),
    'utf8',
  )
  assert.match(myCollegeSrc, /className="icon-button mcl-refresh-icon"/)
  assert.doesNotMatch(myCollegeSrc, /className="mcl-refreshrow"/)
  assert.match(myCollegeSrc, /hideCampusChip/)
  assert.match(myCollegeSrc, /tapHaptic\(8\)/)

  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/App.tsx'),
    'utf8',
  )
  assert.match(appSrc, /if \(isNativeApp\) tapHaptic\(8\)/)

  const ui4Src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/styles.ui4.css'),
    'utf8',
  )
  assert.match(ui4Src, /touch-action:\s*manipulation/)
  assert.match(ui4Src, /@keyframes campus-heart-pop/)
  assert.match(ui4Src, /\.mcl-feed > \.post-card:not\(\.preview\)/)
  assert.match(ui4Src, /\.mcl-feed > \.post-card\.is-video-9x16:not\(\.preview\)/)
})
