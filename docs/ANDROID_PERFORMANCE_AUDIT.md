# CAMPUS — Phase 0 Android Map & UI Performance Audit

Date: 2026-12-02  
Baseline inspected: `TacticalMap3D.tsx`, `LiveMatchHud.tsx`, `MainActivity.java`, `styles.games.css`, `capacitor.config.ts`.

---

## 1. Current Rendering Stack & Measured Architecture Constraints

Right now on Android (`com.campus.app`), the entire CAMPUS application renders inside **one Chromium Android `WebView`** hosted by Capacitor `BridgeActivity` (`MainActivity.java`).  
The 3D tactical map (`TacticalMap3D.tsx`) runs **MapLibre GL JS v6.20.0** over WebGL inside that WebView, loading `https://tiles.openfreemap.org/styles/liberty` with `pitch: 50` 3D extrusions and a `556.36 kB` JS WebWorker.

Because WebView combines Java/JNI bridge evaluation, React DOM diffing, CSS backdrop compositing, and WebGL tile rendering in one pipeline, five concrete bottlenecks directly degrade smoothness on Android devices:

---

## 2. Verified Performance Bottlenecks (Code Evidence)

### Bottleneck 1: ~15 Hz Native-to-WebView `evaluateJavascript` IMU Churn (`MainActivity.java:363` -> `LiveMatchHud.tsx:419`)
- `CampusMotionBridge.onSensorChanged` registers `Sensor.TYPE_ROTATION_VECTOR` & `TYPE_LINEAR_ACCELERATION` at `SENSOR_DELAY_GAME` (~50 Hz) and pushes **`web.evaluateJavascript("window.dispatchEvent(new CustomEvent('campus:imu', ...))")` up to every 65ms (~15 Hz)**.
- Each JS dispatch invokes `stepInertialCursor()` and updates React state (`setSelfFix` / `setLivePdrFix`) inside `LiveMatchHud.tsx`.
- Every heading/step update re-renders **the entire `LiveMatchHud` tree** (`1550+` lines) and passes a new `selfFix` object to `TacticalMap3D.tsx`.

### Bottleneck 2: Full-Tree 1-Second Heartbeat Re-Render & Object Churn (`LiveMatchHud.tsx:287, 565-655`)
- `LiveMatchHud.tsx:287` runs `setInterval(() => setNowMs(Date.now()), 1000)` unconditionally.
- Changing `nowMs` recomputes `alignedNowMs` -> `predictedPlayers` (`useMemo` creating brand-new player object references every 1s) -> `mapMarkers` (`useMemo` creating a brand-new array every 1s) -> `targetNav` (`useMemo`).
- Every 1s, `TacticalMap3D` receives new props and runs:
  - `guideGeoJson` + `selfAccuracyGeoJson` (`circleRingCoords()` computing 40 spherical trig points in JS)
  - `syncVectorLayers(map)` calling `GeoJSONSource.setData(...)` across the MapLibre worker boundary
  - `markerRegistryRef` loop iterating all markers every second.

### Bottleneck 3: Conflicting Camera Animations (`TacticalMap3D.tsx:480-496`)
- `TacticalMap3D`'s camera-follow `useEffect` fires whenever `[centerLat, centerLng, boundaryRadiusM, editableCenter, followSelf, selfFix?.lat, selfFix?.lng]` changes, calling `map.easeTo({ center: [selfFix.lng, selfFix.lat], duration: 320 })`.
- When step/IMU fixes arrive faster than `320ms` or at irregular `1s` intervals, each `easeTo` interrupts the previous easing curve, causing choppy camera micro-stutter during panning or walking.

### Bottleneck 4: Heavy CSS `backdrop-filter: blur(...)` Stacking Over WebGL (`src/styles.games.css`)
- Over 10 floating HUD layers (`.games-fs-role-pill`, `.games-fs-gps-chip`, `.games-fs-clock`, `.games-fs-icon-btn`, `.games-fs-status-pill`, `.games-fs-nav-pill`, `.games-fs-ability-btn`, `.games-fs-util-pill`, `.games-fs-drawer`) apply **`backdrop-filter: blur(16px..18px) saturate(165%)`** directly over a full-screen 3D WebGL map canvas, alongside infinite `@keyframes` animations (`.games-map-self-pulse`, `.games-live-fullscreen.zone-danger`).
- On mid-range Android GPUs inside WebView, sampling & Gaussian-blurring a live WebGL texture per frame creates multi-pass compositor stalls and heavy thermal throttling.

