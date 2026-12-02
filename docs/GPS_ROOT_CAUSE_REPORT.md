# CAMPUS — Phase 0 GPS Root-Cause Investigation & Production Verification Report

Date: 2026-12-02  
Baseline inspected: `main` @ `9ed806f` (`CAMPUS v1.0.29`, `versionCode 30`), Production Supabase `ggjdhqokzdidmucvxrgz`.

---

## 1. Production Supabase Database & Migration `0096` Verification

Inspected live remote database (`ggjdhqokzdidmucvxrgz`) cleanly (read-only schema queries; zero credentials printed, zero data modified):

1. **Migration Status (`supabase migration list --remote`)**:
   - `0096_hybrid_location_sync_and_telemetry.sql` **IS applied** on production (`{"local":"0096","remote":"0096","time":"0096"}`).
2. **`public.game_player_positions` Schema Verified**:
   - Contains all 23 expected columns: `match_id`, `user_id`, `lat`, `lng`, `accuracy_m`, `heading_deg`, `speed_mps`, `inside_safe_zone`, `updated_at`, `client_fix_at`, `source`, `provider`, `quality`, `altitude_m`, `satellites_used`, `cn0_avg`, `is_mock`, `is_estimated`, `seq`, `received_at`, `pending_jump_lat`, `pending_jump_lng`, `pending_jump_count`.
3. **RPC Signatures Verified (`pg_proc`)**:
   - `public.game_update_gps` has **exactly 1 signature** (16 arguments with defaults cleanly replacing old 6/7-arg overloads — zero `PGRST203` overload ambiguity).
4. **Row-Level Security Verified (`pg_tables`, `pg_policies`, `table_privileges`)**:
   - `rowsecurity = true`, `policies_count = 0`, `anon_grants = 0`. Direct client reads/writes remain blocked (`REVOKE ALL`).
5. **Extensions**:
   - `pgcrypto (1.3)`, `pg_cron (1.6.4)`, `pg_net (0.20.4)` installed; `postgis` is **not** installed. Geospatial distances execute via `public.game_haversine_m` (`double precision`, spherical Earth radius `6,371,000 m`), accurate within `< 0.3%` at campus scales (`0–5 km`).

---

## 2. Historical Root Causes Already Addressed in `v1.0.29` (And Why Prior Releases Failed)

Prior to `9ed806f` (`v1.0.28` / `2f1b8df`):
1. **Backend 45 m/s Teleport Lockout (`0092_games_scale_and_reliability.sql:291-300`)**: Cold-start initial fix (frequently 500–800m off via Wi-Fi/cell) was written immediately; when real GNSS arrived 2–10s later, `game_update_gps` rejected it as `'Ignored abnormal GPS spike.'` without checking accuracy/source improvement or 2-fix confirmation — permanently stranding the server record 600–800m away. *(Fixed in `0096`.)*
2. **Duplicate Competing Streams (`geolocation.ts` pre-`v1.0.29`)**: `CampusGpsBridge` and Capacitor `Geolocation.watchPosition` both ran simultaneously into an unpartitioned filter. *(Arbitrated in `bd150dc`.)*
3. **Android 12+ Approximate Location Hole (`GeolocationPlugin.kt:155`)**: Treating `COARSE_LOCATION` (~2km) as granted. *(Inspected explicitly via `getPermissionStatusJson()` in `85381ed`.)*
4. **Live Match Realtime Blind Spot**: `LiveMatchHud` skipped polling when WS `SUBSCRIBED`, while `updateMatchGps` did not emit `match_sync` Broadcast pulses. *(Fixed in `2503bc5`.)*

---

## 3. CRITICAL REMAINING ROOT CAUSES Found in Current `v1.0.29` Code

Direct code inspection of `MainActivity.java`, `geolocation.ts`, `LiveMatchHud.tsx`, `telemetryEngine.ts`, and `CreateRoomModal.tsx` revealed **four real mechanisms that STILL cause 600–800m offsets or dropped GPS locks in `v1.0.29`**:

