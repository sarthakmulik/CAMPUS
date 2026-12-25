# CAMPUS — OTA & Update Detection Capability Audit

**Date:** 2026-12-25  
**Scope:** Native Android versioning, Capacitor configuration, OTA bundle delivery, web bundle versioning, and What's New activation detection.  
**Audit Type:** Read-only code & native runtime inspection (no remote deployments or SQL executed).

---

## 1. Executive Verdict

**CAMPUS already has a working, production custom Android OTA engine alongside signed APK upgrades.** No custom OTA downloader needed to be invented, and no third-party Capacitor OTA plugin (`@capacitor/preferences`, Appflow, etc.) is installed.

However, relying on [package.json](file:///c:/CAMPUS/package.json) (`"version": "1.0.0"`) is unsafe because `package.json` stays fixed at `1.0.0` across Android releases. Instead, reliable update detection combines:
1. Native APK metadata (`versionCode` + `versionName`) from [android/app/build.gradle](file:///c:/CAMPUS/android/app/build.gradle) (`49` / `1.0.48`).
2. Live **activated** Android OTA bundle identity (`runningOtaBundleCode` + `runningOtaBundleVersion`, never unactivated `stagedOtaBundleCode`) from [CampusUpdateBridge.java](file:///c:/CAMPUS/android/app/src/main/java/com/campus/app/CampusUpdateBridge.java) and [appUpdater.ts](file:///c:/CAMPUS/src/platform/appUpdater.ts).
3. Vite build-time stamp `__CAMPUS_APP_VERSION__` derived from [public/android-version.json](file:///c:/CAMPUS/public/android-version.json) in [vite.config.ts](file:///c:/CAMPUS/vite.config.ts) plus immutable per-wave `releaseId` entries in [whatsNewReleases.ts](file:///c:/CAMPUS/src/lib/whatsNewReleases.ts).

---

## 2. Inspected Configuration & Native Infrastructure

| Component | Source | Verified Behavior |
|---|---|---|
| **Web / Package Version** | [package.json](file:///c:/CAMPUS/package.json) | Static `"version": "1.0.0"` (`npm` metadata only; not incremented per release). |
| **Capacitor App Config** | [capacitor.config.ts](file:///c:/CAMPUS/capacitor.config.ts) | `appId: 'com.campus.app'`, `webDir: 'dist'`, native `SystemBars` (`insetsHandling: 'css'`, `initialViewportFitValueHint: 'cover'`), `Keyboard.resize: 'native'`. Loads bundled/local assets (`dist/` or OTA directory), never a remote URL. |
| **Native Android Build** | [android/app/build.gradle](file:///c:/CAMPUS/android/app/build.gradle) | `versionCode 49`, `versionName "1.0.48"`. |
| **Release Manifest** | [public/android-version.json](file:///c:/CAMPUS/public/android-version.json) | Publishes both Layer A APK (`versionCode: 49`, `sha256`, GitHub Releases URL) and Layer B OTA (`ota.bundleCode: 49`, `ota.bundleVersion: "1.0.48"`, `ota.minNativeVersionCode: 48`, `campus-web-bundle.zip`). |
| **Native Bridge & Plugin** | [CampusUpdateBridge.java](file:///c:/CAMPUS/android/app/src/main/java/com/campus/app/CampusUpdateBridge.java), [CampusUpdaterPlugin.java](file:///c:/CAMPUS/android/app/src/main/java/com/campus/app/CampusUpdaterPlugin.java) | Layer A downloads & installs verified APKs; Layer B downloads ZIP bundles from trusted GitHub Releases origins, verifies SHA-256 + Zip-Slip bounds, extracts locally, switches Capacitor `CAP_SERVER_PATH`, and auto-rolls back after 2 failed boots unless `confirmOtaBootHealthy()` clears `pending_verify_code`. |
| **3-Tier Client Version Resolver** | [appUpdater.ts](file:///c:/CAMPUS/src/platform/appUpdater.ts) | `resolveInstalledAndroidVersion()` checks synchronous `window.CampusUpdateBridge.getAppVersionInfo()`, async `CampusUpdaterPlugin.getAppVersionInfo()`, and `@capacitor/app` `App.getInfo()`. |
| **Persistence Layer** | [appPreferences.ts](file:///c:/CAMPUS/src/lib/appPreferences.ts) | Uses durable WebView `window.localStorage` (`campus.app.preferences.v1`). `@capacitor/preferences` is not installed. |
| **Auth & Onboarding State** | [auth.tsx](file:///c:/CAMPUS/src/lib/auth.tsx), [db.ts](file:///c:/CAMPUS/src/lib/db.ts) | Exposes `status` (`loading \| visitor \| onboarding \| member`), `user`, and `profile.onboarding_completed_at` (used to distinguish brand-new signups from returning upgraded users). |

---

## 3. Why Update Detection Activates Only After Bundle Swap

`CampusUpdateBridge.getAppVersionInfo()` separately reports:
- `runningOtaBundleCode` / `runningOtaBundleVersion`: fixed at activity startup from `bootActiveBundleCode` when Capacitor loaded `CAP_SERVER_PATH === active_bundle_path`.
- `stagedOtaBundleCode` / `stagedOtaBundleVersion`: the newly downloaded OTA bundle written to `otaPrefs` for the *next* app launch.

In [whatsNew.ts](file:///c:/CAMPUS/src/lib/whatsNew.ts), `resolveActiveRuntimeIdentity()` computes:
- `otaActive = runningOtaBundleCode > nativeVersionCode`
- `runtimeBundleKey = otaActive ? 'android:ota:<runningOtaBundleCode>:<runningOtaBundleVersion>' : 'android:apk:<versionCode>:<versionName>'`

Because `stagedOtaBundleCode` is excluded from `runtimeBundleKey` and any downloaded bundle contains the new JS only after WebView restart/`recreate()`, **What's New cannot fire while an OTA bundle is merely downloaded or staged**—it evaluates only once the new JS bundle + active `runningOtaBundleCode` boot cleanly alongside `confirmAndroidOtaBootHealthy()`.

---

## 4. Capability Gaps & Notes

1. **Web / PWA deployments vs APK updates:** Deploying web frontend assets (e.g., Cloudflare Worker) updates browser clients immediately, whereas installed Android APKs update via GitHub Releases (`android-version.json`) or Layer B `campus-web-bundle.zip` OTA pulls.
2. **iOS updater:** Layer B OTA and Layer A self-updater in [appUpdater.ts](file:///c:/CAMPUS/src/platform/appUpdater.ts) are Android-only (`isNativeApp` + `CampusUpdateBridge`); iOS/web falls back cleanly to `__CAMPUS_APP_VERSION__` + `releaseId` tracking.
3. **Browser-cleared storage:** Clearing WebView/browser storage resets per-device What's New history; however, `hasPriorCampusFootprint()` checks `profile.onboarding_completed_at` (> 10 minutes old) so returning upgraded members still discover major releases once per device without touching the database schema.
