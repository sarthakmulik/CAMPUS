package com.campus.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PictureInPictureParams;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Display;
import android.view.WindowManager;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationManagerCompat;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.location.CurrentLocationRequest;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.Granularity;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import org.json.JSONObject;

/**
 * The bridge activity plus three notification/inset duties:
 *  - foreground flag: CampusMessagingService skips posting while the app is
 *    on screen (the realtime bell already shows every event);
 *  - action cleanup: Like/Reply deep links carry the nid/tag of the
 *    notification they came from — clear it from the shade on arrival
 *    (the system autoCancel flag only covers body taps, not action buttons);
 *  - safe insets: the Android WebView can report env(safe-area-inset-*) as 0
 *    even with edge-to-edge + shortEdges (device-dependent), so the shell's
 *    header hides under the camera cutout. The REAL status-bar + cutout +
 *    navbar insets are measured here and handed to CSS two ways: a
 *    synchronous pull at boot (InsetsBridge via addJavascriptInterface, read
 *    by the inline script in index.html before first paint) and pushes on
 *    every later insets change (rotation, keyboard, foldables).
 */
public class MainActivity extends BridgeActivity {

    /** Latest measured insets (px). The web pulls them synchronously at boot
     *  and receives pushes on later changes; volatile so the JS thread reads
     *  what the layout thread wrote. */
    private static volatile int insetTop = 0, insetBottom = 0, insetLeft = 0, insetRight = 0;
    private static volatile WebView activeWebView = null;
    private WebView ownWebView = null;
    private View decorView = null;
    private ViewTreeObserver.OnGlobalLayoutListener insetsLayoutListener = null;
    private boolean nativeBridgesAttached = false;
    private CampusMotionBridge motionBridge = null;
    private CampusGpsBridge gpsBridge = null;
    private CampusVideoCacheManager videoCacheManager = null;
    private CampusUpdateBridge updateBridge = null;
    private BroadcastReceiver userUnlockReceiver = null;