### Root Cause 1: Un-ref-counted Singleton `CampusGpsBridge.stop()` Kills Live Match GPS (`MainActivity.java:564-578` & `geolocation.ts:506, 582`)
- **Exact mechanism**:
  - `CampusGpsBridge` holds a single boolean `wantRunning`.
  - When a match starts, `LiveMatchHud.tsx` calls `watchGpsPosition(...)` → `gpsBridge.start()`.
  - Any concurrent one-shot probe — `TacticalMap3D.tsx` **"Snap to My GPS"** (`snapToDeviceGps()`), `LiveMatchHud` **"Probe"** (`runCompulsoryGpsAudit()`), or `CreateRoomModal` initial center check — calls `getCurrentGpsFix()`, which internally calls `watchGpsPosition()` (`geolocation.ts:506` and `:582`).
  - When `getCurrentGpsFix()` resolves/times out, its cleanup runs **`gpsBridge.stop()`**, which **unregisters `fusedClient`, `gpsListener`, and `gnssCallback` for the entire app**, silently killing `LiveMatchHud`'s live GPS stream!
- **Impact**: Player marker freezes at old coordinates or stale location (including a 600–800m cold-start offset) for the rest of the match.

### Root Cause 2: Global `GnssStatus` Satellite Count Leaked onto `FUSED` (Wi-Fi/Cell) Fixes (`MainActivity.java:787-808` & `geolocation.ts:432`)
- **Exact mechanism**:
  - In `MainActivity.java:787-789`, `emitLocation(loc, sourceTag, nativeProvider)` attaches `usedSatellites`, `totalSatellites`, and `avgCn0DbHz` from `GnssStatus.Callback` onto **`FUSED` emissions too**, not only `GNSS_GPS`!
  - In `geolocation.ts:432`, `isConfirmedHighQualityFix(fix)` returns `true` when:
    `fix.provider === 'fused' && fix.accuracyM <= 12 && (fix.usedSatellites ?? 0) >= 4`
  - **Real-world 600–800m failure scenario**: When Play Services `FusedLocationProviderClient` returns a **moved router Wi-Fi BSSID fix 600–800m away claiming `accuracy = 10–12m`**, while the GNSS chipset currently sees 4+ satellites (not yet used inside that Wi-Fi result, or lingering from `GnssStatus`), `getCurrentGpsFix()` immediately concludes `isConfirmedHighQualityFix == true`, **exits early before receiving any `GPS_PROVIDER` (`GNSS_GPS`) fix**, and locks the lobby/match baseline onto the wrong 600–800m location!
  - **Same risk inside `MainActivity.java` `fusedCallback`**: Play Services does not indicate whether a `"fused"` `Location` came from GNSS vs Wi-Fi BSSID unless cross-checked against recent `GPS_PROVIDER` (`gpsListener`) position/timestamp (`LocationManager.GPS_PROVIDER` ONLY emits genuine hardware GNSS fixes!).

### Root Cause 3: Premature Warm-up Churn (`getCurrentGpsFix` Double `watchGpsPosition` Lifecycle)
- **Exact mechanism**:
  - `getCurrentGpsFix()` (`geolocation.ts:570`) calls `singleGpsProbe()` (which creates & tears down a `watchGpsPosition` session), and if `!isConfirmedHighQualityFix(first)`, immediately opens a *second* `watchGpsPosition()` session (`WARMUP_MS_MAX = 3600ms`), cycling `GPS_PROVIDER` cold acquisition and dropping partial ephemeris/tracking loops twice before `LiveMatchHud` attaches its persistent listener.

### Root Cause 4: Website Browser Geolocation & Uncalibrated Indoor Wi-Fi Limits
- On Desktop browsers (Chrome/Edge/Firefox/Safari without hardware GPS), `navigator.geolocation` resolves strictly via OS/Google Wi-Fi BSSID & GeoIP lookup. A moved hostel/campus router or coarse ISP POP frequently yields a `20–80m` reported radius that is physically `500–800m` away, with zero `GnssStatus` satellites available to detect it.
- Currently `LiveMatchHud.tsx` (`classifyPlayerEnvironment`) shows honest `"Browser Est"` ONLY when `accuracyM > 90`. When a desktop browser reports `accuracyM = 45m` for an IP/Wi-Fi fix 600m off, `classifyPlayerEnvironment` classifies it as `'urban_cover'` (`±45m`) without warning that desktop `BROWSER` has unverified hardware GNSS (`satellitesUsed === null`).

