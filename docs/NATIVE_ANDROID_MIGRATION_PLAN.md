# CAMPUS — Phase 0 Native Kotlin & Jetpack Compose Migration Plan

Date: 2026-12-02  
Current Native Shell: `com.campus.app` (`minSdk 24`, `compileSdk 36`, `targetSdk 36`, Capacitor 8.6.0).

---

## 1. Current Inventory: React Web vs Existing Native Android

### A. Existing Native Android Entry Points & Components
Located under `android/app/src/main/java/com/campus/app/`:
- **`MainActivity.java`**: Extends Capacitor `BridgeActivity`. Exposes 6 JS bridges to WebView:
  1. `CampusGpsBridge` — Play Services `FusedLocationProviderClient` + `LocationManager.GPS_PROVIDER` + `GnssStatus.Callback` + Android 12+ permission inspector.
  2. `CampusMotionBridge` — `SensorManager` (`ROTATION_VECTOR`, `LINEAR_ACCELERATION`, `PRESSURE`, `LIGHT`, `PROXIMITY`).
  3. `CampusAuthBridge` — Syncs Supabase URL, anon key, access/refresh tokens, user ID, and display name into `MODE_PRIVATE` `SharedPreferences("campus_native_auth")` for background notification replies.
  4. `CampusHapticBridge` — Direct view haptic feedback ticks.
  5. `InsetsBridge` — Measures status bar / nav bar / display cutout insets.
  6. `SecureScreenBridge` — `FLAG_SECURE` toggling.
- **`CampusLocationForegroundService.java`**: Location-typed Foreground Service (`4088`) used during active games.
- **`CampusCameraPlugin.java` + `CampusCameraActivity.java`** (`1540` lines): **Already fully native CameraX + Surface/Texture preview** photo + H.264/AAC MP4 video recorder with zoom/caption/view-once support.
- **`CampusMessagingService.java` + `ReplyReceiver.java`**: **Already fully native FCM notification engine** (`MessagingStyle` chat stacks, inline `RemoteInput` reply, Like & Mark Read executing Supabase REST/RPC directly via `goAsync()`, plus native JWT refresh write-back to `campus_native_auth` prefs).
- **AndroidManifest / Gradle**:
  - `com.campus.app` package ID, release keystore via gitignored `android/keystore.properties`.
  - Capacitor plugins: `app`, `geolocation`, `keyboard`, `push-notifications`, `share`, `splash-screen`, `status-bar`, plus custom `CampusCamera`.

### B. Features Currently Implemented Only in React (`src/App.tsx` & `src/components/`)
1. **Navigation Shell & Lifecycle**: `App.tsx` (4,370 lines — bottom nav/drawer, deep-link routing, back-button stack `navHistory.ts`, theme dark/light tokens, `BootScreen`, `WelcomeScreen`).
2. **Auth & Onboarding**: `lib/auth.tsx`, `AuthModal.tsx`, `SignUpPrompt.tsx`, `OnboardingWizard.tsx`, `ConsentModal.tsx`, `CollegePicker.tsx`.
3. **Home Feed & Posts**: `App.tsx` feed tabs (For You / Following / Confessions / My College), `PostCard.tsx`, `CommentsSheet.tsx`, `Confessions.tsx`, `RichText.tsx`, `SignedImage.tsx`, `SponsoredCard.tsx`, `ReportDialog.tsx`.
4. **Campus Reels**: `ReelsFeed.tsx`, `ReelPlayer.tsx`, `ReelTrim.tsx`.
5. **Discovery & Search**: `Discovery.tsx`, `DiscoveryPost.tsx`, `SearchPanel.tsx`, `MyCollege.tsx`, `Leaderboard.tsx`.
6. **Campus Pulse**: `Pulse.tsx` (daily polls/quizzes/stats).
7. **Communities & Community Chat**: `Communities.tsx`, `CommunityDetail.tsx`, `CommunityChat.tsx`.
8. **Direct Chats & Shared Cards**: `Chats.tsx`, `components/chat/*` (`ChatCameraModal`, `ShareContentSheet`, voice messages, reactions, read receipts).
9. **Events**: `Events.tsx`, `EventDetail.tsx`, `CreateEventWizard.tsx`.
10. **Marketplace**: `Marketplace.tsx`, `ListingDetail.tsx`, `CreateListingWizard.tsx`.
11. **CAMPUS GAMES (Real-World Manhunt)**: `GamesShell.tsx`, `CreateRoomModal.tsx`, `GameLobby.tsx`, `LiveMatchHud.tsx`, `TacticalMap3D.tsx`, `LocationDiagnosticsDrawer.tsx`, `GpsRequiredGate.tsx`.
12. **Profile, Notifications, Settings & Admin**: `Profile.tsx`, `ProfileSettings.tsx`, `Bookmarks.tsx`, `NotificationCenter.tsx`, `NotificationSettings.tsx`, `SafetyCentre.tsx`, `StaffConsole.tsx`, `AdsAdmin.tsx`.

