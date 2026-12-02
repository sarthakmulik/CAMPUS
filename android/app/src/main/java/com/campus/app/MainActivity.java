package com.campus.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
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
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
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
    private CampusMotionBridge motionBridge = null;
    private CampusGpsBridge gpsBridge = null;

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
        registerPlugin(CampusCameraPlugin.class);
        super.onCreate(savedInstanceState);
        Bridge bridge = getBridge();
        if (bridge != null) {
            WebView web = bridge.getWebView();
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
        dismissSourceNotification(getIntent());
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

        @JavascriptInterface
        public void tick(int strengthMs) {
            runOnUiThread(() -> {
                int flag = strengthMs >= 24
                    ? (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? HapticFeedbackConstants.CONFIRM
                        : HapticFeedbackConstants.LONG_PRESS)
                    : (strengthMs >= 14
                        ? HapticFeedbackConstants.CONTEXT_CLICK
                        : HapticFeedbackConstants.CLOCK_TICK);
                target.performHapticFeedback(flag, HapticFeedbackConstants.FLAG_IGNORE_GLOBAL_SETTING);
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

    /** Direct hardware LocationManager bridge (GPS_PROVIDER satellites + GnssStatus SNR +
     *  cold-start FUSED/NETWORK tagger) so real GNSS never gets masked by 500m cell-tower fixes. */
    public class CampusGpsBridge {
        private final WebView web;
        private final LocationManager locationManager;
        private final Handler mainHandler = new Handler(Looper.getMainLooper());
        private volatile boolean wantRunning = false;
        private volatile boolean registered = false;
        private volatile int usedSatellites = 0;
        private volatile int totalSatellites = 0;
        private volatile float avgCn0DbHz = 0f;
        private volatile long lastDirectGpsMs = 0L;

        private final GnssStatus.Callback gnssCallback = new GnssStatus.Callback() {
            @Override
            public void onSatelliteStatusChanged(GnssStatus status) {
                int total = status.getSatelliteCount();
                int used = 0;
                float cn0Sum = 0f;
                int cn0Count = 0;
                for (int i = 0; i < total; i++) {
                    if (status.usedInFix(i)) used++;
                    float cn0 = status.getCn0DbHz(i);
                    if (cn0 > 0f) {
                        cn0Sum += cn0;
                        cn0Count++;
                    }
                }
                totalSatellites = total;
                usedSatellites = used;
                avgCn0DbHz = cn0Count > 0 ? (cn0Sum / cn0Count) : 0f;
            }
        };

        private final LocationListener gpsListener = location -> emitLocation(location, "gps");
        private final LocationListener auxListener = location -> {
            long now = System.currentTimeMillis();
            // Never let coarse network/cell triangulation override active satellite GPS
            if ((now - lastDirectGpsMs) < 12000L && location.getAccuracy() > 25f) return;
            String prov = location.getProvider() != null ? location.getProvider() : "fused";
            emitLocation(location, "network".equals(prov) ? "network" : "fused");
        };

        CampusGpsBridge(WebView web) {
            this.web = web;
            this.locationManager = (LocationManager) getApplicationContext().getSystemService(Context.LOCATION_SERVICE);
        }

        @JavascriptInterface
        public boolean isSupported() {
            return locationManager != null;
        }

        @JavascriptInterface
        public void start() {
            wantRunning = true;
            runOnUiThread(this::registerProviders);
        }

        @JavascriptInterface
        public void stop() {
            wantRunning = false;
            runOnUiThread(this::unregisterProviders);
        }

        void resumeIfNeeded() {
            if (wantRunning) registerProviders();
        }

        void pauseGps() {
            unregisterProviders();
        }

        @SuppressLint("MissingPermission")
        private void registerProviders() {
            if (registered || locationManager == null) return;
            if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_FINE_LOCATION)
                    != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            registered = true;
            try {
                locationManager.registerGnssStatusCallback(gnssCallback, mainHandler);
            } catch (Exception ignored) {}
            try {
                if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER, 500L, 0f, gpsListener, Looper.getMainLooper()
                    );
                }
            } catch (Exception ignored) {}
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        && locationManager.hasProvider(LocationManager.FUSED_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.FUSED_PROVIDER, 1000L, 0f, auxListener, Looper.getMainLooper()
                    );
                } else if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER, 2500L, 2f, auxListener, Looper.getMainLooper()
                    );
                }
            } catch (Exception ignored) {}
        }

        private void unregisterProviders() {
            if (!registered || locationManager == null) return;
            registered = false;
            try { locationManager.unregisterGnssStatusCallback(gnssCallback); } catch (Exception ignored) {}
            try { locationManager.removeUpdates(gpsListener); } catch (Exception ignored) {}
            try { locationManager.removeUpdates(auxListener); } catch (Exception ignored) {}
        }

        private void emitLocation(Location loc, String providerTag) {
            if (loc == null) return;
            if ("gps".equals(providerTag)) {
                lastDirectGpsMs = System.currentTimeMillis();
            }
            final double lat = loc.getLatitude();
            final double lng = loc.getLongitude();
            final float acc = loc.hasAccuracy() ? loc.getAccuracy() : 25f;
            final String altStr = loc.hasAltitude() ? String.format(java.util.Locale.US, "%.1f", loc.getAltitude()) : "null";
            final String vAccStr = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                ? String.format(java.util.Locale.US, "%.1f", loc.getVerticalAccuracyMeters()) : "null";
            final String speedStr = loc.hasSpeed() ? String.format(java.util.Locale.US, "%.2f", loc.getSpeed()) : "null";
            final String bearingStr = loc.hasBearing() ? String.format(java.util.Locale.US, "%.1f", loc.getBearing()) : "null";
            final long ts = loc.getTime() > 0L ? loc.getTime() : System.currentTimeMillis();
            final int uSats = usedSatellites;
            final int tSats = totalSatellites;
            final String cn0Str = String.format(java.util.Locale.US, "%.1f", avgCn0DbHz);

            web.post(() -> web.evaluateJavascript(
                "try{window.dispatchEvent(new CustomEvent('campus:native-gps',{detail:{"
                    + "lat:" + lat
                    + ",lng:" + lng
                    + ",accuracyM:" + acc
                    + ",altitudeM:" + altStr
                    + ",verticalAccuracyM:" + vAccStr
                    + ",speedMps:" + speedStr
                    + ",headingDeg:" + bearingStr
                    + ",provider:'" + providerTag + "'"
                    + ",usedSatellites:" + uSats
                    + ",totalSatellites:" + tSats
                    + ",avgCn0DbHz:" + cn0Str
                    + ",timestamp:" + ts
                    + "}}));}catch(e){}",
                null
            ));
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

    @Override
    public void onResume() {
        super.onResume();
        CampusMessagingService.setAppVisible(true);
        if (motionBridge != null) motionBridge.resumeIfNeeded();
        if (gpsBridge != null) gpsBridge.resumeIfNeeded();
    }

    @Override
    public void onPause() {
        super.onPause();
        CampusMessagingService.setAppVisible(false);
        if (motionBridge != null) motionBridge.pauseSensors();
        if (gpsBridge != null) gpsBridge.pauseGps();
    }

    @Override
    public void onDestroy() {
        if (motionBridge != null) {
            motionBridge.stop();
            motionBridge = null;
        }
        if (gpsBridge != null) {
            gpsBridge.stop();
            gpsBridge = null;
        }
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
        dismissSourceNotification(intent);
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