    /**
     * Attaches every @JavascriptInterface bridge idempotently.
     * Invoked from CampusUpdaterPlugin.load() BEFORE Bridge.loadWebView() starts
     * loading index.html, guaranteeing all native bridges exist from t = 0.
     */
    synchronized void ensureNativeBridgesAttached(WebView web) {
        if (web == null || nativeBridgesAttached) return;
        nativeBridgesAttached = true;
        ownWebView = web;
        activeWebView = web;
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
        WebSettings settings = web.getSettings();
        settings.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new InsetsBridge(), "CampusNativeInsets");
        web.addJavascriptInterface(new SecureScreenBridge(), "CampusSecureScreen");
        web.addJavascriptInterface(new CampusAuthBridge(), "CampusAuthBridge");
        web.addJavascriptInterface(new CampusHapticBridge(web), "CampusHapticBridge");
        motionBridge = new CampusMotionBridge(web);
        web.addJavascriptInterface(motionBridge, "CampusMotionBridge");
        gpsBridge = new CampusGpsBridge(web);
        web.addJavascriptInterface(gpsBridge, "CampusGpsBridge");
        videoCacheManager = new CampusVideoCacheManager(getApplicationContext());
        web.addJavascriptInterface(new CampusVideoCacheBridge(videoCacheManager), "CampusVideoCache");
        updateBridge = CampusUpdateBridge.attach(this, web);
    }

    /** Called by background ReplyReceiver when a reply/reaction lands so any live WebView refreshes cleanly. */
    public static void notifyWebChatUpdated(final String chatId) {
        final WebView web = activeWebView;
        if (web == null || chatId == null || chatId.isEmpty()) return;
        final String safeId = chatId.replaceAll("[^a-zA-Z0-9_-]", "");
        web.post(() -> web.evaluateJavascript(
                "try{window.dispatchEvent(new CustomEvent('campus:chat-updated',{detail:{chatId:'" + safeId + "'}}));}catch(e){}",
                null));
    }

    /** Synchronous pull for the boot script in index.html. Read-only ints —
     *  no sensitive surface is exposed to the webview. */
    public static class InsetsBridge {
        @JavascriptInterface
        public String get() {
            return insetTop + "," + insetBottom + "," + insetLeft + "," + insetRight;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        CampusUpdateBridge.prepareOtaBeforeBoot(this);
        registerPlugin(CampusCameraPlugin.class);
        registerPlugin(CampusUpdaterPlugin.class);
        registerPlugin(CampusCallPlugin.class);
        super.onCreate(savedInstanceState);
        applyCallWakeIfNeeded(getIntent());
        CampusCallPlugin.captureCallIntent(getIntent());
        Bridge bridge = getBridge();
        if (bridge != null) {
            WebView web = bridge.getWebView();
            ensureNativeBridgesAttached(web);
            bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    if (videoCacheManager != null && videoCacheManager.isStreamRequest(request)) {
                        return videoCacheManager.handleRequest(request);
                    }
                    return super.shouldInterceptRequest(view, request);
                }
            });
            // Read root window insets via GlobalLayoutListener instead of replacing
            // DecorView's OnApplyWindowInsetsListener, so Capacitor SystemBars keeps
            // receiving IME insets for proper soft-keyboard viewport resizing.
            decorView = getWindow().getDecorView();
            insetsLayoutListener = () -> {
                WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
                if (root != null) applyInsets(root);
            };
            decorView.getViewTreeObserver().addOnGlobalLayoutListener(insetsLayoutListener);
            decorView.post(() -> {
                if (decorView != null) {
                    WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
                    if (root != null) applyInsets(root);
                }
            });
        }
        enableHighRefreshRate();
        dismissSourceNotification(getIntent());
        registerUserUnlockReceiver();
    }

    private void registerUserUnlockReceiver() {
        if (userUnlockReceiver != null) return;
        userUnlockReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || !Intent.ACTION_USER_PRESENT.equals(intent.getAction())) return;
                CampusCallPlugin.flushPersistedPendingIfAny(getApplicationContext());
            }
        };
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_USER_PRESENT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(userUnlockReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(userUnlockReceiver, filter);
            }
        } catch (Exception ignored) {
            userUnlockReceiver = null;
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && CampusCallPlugin.shouldEnterPipOnLeave()) {
            try {
                PictureInPictureParams params = CampusCallPlugin.buildPipParams(this);
                if (params != null) {
                    enterPictureInPictureMode(params);
                }
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        CampusCallPlugin.notifyPipModeChanged(isInPictureInPictureMode);
    }

    public static final String AUTH_PREFS = "campus_native_auth";

    public class CampusAuthBridge {
        @JavascriptInterface
        public void syncSession(String url, String anonKey, String accessToken, String refreshToken, String userId, String displayName) {
            if (url == null || !url.startsWith("https://")) return;
            SharedPreferences prefs = getApplicationContext().getSharedPreferences(AUTH_PREFS, Context.MODE_PRIVATE);
            String safeUserId = userId != null ? userId : "";
            String existingUserId = prefs.getString("user_id", "");
            boolean pendingNativeSync = prefs.getBoolean("needs_web_sync", false);
            // Preserve newer tokens refreshed natively in background for the SAME user until WebView acks them.
            if (pendingNativeSync && !safeUserId.isEmpty() && safeUserId.equals(existingUserId)) {
                if (displayName != null && !displayName.trim().isEmpty() && !"You".equals(displayName.trim())) {
                    prefs.edit().putString("display_name", displayName.trim()).apply();
                }
                return;
            }
            String safeName = (displayName != null && !displayName.trim().isEmpty()) ? displayName.trim() : "You";
            prefs.edit()
                .putString("url", url)
                .putString("anon_key", anonKey != null ? anonKey : "")
                .putString("access_token", accessToken != null ? accessToken : "")
                .putString("refresh_token", refreshToken != null ? refreshToken : "")
                .putString("user_id", safeUserId)
                .putString("display_name", safeName)
                .putBoolean("needs_web_sync", false)
                .apply();
        }

        @JavascriptInterface
        public void clearSession() {
            getApplicationContext().getSharedPreferences(AUTH_PREFS, Context.MODE_PRIVATE)
                .edit()
                .clear()
                .apply();
        }

        @JavascriptInterface
        public String consumeRefreshedTokens() {
            SharedPreferences prefs = getApplicationContext().getSharedPreferences(AUTH_PREFS, Context.MODE_PRIVATE);
            if (!prefs.getBoolean("needs_web_sync", false)) return "";
            String access = prefs.getString("access_token", "");
            String refresh = prefs.getString("refresh_token", "");
            if (access.isEmpty() || refresh.isEmpty()) return "";
            try {
                JSONObject obj = new JSONObject();
                obj.put("access_token", access);
                obj.put("refresh_token", refresh);
                return obj.toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void ackRefreshedTokens() {
            getApplicationContext().getSharedPreferences(AUTH_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putBoolean("needs_web_sync", false)
                .apply();
        }
    }

    public class CampusHapticBridge {
        private final View target;

        CampusHapticBridge(View target) {
            this.target = target;
        }

        private void fireHaptic(int flag) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                target.performHapticFeedback(flag);
            } else {
                //noinspection deprecation
                target.performHapticFeedback(flag, HapticFeedbackConstants.FLAG_IGNORE_GLOBAL_SETTING);
            }
        }

        @JavascriptInterface
        public void cue(String kind) {
            final String clean = kind != null ? kind : "tick";
            runOnUiThread(() -> {
                int flag;
                if ("confirm".equals(clean)) {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                            ? HapticFeedbackConstants.CONFIRM
                            : HapticFeedbackConstants.LONG_PRESS;
                } else if ("cancel".equals(clean) || "reject".equals(clean) || "error".equals(clean)) {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                            ? HapticFeedbackConstants.REJECT
                            : HapticFeedbackConstants.LONG_PRESS;
                } else if ("lock".equals(clean)) {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                            ? HapticFeedbackConstants.GESTURE_START
                            : HapticFeedbackConstants.CONTEXT_CLICK;
                } else {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                            ? HapticFeedbackConstants.SEGMENT_TICK
                            : HapticFeedbackConstants.CLOCK_TICK;
                }
                fireHaptic(flag);
            });
        }

        @JavascriptInterface
        public void tick(int strengthMs) {
            runOnUiThread(() -> {
                int flag;
                if (strengthMs >= 24) {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                            ? HapticFeedbackConstants.CONFIRM
                            : HapticFeedbackConstants.LONG_PRESS;
                } else if (strengthMs >= 14) {
                    flag = HapticFeedbackConstants.CONTEXT_CLICK;
                } else {
                    flag = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                            ? HapticFeedbackConstants.SEGMENT_TICK
                            : HapticFeedbackConstants.CLOCK_TICK;
                }
                fireHaptic(flag);
            });
        }
    }

    /** Zero-permission multi-sensor fusion (RotationVector compass + LinearAccel steps +
     *  Barometer pressure/elevation + Ambient Light + Proximity) for building/floor detection
     *  and instant 16Hz heading/stride responsiveness between 1Hz GNSS ticks. */
    public class CampusMotionBridge implements SensorEventListener {
        private final WebView web;
        private final SensorManager sensorManager;
        private final Sensor rotSensor;
        private final Sensor linAccelSensor;
        private final Sensor pressureSensor;
        private final Sensor lightSensor;
        private final Sensor proxSensor;
        private volatile boolean wantRunning = false;
        private volatile boolean registered = false;
        private float lastHeadingDeg = -1f;
        private float baseBaroAltM = Float.NaN;
        private float lastBaroAltM = Float.NaN;
        private float lastElevationDeltaM = 0f;
        private float lastLightLux = -1f;
        private boolean inPocket = false;
        private long lastDispatchMs = 0L;
        private long lastStepMs = 0L;
        private float smoothAccel = 0f;
        private int stepCount = 0;
        private final float[] rotMatrix = new float[9];
        private final float[] orientation = new float[3];

        CampusMotionBridge(WebView web) {
            this.web = web;
            this.sensorManager = (SensorManager) getApplicationContext().getSystemService(Context.SENSOR_SERVICE);
            this.rotSensor = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR) : null;
            this.linAccelSensor = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION) : null;
            this.pressureSensor = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_PRESSURE) : null;
            this.lightSensor = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_LIGHT) : null;
            this.proxSensor = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_PROXIMITY) : null;
        }

        @JavascriptInterface
        public boolean isSupported() {
            return rotSensor != null || linAccelSensor != null || pressureSensor != null;
        }

        @JavascriptInterface
        public void start() {
            wantRunning = true;
            baseBaroAltM = Float.NaN;
            lastElevationDeltaM = 0f;
            runOnUiThread(this::registerListeners);
        }

        @JavascriptInterface
        public void stop() {
            wantRunning = false;
            runOnUiThread(this::unregisterListeners);
        }

        void resumeIfNeeded() {
            if (wantRunning) registerListeners();
        }

        void pauseSensors() {
            unregisterListeners();
        }

        private void registerListeners() {
            if (registered || sensorManager == null) return;
            registered = true;
            if (rotSensor != null) sensorManager.registerListener(this, rotSensor, SensorManager.SENSOR_DELAY_GAME);
            if (linAccelSensor != null) sensorManager.registerListener(this, linAccelSensor, SensorManager.SENSOR_DELAY_GAME);
            if (pressureSensor != null) sensorManager.registerListener(this, pressureSensor, SensorManager.SENSOR_DELAY_NORMAL);
            if (lightSensor != null) sensorManager.registerListener(this, lightSensor, SensorManager.SENSOR_DELAY_NORMAL);
            if (proxSensor != null) sensorManager.registerListener(this, proxSensor, SensorManager.SENSOR_DELAY_NORMAL);
        }

        private void unregisterListeners() {
            if (!registered || sensorManager == null) return;
            sensorManager.unregisterListener(this);
            registered = false;
        }

        @Override
        public void onSensorChanged(SensorEvent event) {
            if (!registered || event == null) return;
            long now = System.currentTimeMillis();
            boolean stepTriggered = false;
            int type = event.sensor.getType();

            if (type == Sensor.TYPE_ROTATION_VECTOR) {
                SensorManager.getRotationMatrixFromVector(rotMatrix, event.values);
                SensorManager.getOrientation(rotMatrix, orientation);
                float deg = (float) Math.toDegrees(orientation[0]);
                if (deg < 0f) deg += 360f;
                if (lastHeadingDeg < 0f) {
                    lastHeadingDeg = deg;
                } else {
                    float diff = ((deg - lastHeadingDeg + 540f) % 360f) - 180f;
                    lastHeadingDeg = (lastHeadingDeg + 0.35f * diff + 360f) % 360f;
                }
            } else if (type == Sensor.TYPE_LINEAR_ACCELERATION) {
                float mag = (float) Math.sqrt(
                    event.values[0] * event.values[0]
                    + event.values[1] * event.values[1]
                    + event.values[2] * event.values[2]
                );
                smoothAccel = 0.72f * smoothAccel + 0.28f * mag;
                if (smoothAccel > 2.25f && (now - lastStepMs) >= 340L) {
                    lastStepMs = now;
                    stepCount += 1;
                    stepTriggered = true;
                }
            } else if (type == Sensor.TYPE_PRESSURE) {
                float alt = SensorManager.getAltitude(SensorManager.PRESSURE_STANDARD_ATMOSPHERE, event.values[0]);
                if (Float.isFinite(alt)) {
                    if (Float.isNaN(baseBaroAltM)) {
                        baseBaroAltM = alt;
                        lastBaroAltM = alt;
                    } else {
                        lastBaroAltM = 0.8f * lastBaroAltM + 0.2f * alt;
                    }
                    lastElevationDeltaM = lastBaroAltM - baseBaroAltM;
                }
            } else if (type == Sensor.TYPE_LIGHT) {
                lastLightLux = event.values[0];
            } else if (type == Sensor.TYPE_PROXIMITY) {
                float maxRange = proxSensor != null ? proxSensor.getMaximumRange() : 5f;
                inPocket = event.values[0] < Math.min(2.5f, maxRange);
            }

            if (stepTriggered || (now - lastDispatchMs) >= 65L) {
                lastDispatchMs = now;
                final float h = lastHeadingDeg;
                final int sc = stepCount;
                final boolean st = stepTriggered;
                final String baroStr = Float.isNaN(lastBaroAltM) ? "null" : String.format(java.util.Locale.US, "%.1f", lastBaroAltM);
                final String elevStr = String.format(java.util.Locale.US, "%.1f", lastElevationDeltaM);
                final String luxStr = lastLightLux >= 0f ? String.valueOf(Math.round(lastLightLux)) : "null";
                final boolean pocketFlag = inPocket;
                web.post(() -> web.evaluateJavascript(
                    "try{window.dispatchEvent(new CustomEvent('campus:imu',{detail:{headingDeg:"
                        + (h >= 0f ? Math.round(h) : "null")
                        + ",stepCount:" + sc
                        + ",step:" + (st ? "true" : "false")
                        + ",baroAltitudeM:" + baroStr
                        + ",elevationDeltaM:" + elevStr
                        + ",lightLux:" + luxStr
                        + ",inPocket:" + (pocketFlag ? "true" : "false")
                        + ",ts:" + now + "}}));}catch(e){}",
                    null
                ));
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    }

    /** Direct hybrid Android location bridge:
     *  1) Play Services FusedLocationProviderClient (PRIORITY_HIGH_ACCURACY + waitForAccurateLocation)
     *  2) Direct LocationManager.GPS_PROVIDER + GnssStatus.Callback (true satellite counts, C/N0, L5)
     *  3) Explicit Android 12+ Fine vs Coarse permission inspection + monotonic elapsedRealtimeNanos age
     *  4) Optional match-only Foreground Service lifecycle so screen-lock keeps GNSS lock alive. */
    public class CampusGpsBridge {
        private static final int REQ_LOCATION_PERMISSIONS = 7401;
        private final WebView web;
        private final LocationManager locationManager;
        private final FusedLocationProviderClient fusedClient;
        private final Handler mainHandler = new Handler(Looper.getMainLooper());
        private final java.util.concurrent.atomic.AtomicInteger subscriberCount = new java.util.concurrent.atomic.AtomicInteger(0);
        private volatile boolean registered = false;
        private volatile boolean matchForegroundWanted = false;
        private volatile int usedSatellites = 0;
        private volatile int totalSatellites = 0;
        private volatile float avgCn0DbHz = 0f;
        private volatile boolean hasL5Band = false;
        private volatile long lastDirectGpsElapsedMs = 0L;
        private volatile long lastGnssEmitMs = 0L;
        private CancellationSignal singleGpsCancel = null;

        private final GnssStatus.Callback gnssCallback = new GnssStatus.Callback() {
            @Override
            public void onSatelliteStatusChanged(@NonNull GnssStatus status) {
                int total = status.getSatelliteCount();
                int used = 0;
                float cn0Sum = 0f;
                int cn0Count = 0;
                boolean l5 = false;
                for (int i = 0; i < total; i++) {
                    if (status.usedInFix(i)) used++;
                    float cn0 = status.getCn0DbHz(i);
                    if (cn0 > 0f) {
                        cn0Sum += cn0;
                        cn0Count++;
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                            && status.hasCarrierFrequencyHz(i)) {
                        float freqMHz = status.getCarrierFrequencyHz(i) / 1_000_000f;
                        if (freqMHz >= 1164f && freqMHz <= 1190f) {
                            l5 = true;
                        }
                    }
                }
                totalSatellites = total;
                usedSatellites = used;
                avgCn0DbHz = cn0Count > 0 ? (cn0Sum / cn0Count) : 0f;
                hasL5Band = l5;
                long now = SystemClock.elapsedRealtime();
                if ((now - lastGnssEmitMs) >= 1200L) {
                    lastGnssEmitMs = now;
                    dispatchPermissionAndGnssEvent("campus:gnss-status");
                }
            }
        };

        private final LocationListener gpsListener = location -> emitLocation(location, "GNSS_GPS", "gps");

        private final LocationListener fallbackNetworkListener = location -> {
            if (location == null) return;
            long nowElapsedMs = SystemClock.elapsedRealtime();
            // Never let fallback cell/Wi-Fi overwrite active direct satellite GPS
            if (lastDirectGpsElapsedMs > 0L && (nowElapsedMs - lastDirectGpsElapsedMs) < 10_000L) {
                return;
            }
            emitLocation(location, "NETWORK", "network");
        };

        private final LocationCallback fusedCallback = new LocationCallback() {
            @Override
            public void onLocationResult(@NonNull LocationResult result) {
                Location loc = result.getLastLocation();
                if (loc == null) return;
                String nativeProv = loc.getProvider() != null ? loc.getProvider().toLowerCase(java.util.Locale.US) : "fused";
                boolean coarseOnly = !hasFinePermission();
                String source = coarseOnly || "network".equals(nativeProv) ? "NETWORK" : "FUSED";
                emitLocation(loc, source, nativeProv);
            }
        };

        CampusGpsBridge(WebView web) {
            this.web = web;
            this.locationManager = (LocationManager) getApplicationContext().getSystemService(Context.LOCATION_SERVICE);
            this.fusedClient = LocationServices.getFusedLocationProviderClient(MainActivity.this);
        }

        private boolean hasFinePermission() {
            return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
        }

        private boolean hasCoarsePermission() {
            return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_COARSE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
        }

        private boolean isPlayServicesAvailable() {
            try {
                return GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(MainActivity.this)
                        == ConnectionResult.SUCCESS;
            } catch (Exception ignored) {
                return false;
            }
        }

        boolean shouldKeepRunningInBackground() {
            return subscriberCount.get() > 0 && matchForegroundWanted && hasFinePermission()
                    && CampusLocationForegroundService.isRunning();
        }

        @JavascriptInterface
        public int getSubscriberCount() {
            return Math.max(0, subscriberCount.get());
        }

        @JavascriptInterface
        public boolean isSupported() {
            return locationManager != null || fusedClient != null;
        }

        @JavascriptInterface
        public String getPermissionStatusJson() {
            try {
                boolean fine = hasFinePermission();
                boolean coarse = hasCoarsePermission();
                String precision = fine ? "precise" : (coarse ? "approximate" : "none");
                boolean locEnabled = locationManager != null && LocationManagerCompat.isLocationEnabled(locationManager);
                boolean gpsEnabled = locationManager != null && locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER);
                boolean netEnabled = locationManager != null && locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
                JSONObject obj = new JSONObject();
                obj.put("supported", isSupported());
                obj.put("fineGranted", fine);
                obj.put("coarseGranted", coarse);
                obj.put("precisionLevel", precision);
                obj.put("locationEnabled", locEnabled);
                obj.put("gpsProviderEnabled", gpsEnabled);
                obj.put("networkProviderEnabled", netEnabled);
                obj.put("playServicesAvailable", isPlayServicesAvailable());
                obj.put("foregroundServiceRunning", CampusLocationForegroundService.isRunning());
                obj.put("usedSatellites", usedSatellites);
                obj.put("totalSatellites", totalSatellites);
                obj.put("avgCn0DbHz", Math.round(avgCn0DbHz * 10.0) / 10.0);
                obj.put("hasL5", hasL5Band);
                return obj.toString();
            } catch (Exception e) {
                return "{\"supported\":false,\"fineGranted\":false,\"coarseGranted\":false,\"precisionLevel\":\"none\"}";
            }
        }

        @JavascriptInterface
        public void requestLocationPermissions() {
            runOnUiThread(() -> ActivityCompat.requestPermissions(
                    MainActivity.this,
                    new String[]{
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                    },
                    REQ_LOCATION_PERMISSIONS
            ));
        }

        @JavascriptInterface
        public void openAppSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                    intent.setData(Uri.fromParts("package", getPackageName(), null));
                    startActivity(intent);
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public void openLocationSettings() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS));
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public void start() {
            subscriberCount.incrementAndGet();
            runOnUiThread(this::registerProviders);
        }

        @JavascriptInterface
        public void stop() {
            int remaining = subscriberCount.decrementAndGet();
            if (remaining > 0) {
                return;
            }
            subscriberCount.set(0);
            matchForegroundWanted = false;
            runOnUiThread(() -> {
                unregisterProviders();
                CampusLocationForegroundService.stopForMatch(MainActivity.this);
            });
        }

        void forceStopAll() {
            subscriberCount.set(0);
            matchForegroundWanted = false;
            runOnUiThread(() -> {
                unregisterProviders();
                CampusLocationForegroundService.stopForMatch(MainActivity.this);
            });
        }

        @JavascriptInterface
        public void startMatchForegroundService(String label) {
            matchForegroundWanted = true;
            runOnUiThread(() -> {
                if (hasFinePermission()) {
                    CampusLocationForegroundService.startForMatch(MainActivity.this, label);
                }
            });
        }

        @JavascriptInterface
        public void stopMatchForegroundService() {
            matchForegroundWanted = false;
            runOnUiThread(() -> CampusLocationForegroundService.stopForMatch(MainActivity.this));
        }

        @JavascriptInterface
        @SuppressLint("MissingPermission")
        public void requestSingleHighAccuracyFix() {
            runOnUiThread(() -> {
                if (!hasFinePermission() && !hasCoarsePermission()) return;
                boolean fine = hasFinePermission();
                if (isPlayServicesAvailable() && fusedClient != null) {
                    try {
                        CurrentLocationRequest req = new CurrentLocationRequest.Builder()
                                .setPriority(fine ? Priority.PRIORITY_HIGH_ACCURACY : Priority.PRIORITY_BALANCED_POWER_ACCURACY)
                                .setGranularity(fine ? Granularity.GRANULARITY_FINE : Granularity.GRANULARITY_COARSE)
                                .setMaxUpdateAgeMillis(2000L)
                                .setDurationMillis(7000L)
                                .build();
                        fusedClient.getCurrentLocation(req, null)
                                .addOnSuccessListener(MainActivity.this, loc -> {
                                    if (loc != null) {
                                        String prov = loc.getProvider() != null ? loc.getProvider() : "fused";
                                        emitLocation(loc, fine ? "FUSED" : "NETWORK", prov);
                                    }
                                });
                    } catch (Exception ignored) {
                    }
                }
                if (fine && locationManager != null && locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    try {
                        if (singleGpsCancel != null) singleGpsCancel.cancel();
                        singleGpsCancel = new CancellationSignal();
                        LocationManagerCompat.getCurrentLocation(
                                locationManager,
                                LocationManager.GPS_PROVIDER,
                                singleGpsCancel,
                                ContextCompat.getMainExecutor(MainActivity.this),
                                loc -> {
                                    if (loc != null) emitLocation(loc, "GNSS_GPS", "gps");
                                }
                        );
                    } catch (Exception ignored) {
                    }
                }
            });
        }

        void handlePermissionResult(int requestCode) {
            if (requestCode != REQ_LOCATION_PERMISSIONS) return;
            if (subscriberCount.get() > 0) {
                unregisterProviders();
                registerProviders();
            }
            dispatchPermissionAndGnssEvent("campus:gps-permission");
        }

        void resumeIfNeeded() {
            dispatchPermissionAndGnssEvent("campus:gps-permission");
            if (subscriberCount.get() > 0) registerProviders();
        }

        void pauseGps() {
            if (shouldKeepRunningInBackground()) return;
            unregisterProviders();
        }

        @SuppressLint("MissingPermission")
        private void registerProviders() {
            if (registered) return;
            boolean fine = hasFinePermission();
            boolean coarse = hasCoarsePermission();
            if (!fine && !coarse) return;

            registered = true;
            boolean playOk = isPlayServicesAvailable();

            if (playOk && fusedClient != null) {
                try {
                    LocationRequest req = new LocationRequest.Builder(
                            fine ? Priority.PRIORITY_HIGH_ACCURACY : Priority.PRIORITY_BALANCED_POWER_ACCURACY,
                            1000L
                    )
                            .setMinUpdateIntervalMillis(500L)
                            .setMaxUpdateDelayMillis(0L)
                            .setWaitForAccurateLocation(fine)
                            .setGranularity(fine ? Granularity.GRANULARITY_FINE : Granularity.GRANULARITY_COARSE)
                            .build();
                    fusedClient.requestLocationUpdates(req, fusedCallback, Looper.getMainLooper());
                } catch (Exception ignored) {
                }
            }

            if (fine && locationManager != null) {
                try {
                    locationManager.registerGnssStatusCallback(gnssCallback, mainHandler);
                } catch (Exception ignored) {
                }
                try {
                    if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                        locationManager.requestLocationUpdates(
                                LocationManager.GPS_PROVIDER, 900L, 0f, gpsListener, Looper.getMainLooper()
                        );
                    }
                } catch (Exception ignored) {
                }
            }

            // Fallback to LocationManager.NETWORK_PROVIDER ONLY if Play Services is missing
            if (!playOk && locationManager != null) {
                try {
                    if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                        locationManager.requestLocationUpdates(
                                LocationManager.NETWORK_PROVIDER, 2500L, 2f, fallbackNetworkListener, Looper.getMainLooper()
                        );
                    }
                } catch (Exception ignored) {
                }
            }
        }

        private void unregisterProviders() {
            if (!registered) return;
            registered = false;
            if (singleGpsCancel != null) {
                try { singleGpsCancel.cancel(); } catch (Exception ignored) {}
                singleGpsCancel = null;
            }
            if (fusedClient != null) {
                try { fusedClient.removeLocationUpdates(fusedCallback); } catch (Exception ignored) {}
            }
            if (locationManager != null) {
                try { locationManager.unregisterGnssStatusCallback(gnssCallback); } catch (Exception ignored) {}
                try { locationManager.removeUpdates(gpsListener); } catch (Exception ignored) {}
                try { locationManager.removeUpdates(fallbackNetworkListener); } catch (Exception ignored) {}
            }
        }

        private void dispatchPermissionAndGnssEvent(String eventName) {
            final String payload = getPermissionStatusJson();
            web.post(() -> web.evaluateJavascript(
                    "try{window.dispatchEvent(new CustomEvent('" + eventName + "',{detail:" + payload + "}));}catch(e){}",
                    null
            ));
        }

        private void emitLocation(Location loc, String sourceTag, String nativeProvider) {
            if (loc == null) return;
            final double lat = loc.getLatitude();
            final double lng = loc.getLongitude();
            if (!Double.isFinite(lat) || !Double.isFinite(lng) || (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
                return;
            }
            final long nowElapsedNanos = SystemClock.elapsedRealtimeNanos();
            final long fixElapsedNanos = loc.getElapsedRealtimeNanos();
            final long elapsedRealtimeMs = fixElapsedNanos > 0L ? (fixElapsedNanos / 1_000_000L) : 0L;
            final long ageMs = fixElapsedNanos > 0L
                    ? Math.max(0L, (nowElapsedNanos - fixElapsedNanos) / 1_000_000L)
                    : Math.max(0L, System.currentTimeMillis() - (loc.getTime() > 0L ? loc.getTime() : System.currentTimeMillis()));

            if ("GNSS_GPS".equals(sourceTag)) {
                lastDirectGpsElapsedMs = SystemClock.elapsedRealtime();
            }

            final boolean isMock;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                isMock = loc.isMock();
            } else {
                isMock = loc.isFromMockProvider();
            }

            final boolean coarseOnly = !hasFinePermission();
            final String accStr = loc.hasAccuracy()
                    ? String.format(java.util.Locale.US, "%.1f", loc.getAccuracy())
                    : "null";
            final String altStr = loc.hasAltitude()
                    ? String.format(java.util.Locale.US, "%.1f", loc.getAltitude())
                    : "null";
            final String vAccStr = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                    ? String.format(java.util.Locale.US, "%.1f", loc.getVerticalAccuracyMeters())
                    : "null";
            final String speedStr = loc.hasSpeed()
                    ? String.format(java.util.Locale.US, "%.2f", loc.getSpeed())
                    : "null";
            final String sAccStr = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasSpeedAccuracy())
                    ? String.format(java.util.Locale.US, "%.2f", loc.getSpeedAccuracyMetersPerSecond())
                    : "null";
            final String bearingStr = loc.hasBearing()
                    ? String.format(java.util.Locale.US, "%.1f", loc.getBearing())
                    : "null";
            final String bAccStr = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasBearingAccuracy())
                    ? String.format(java.util.Locale.US, "%.1f", loc.getBearingAccuracyDegrees())
                    : "null";

            final long deviceTs = loc.getTime() > 0L ? loc.getTime() : System.currentTimeMillis();
            final long receivedAt = System.currentTimeMillis();
            final boolean isDirectGnss = "GNSS_GPS".equals(sourceTag);
            // Strictly attach satellite telemetry ONLY to direct hardware GNSS_GPS fixes;
            // FUSED / NETWORK emissions never inherit satellite counts or mask Wi-Fi/cell estimates.
            final String uSatsStr = isDirectGnss ? String.valueOf(usedSatellites) : "null";
            final String tSatsStr = isDirectGnss ? String.valueOf(totalSatellites) : "null";
            final String cn0Str = isDirectGnss
                    ? String.format(java.util.Locale.US, "%.1f", avgCn0DbHz)
                    : "null";
            final String l5Str = isDirectGnss ? String.valueOf(hasL5Band) : "null";

            web.post(() -> web.evaluateJavascript(
                    "try{window.dispatchEvent(new CustomEvent('campus:native-gps',{detail:{"
                            + "lat:" + lat
                            + ",lng:" + lng
                            + ",accuracyM:" + accStr
                            + ",altitudeM:" + altStr
                            + ",verticalAccuracyM:" + vAccStr
                            + ",speedMps:" + speedStr
                            + ",speedAccuracyMps:" + sAccStr
                            + ",headingDeg:" + bearingStr
                            + ",bearingAccuracyDeg:" + bAccStr
                            + ",provider:" + JSONObject.quote(nativeProvider)
                            + ",source:" + JSONObject.quote(sourceTag)
                            + ",usedSatellites:" + uSatsStr
                            + ",totalSatellites:" + tSatsStr
                            + ",avgCn0DbHz:" + cn0Str
                            + ",hasL5:" + l5Str
                            + ",isMock:" + isMock
                            + ",coarseOnly:" + coarseOnly
                            + ",timestamp:" + deviceTs
                            + ",elapsedRealtimeMs:" + elapsedRealtimeMs
                            + ",ageMs:" + ageMs
                            + ",receivedAt:" + receivedAt
                            + "}}));}catch(e){}",
                    null
            ));
        }
    }

    public static class CampusVideoCacheBridge {
        private final CampusVideoCacheManager manager;

        CampusVideoCacheBridge(CampusVideoCacheManager manager) {
            this.manager = manager;
        }

        @JavascriptInterface
        public String register(String signedUrl, String canonicalKey) {
            String proxied = manager.registerStream(signedUrl, canonicalKey);
            return proxied != null ? proxied : "";
        }

        @JavascriptInterface
        public void prewarm(String signedUrl, String canonicalKey, int maxBytes) {
            manager.prewarm(signedUrl, canonicalKey, maxBytes);
        }

        @JavascriptInterface
        public void clear() {
            manager.clearSession();
        }
    }

    public class SecureScreenBridge {
        @JavascriptInterface
        public void setSecure(final boolean secure) {
            runOnUiThread(() -> {
                if (secure) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
                }
            });
        }
    }

    private void applyInsets(WindowInsetsCompat insets) {
        // statusBars + navigationBars + displayCutout: per side this is the
        // max of the three — exactly the chrome-free zone the CSS reserves.
        // IME is deliberately excluded: the keyboard resizes the viewport
        // (interactive-widget=resizes-content) and must not pad the shell.
        Insets measured = insets.getInsets(
                WindowInsetsCompat.Type.statusBars()
                        | WindowInsetsCompat.Type.navigationBars()
                        | WindowInsetsCompat.Type.displayCutout());
        // Convert physical px → CSS dp BEFORE comparing against stored dp values.
        float density = getResources().getDisplayMetrics().density;
        if (density <= 0) density = 1f;
        int topDp = Math.round(measured.top / density);
        int bottomDp = Math.round(measured.bottom / density);
        int leftDp = Math.round(measured.left / density);
        int rightDp = Math.round(measured.right / density);
        if (topDp == insetTop && bottomDp == insetBottom
                && leftDp == insetLeft && rightDp == insetRight) {
            return;
        }
        insetTop = topDp;
        insetBottom = bottomDp;
        insetLeft = leftDp;
        insetRight = rightDp;
        pushInsets();
    }

    private void pushInsets() {
        Bridge bridge = getBridge();
        if (bridge == null) return;
        WebView web = bridge.getWebView();
        if (web == null) return;
        final int top = insetTop, bottom = insetBottom, left = insetLeft, right = insetRight;
        web.post(() -> web.evaluateJavascript(
                "try{var d=document.documentElement;"
                        + "d.style.setProperty('--native-inset-top','" + top + "px');"
                        + "d.style.setProperty('--native-inset-bottom','" + bottom + "px');"
                        + "d.style.setProperty('--native-inset-left','" + left + "px');"
                        + "d.style.setProperty('--native-inset-right','" + right + "px');"
                        + "}catch(e){}",
                null));
    }

    /**
     * Request the display's maximum supported refresh rate (90Hz/120Hz) at the
     * current physical resolution so Chromium WebView vsyncs at 120fps on ProMotion/LTPO panels.
     */
    private void enableHighRefreshRate() {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
            Display display = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
                    ? getDisplay()
                    : getWindowManager().getDefaultDisplay();
            if (display == null) return;
            Display.Mode current = display.getMode();
            Display.Mode[] modes = display.getSupportedModes();
            if (current == null || modes == null || modes.length == 0) return;

            Display.Mode best = current;
            float bestRate = current.getRefreshRate();
            for (Display.Mode m : modes) {
                if (m.getPhysicalWidth() == current.getPhysicalWidth()
                        && m.getPhysicalHeight() == current.getPhysicalHeight()
                        && m.getRefreshRate() > bestRate + 0.5f) {
                    best = m;
                    bestRate = m.getRefreshRate();
                }
            }
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            if (lp.preferredDisplayModeId != best.getModeId() || lp.preferredRefreshRate != bestRate) {
                lp.preferredDisplayModeId = best.getModeId();
                lp.preferredRefreshRate = bestRate;
                getWindow().setAttributes(lp);
            }
        } catch (Throwable ignored) {}
    }

    @Override
    public void onResume() {
        super.onResume();
        enableHighRefreshRate();
        CampusMessagingService.setAppVisible(true);
        CampusCallPlugin.flushPersistedPendingIfAny(getApplicationContext());
        if (motionBridge != null) motionBridge.resumeIfNeeded();
        if (gpsBridge != null) gpsBridge.resumeIfNeeded();
        if (updateBridge != null) updateBridge.onResume();
    }

    @Override
    public void onPause() {
        super.onPause();
        CampusMessagingService.setAppVisible(false);
        boolean keepAlive = gpsBridge != null && gpsBridge.shouldKeepRunningInBackground();
        if (!keepAlive && motionBridge != null) motionBridge.pauseSensors();
        if (gpsBridge != null) gpsBridge.pauseGps();
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode,
            @NonNull String[] permissions,
            @NonNull int[] grantResults
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (gpsBridge != null) {
            gpsBridge.handlePermissionResult(requestCode);
        }
    }

    @Override
    public void onDestroy() {
        if (motionBridge != null) {
            motionBridge.stop();
            motionBridge = null;
        }
        if (gpsBridge != null) {
            gpsBridge.forceStopAll();
            gpsBridge = null;
        }
        if (videoCacheManager != null) {
            videoCacheManager.shutdown();
            videoCacheManager = null;
        }
        if (updateBridge != null) {
            updateBridge.shutdown();
            updateBridge = null;
        }
        if (userUnlockReceiver != null) {
            try {
                unregisterReceiver(userUnlockReceiver);
            } catch (Exception ignored) {
            }
            userUnlockReceiver = null;
        }
        CampusLocationForegroundService.stopForMatch(this);
        if (decorView != null && insetsLayoutListener != null) {
            ViewTreeObserver vto = decorView.getViewTreeObserver();
            if (vto.isAlive()) vto.removeOnGlobalLayoutListener(insetsLayoutListener);
            insetsLayoutListener = null;
            decorView = null;
        }
        if (activeWebView == ownWebView) activeWebView = null;
        ownWebView = null;
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        applyCallWakeIfNeeded(intent);
        dismissSourceNotification(intent);
        CampusCallPlugin.captureCallIntent(intent);
    }

    private void applyCallWakeIfNeeded(Intent intent) {
        if (intent == null) return;
        if (!CampusCallPlugin.ACTION_CALL_OPEN.equals(intent.getAction())) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            }
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } catch (Exception ignored) {
        }
    }

    private void dismissSourceNotification(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null) return;
        String resolvedTag = data.getQueryParameter("tag");
        if (resolvedTag == null || resolvedTag.isEmpty()) resolvedTag = "campus";
        NotificationManagerCompat nm = NotificationManagerCompat.from(this);
        if ("chat".equalsIgnoreCase(data.getHost())) {
            String chatPath = data.getPath();
            if (chatPath != null && chatPath.length() > 1) {
                String chatId = chatPath.substring(1);
                CampusMessagingService.clearChatHistory(chatId);
                try {
                    nm.cancel(resolvedTag, ("chat:" + chatId).hashCode());
                } catch (Exception ignored) {
                }
            }
        }
        String nid = data.getQueryParameter("nid");
        try {
            int fallbackId = (nid != null && !nid.isEmpty()) ? nid.hashCode() : resolvedTag.hashCode();
            nm.cancel(resolvedTag, fallbackId);
        } catch (Exception ignored) {
        }
    }
}