### Bottleneck 5: HTML DOM Markers Synced to WebGL Camera (`TacticalMap3D.tsx:508`)
- Self pin, teammates, hunters, runners, objectives, clues, and diagnostic pins are HTML DOM nodes wrapped in `new maplibregl.Marker({ element })`.
- MapLibre GL JS repositions DOM elements via CSS `translate3d(...)` on the main browser thread on every `move` / `render` frame, lagging 1–2 frames behind GPU-rendered tiles and GeoJSON zones during fast pinch-zoom and 3D rotation.

### Bottleneck 6: Uncached Remote 3D Vector Style & Fallback Rebuild
- Every cold launch downloads remote `openfreemap.org` style/fonts/sprites/3D building extrusions. Any HTTP >= 400 tile transient on weak cellular networks triggers `setStyle(OSM_RASTER_FALLBACK_STYLE, { diff: false })`, destroying & rebuilding all map sources and layers.

---

## 3. Target Renderer Evaluation (Google Maps SDK vs MapLibre Native Android vs Custom WebView)

| Criterion | Google Maps SDK for Android | MapLibre Native Android (`org.maplibre.gl:android-sdk`) | Current WebView MapLibre GL JS |
|---|---|---|---|
| **Rendering Surface** | Native GL/Metal-equivalent hardware view (`MapView` / Compose `GoogleMap`) | Native OpenGL ES / Vulkan (`MapView` / Compose `AndroidView` wrapper) | Chromium WebView WebGL + CSS DOM bridge |
| **Gesture & Frame Fluidity** | 60/90/120 FPS native pinch/fling | 60/90/120 FPS native pinch/fling | Bottlenecked by React DOM + WebView compositor + blur |
| **Billing / API Key** | **Requires Google Cloud Billing Account & Maps SDK API Key** (cost per Dynamic Map load) | **Open-source (BSD-2-Clause), ZERO SDK API fee**; works with OpenFreeMap / PMTiles | Open-source |
| **Offline / Weak-Signal Maps** | Restricted offline caching | Built-in `OfflineManager` tile pack & local style caching | Relies on WebView HTTP cache |
| **3D Extrusions & Tactical Zones** | Limited custom vector styling | **100% style parity** with current GeoJSON polygons/circles/3D buildings | Same vector schema, slower execution |
| **GPS Accuracy Effect** | Uses Play Services Fused internally unless fed | Accepts CAMPUS's arbitrated `UnifiedLocationSample` directly | Same input via slow JS bridge |

### Recommendation
1. **Primary Choice for Phase 3**: **MapLibre Native Android SDK** (`org.maplibre.gl:android-sdk`) paired with CAMPUS's existing OpenFreeMap Liberty style (plus local disk/offline tile cache for the user's campus region) and **GPU-native `SymbolLayer` / `CircleLayer` / `FillLayer` / `LineLayer`** instead of DOM markers!
   - Zero new billing/API-key dependency (Strict Rule 12 satisfied).
   - Preserves existing visual styling and exact GeoJSON zone overlay logic (`zone_veil`, `safe_zone`, `clue_rings`, `self_accuracy_circle`).
   - Completely eliminates WebView overhead, `evalJavascript` lag, and `backdrop-filter` WebGL stalls.
2. **Alternative (Requires Explicit Approval + API Key)**: **Google Maps SDK for Android** (`com.google.maps.android:maps-compose`) — only if campus-specific Google satellite imagery or POIs are strictly desired and a Google Cloud billing key is supplied.

---

## 4. Immediate Web/Capacitor Quick Wins (Optional Bridge Before Full Native Map)

Even before completing Jetpack Compose migration:
1. Decouple high-frequency compass heading updates from React re-renders: mutate `.games-map-self-cone` CSS rotation directly via DOM/ref or throttled Canvas/Layer instead of firing `setSelfFix` / `setLivePdrFix` at 15 Hz through full `LiveMatchHud`.
2. Split `nowMs` countdown clock text into a tiny `<MatchClock />` leaf component so a ticking 1s clock never forces `<TacticalMap3D />` or marker arrays to re-render.
3. Convert static/pulsing markers to MapLibre native WebGL `circle`/`symbol` layers so panning stays GPU-locked.
4. Throttle `map.easeTo` camera following to >= 500ms intervals with movement threshold (`>= 2m`).

---

## 5. Hardware Profiling Plan (Phase 3 Verification)

Measure directly on a physical Android device (debuggable `profileable` build, Android GPU Profiling + Android Studio Profiler + `JankStats`):
- **Metrics to record before & after Native Map migration**:
  - Janky frames (`> 16.6ms` for 60Hz, `> 8.3ms` for 120Hz) during 60s continuous pan/pinch/3D-rotate
  - Average frame build + draw time (`gfxinfo framestats`)
  - Java + Native + Graphics PSS heap growth over a 15-minute live match (`dumpsys meminfo com.campus.app`)
  - WebView vs Native UI thread CPU % and battery drain (`dumpsys batterystats`) during GPS + Map + Realtime session.