---

## 4. End-to-End Coordinate Trace (Current Flow in `v1.0.29`)

```text
1. Hardware Acquisition (Android):
   - FusedLocationProviderClient (PRIORITY_HIGH_ACCURACY, waitForAccurateLocation=true)
     -> fusedCallback -> emitLocation(loc, "FUSED", "fused")  [BUG: inherits global usedSatellites!]
   - LocationManager.GPS_PROVIDER -> gpsListener -> emitLocation(loc, "GNSS_GPS", "gps")
   - GNSS_STATUS -> gnssCallback -> usedSatellites, totalSatellites, avgCn0DbHz, hasL5
   - [BUG: single wantRunning boolean; any one-shot probe calling stop() kills active watch!]

2. WebView JS Bridge (`geolocation.ts`):
   - window 'campus:native-gps' -> normalizeNativeBridgeFix()
   - Watch feeds stepGpsKalmanFilter() (ZUPT + gnss_upgrade_snap + 2-fix teleport recovery)
   - [Web path]: navigator.geolocation -> normalizeWebPosition() -> stepGpsKalmanFilter()

3. UI State & PDR Isolation (`LiveMatchHud.tsx`):
   - Real GNSS/Fused/Web stored in `selfFix` (uploaded to server via `shouldPublishGpsFix`)
   - IMU steps (`CampusMotionBridge` -> 'campus:imu') advance isolated `livePdrFix` (`PDR_ESTIMATED`)
   - Map & turn vector consume `visualSelfFix = livePdrFix ?? selfFix`

4. Supabase Sync (`db.ts` -> `0096` Postgres RPC `game_update_gps`):
   - Sends lat, lng, accuracyM, heading, speed, client_ts, source, quality, alt, sats, cn0, seq
   - Server checks monotonic seq, mock flag, null-island, and allows precision/source upgrades
     OR 2-fix jump confirmation -> upserts `game_player_positions` (RLS REVOKE ALL)
   - Client emits throttled Realtime `match_sync` broadcast pulse

5. Peer Render (`LiveMatchHud.tsx` -> `TacticalMap3D.tsx`):
   - Peer receives `match_sync` -> calls `game_match_state()` -> `predictPlayerPosition()` ->
     MapLibre `Marker.setLngLat([lng, lat])`
```

---

## 5. Required Fix Before Starting Native Kotlin UI Migration

Before migrating React UI screens to Jetpack Compose, **Phase 1 (Immediate GPS Stabilization)** must fix:
1. Reference-count or isolate subscribers in `CampusGpsBridge` (`activeWatchers` vs independent `requestSingleHighAccuracyFix()` — never calling `unregisterProviders()` while a live subscriber needs updates!).
2. Keep hardware `GNSS_GPS` (`LocationManager.GPS_PROVIDER`) **strictly separated** from `FUSED` inside `emitLocation()` (only attach `usedSatellites` when `sourceTag == "GNSS_GPS"` OR when `lastDirectGpsElapsedMs` is `< 3s` fresh!). Never let `isConfirmedHighQualityFix()` exit early on `FUSED` unless either `GNSS_GPS` has locked recently OR we waited the warm-up window for `GPS_PROVIDER`.
3. Add **Cross-Source Sanity Gate** on Android: if `GNSS_GPS` is actively emitting (`< 6s` old, `usedSatellites >= 4`, `accuracy <= 25m`), ignore conflicting `FUSED` fixes that diverge by `> 60m` (likely Wi-Fi BSSID pull).
4. Label Desktop `BROWSER` fixes (`source === 'BROWSER' && satellitesUsed === null`) honestly in UI/Diagnostics as `Browser Wi-Fi/IP Estimate` when accuracy > 25m or without satellite confirmation.
5. Execute physical outdoor tests (`Tests A–J` in [GPS_FIELD_TEST_PROTOCOL.md](file:///c:/CAMPUS/docs/GPS_FIELD_TEST_PROTOCOL.md)) across open sky, urban canyon/between buildings, indoors, 2-minute stationary, 5-minute walk, screen lock, backgrounding, Wi-Fi/4G switch, Approximate vs Precise, and multi-device verification, logging real measured offsets against an independent benchmark.
