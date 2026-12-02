# CAMPUS — Real-World Physical Device Location & Sync Test Protocol

> Do NOT declare GPS accuracy resolved solely from unit tests or indoor Wi-Fi readings. Execute Tests A–J outdoors with open sky on an actual Android device + second player device (or web client).

## Pre-Flight Checklist
1. Apply Supabase migration `supabase/migrations/0096_hybrid_location_sync_and_telemetry.sql` to production Postgres (`ggjdhqokzdidmucvxrgz`).
2. Install the signed APK on the primary Android test phone and confirm Android **Location** is ON (`Settings > Location`) and CAMPUS has **Allow while using the app + Precise** enabled.
3. Open an active Manhunt match (or solo test room) and tap **GPS Diag** in the bottom bar (or the top-left GPS chip) -> toggle **Map Pins** ON to inspect `Raw GNSS`, `Raw Fused`, `Raw Network`, `Filtered`, and `PDR Est` simultaneously.

---

## Test Suite (Tests A–J)

- **Test A — Cold Start Outdoors (Open Sky)**
  - Procedure: Clear app, open CAMPUS outdoors with clear sky, start/enter match.
  - Expected: Within 5–15 seconds, `GPS Diag` settles on `GNSS_GPS` or `FUSED` (`EXCELLENT`/`GOOD`), `usedSatellites >= 6`, reported accuracy `<= 15m`, map pin matches independent benchmark (Google Maps / physical landmark) within ~5–15m.

- **Test B — 3-Minute Stationary Drift Test**
  - Procedure: Stand completely still outdoors for 3 minutes while watching HUD & Map.
  - Expected: Filtered pin remains anchored (`ZUPT`), no false 5–15m jittering or phantom walking triggers.

- **Test C — 100m Straight Walk & Sharp 90° Corner Turn**
  - Procedure: Walk 100m along a straight campus path, turn 90°, walk 40m.
  - Expected: Smooth movement without lag, `shouldPublishGpsFix` fires right at turn, `Map` pin stays aligned with physical path within ~5–15m.

- **Test D — Indoor → Outdoor Recovery (Teleport Lockout Regression)**
  - Procedure: Enter match indoors (expect honest `POOR` / `Indoors` / coarse `>50m` — possibly offset 100–600m indoors). Wait 20s, then walk outdoors into clear sky for 30s.
  - Expected: Within 1–2 satellite updates outdoors, `gnss_upgrade_snap` / 2-fix recovery snaps BOTH the local pin AND the **Server Synced Pos** (`Δ <= 15m` in `GPS Diag`) cleanly — NEVER stuck at the indoor/cell offset!

- **Test E — Multi-Device Sync (Two Phones Together, Capture Check)**
  - Procedure: Device A (Hunter) + Device B (Runner, `live_turns` or revealed) stand ~12m apart outdoors, then walk toward/past each other.
  - Expected: Each device's live opponent pin updates within ~1–3s via Realtime Broadcast pulse, and Hunter's **Tag Runner** range matches physical tape/paced distance (~22m threshold).

- **Test F — Android "Approximate" Permission Rejection**
  - Procedure: In Android Settings, switch CAMPUS Location from **Precise** to **Approximate**, open Games.
  - Expected: `GpsRequiredGate` detects `coarse_only`, refuses to pretend ±2km is Precise GPS, and offers the **App Settings** recovery button.

- **Test G — Website Client (Desktop Chrome vs Mobile Safari/Chrome)**
  - Procedure: Open CAMPUS website in Desktop Chrome on Wi-Fi, then Mobile Browser outdoors.
  - Expected: Desktop Wi-Fi/IP estimate with ±500m shows honest `POOR` / `Coarse Estimate (Browser/Wi-Fi)` and never claims ±5m. Mobile outdoor browser updates smoothly when GNSS settles.

- **Test H — Screen Lock / Brief App Switch**
  - Procedure: Lock phone screen for 20s mid-match (or switch to camera/dialer and return), verify notification shade shows `CAMPUS Live Match`.
  - Expected: `CampusLocationForegroundService` keeps GNSS warm; unlocking returns immediately to tight satellite lock.

- **Test I — Offline Airplane Drop & Reconnect Sync**
  - Procedure: Enable Airplane Mode or drop mobile data for 15s while walking 40m, then reconnect.
  - Expected: `queuedFixesCount` indicates buffered upload, reconnect flushes immediately in monotonic `seq` order with no `staleIgnored` regression.

- **Test J — Redacted Log Export & Cross-Verification**
  - Procedure: Tap **Copy Redacted Log JSON** in `GPS Diag`, verify lat/lng against an independent Google Maps / surveyed benchmark coordinate.
  - Expected: No auth tokens or PII in JSON; outdoor error delta recorded honestly.