---

## 2. Authentication & Supabase Backend Architecture

- **Web Auth (`src/lib/supabase.ts` + `src/lib/auth.tsx`)**:
  - Uses `@supabase/supabase-js` with PKCE email redirect (`exchangeCodeForSession`), email/password (`signInWithPassword`, `signUp`), `onAuthStateChange`, `resetPasswordForEmail`.
  - Session tokens live in WebView `localStorage` and are mirrored to `SharedPreferences("campus_native_auth")` via `CampusAuthBridge`.
- **Native Android Continuity Requirement**:
  - **One identity system**: Use **`supabase-kt` (`io.github.jan-tennert.supabase`)** (`gotrue-kt` / `auth-kt`, `postgrest-kt`, `realtime-kt`, `storage-kt`) with Jetpack Security `EncryptedSharedPreferences` (or Android DataStore backed by Keystore AEAD) AND migrate/share tokens seamlessly with existing `campus_native_auth` prefs so existing signed-in users remain signed in and background `ReplyReceiver` keeps working!
  - **No service-role key** in Android: only public `SUPABASE_URL` and `SUPABASE_ANON_KEY` (already public client config via `BuildConfig` / Gradle).
  - **Hybrid Storage/Edge Functions**: Preserve signed-URL resolution via existing `get-media-url`, `r2-sign`, `get-imagekit-auth`, `get-b2-upload-url`, `push-deliver` Edge Functions cleanly.
  - **React website stays 100% independent** and deployable to Cloudflare Workers/Pages without regression.

---

## 3. Target Kotlin & Jetpack Compose Modular Architecture

Maintain clean package/Gradle boundaries inside `android/` (keeping Capacitor intact alongside native screens until parity is verified):

```text
android/
├── app/                         # Application, DI root (Hilt), Splash, MainComposeActivity / Transition Router,
│                                # FCM (CampusMessagingService), ReplyReceiver, CameraX Activity
├── core/
│   ├── model/                   # Kotlin @Serializable domain models mirroring src/types.ts & game contracts
│   ├── network/                 # Supabase-kt client, Ktor OkHttp engine, Edge Function / signed media client
│   ├── database/                # Room offline cache + pending write outbox + DataStore prefs
│   ├── location/                # Native Play Services + direct GNSS + GnssStatus + Quality Engine + Inertial PDR
│   ├── map/                     # MapLibre Native Compose wrapper + GPU Symbol/Fill layers + Tile Cache
│   └── ui/                      # Material 3 CAMPUS theme (#6654f5), typography, Coil 3 media/video, components
└── feature/
    ├── auth/                    # Login, SignUp, PKCE deep links, OnboardingWizard, Consent
    ├── feed/                    # Home Feed, PostCard, Comments, Confessions, CreatePost (native CameraX)
    ├── games/                   # GamesHome, CreateRoom, Lobby (Realtime), LiveMatchHUD, Diagnostics
    ├── chat/                    # Chats list, 1:1 Chat, Voice Notes, Realtime Broadcast/PostgresChanges
    ├── communities/             # Communities, Feeds, CommunityChat
    ├── profile/                 # Profile, Bookmarks, Settings, Notifications, SafetyCentre
    ├── events/                  # Events, EventDetail, CreateWizard
    └── marketplace/             # Listings, Detail, CreateWizard
```

> Note: Start with clear Gradle library modules (`:core:*`, `:feature:games`, `:feature:auth`) or feature packages under `app` first where build speed favors it, keeping strict unidirectional dependencies (`feature -> core`, never feature-to-feature).

---

## 4. Safe Migration Strategy (Zero Downtime, Incremental Verification)

Because **GPS accuracy** and **Map smoothness** are Priorities #1 and #2, **do not rewrite unrelated screens before fixing and proving Location + Map!**

### Ordered Execution Plan

| Phase | Scope | Exit Criteria |
|---|---|---|
| **Phase 1 — Stabilize GPS in Production (`v1.0.30`)** | Fix `CampusGpsBridge` subscriber ref-counting & `GNSS_GPS` vs `FUSED` satellite isolation; fix Desktop/Browser coarse disclosure; verify outdoor physical GPS Tests A–J on real Android phone against ground truth benchmark. | Logged field measurements within target accuracy outdoors; zero stalled drops; zero server lockout. |
| **Phase 2 — Native Core Foundation (`Kotlin + Compose + Hilt + Supabase-kt`)** | Enable Kotlin + Compose + Hilt + `supabase-kt` + Ktor in `android/`; import `Version Catalog` (`libs.versions.toml`); wire `EncryptedSharedPreferences` Auth bridge (preserving existing WebView session). | Kotlin debug build passes; user signed into WebView auto-hydrates native session (and vice versa). |
| **Phase 3 — Native Location Service & MapLibre Native Engine** | Build `:core:location` (Kotlin `LocationRepository` Flow, Fused + direct `GNSS_GPS` + `GnssStatus` + `CampusLocationForegroundService`) & `:core:map` (MapLibre Native SDK + GPU layers + cached OpenFreeMap style) + Native `GPS Diag` sheet. | 60+ FPS gesture profiling outdoors; raw vs filtered vs PDR vs server markers verified on physical device. |
| **Phase 4 — Native CAMPUS GAMES Vertical Slice** | Migrate `GamesShell`, `CreateRoom`, `GameLobby`, `LiveMatchHud`, `GPS Diag` to pure Jetpack Compose + Native MapLibre while keeping Capacitor fallback flag for non-migrated tabs! | Full multi-device live match verified between Native Android APK and React Website simultaneously. |
| **Phase 5 — Auth, Onboarding & App Shell Navigation** | Migrate `BootScreen`, `WelcomeScreen`, `AuthModal`, `OnboardingWizard`, Material 3 Bottom Navigation + Rail. | Smooth native cold start (< 1.2s to feed). |
| **Phase 6 — Home Feed, Reels, Discovery, Pulse & Communities** | Migrate Feed (`LazyColumn` + ExoPlayer/Media3 Reels + native `CampusCameraActivity` integration), Discovery, Pulse, Communities. | Scroll Jank < 1%, shared posts/likes instant parity with Web. |
| **Phase 7 — Chats, Notifications, Profile, Events, Marketplace & Settings** | Migrate remaining tabs + deep links (`campus://`). Keep legacy WebView only as optional fallback for Staff/Ads admin until migrated. | Feature parity checklist 100% green. |
| **Phase 8 — Capacitor Retirement & Release** | Remove WebView shell dependency cleanly (while keeping `com.campus.app` package ID, release keystore, FCM + `ReplyReceiver`, and React Website untouched). | Signed Release APK/AAB verified across full QA + physical outdoor battery/performance run. |

---

## 5. Strict Safety & Rollback Guarantees

1. **Same Package ID & Keystore**: `applicationId "com.campus.app"` and `android/keystore.properties` remain untouched so every user upgrades seamlessly in place.
2. **Backend Contract Preservation**: Zero breaking schema renames or RPC removals; React web app remains completely operational throughout every phase.
3. **Database & RLS Integrity**: Migration `0096` is already verified active with `REVOKE ALL` intact; future database additions use additive, backward-compatible migrations.
4. **No Secret Exposure**: Only public `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` used on client; never embed service-role or admin keys.
