package com.campus.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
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

    /** Zero-permission IMU sensor fusion (gyro + magnetometer rotation vector & linear accel step peaks)
     *  so Live Manhunt rotates heading at ~15-30Hz and projects strides instantly between 1Hz GNSS fixes. */
    public class CampusMotionBridge implements SensorEventListener {
        private final WebView web;
        private final SensorManager sensorManager;
        private final Sensor rotSensor;
        private final Sensor linAccelSensor;
        private volatile boolean wantRunning = false;
        private volatile boolean registered = false;
        private float lastHeadingDeg = -1f;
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
        }

        @JavascriptInterface
        public boolean isSupported() {
            return rotSensor != null || linAccelSensor != null;
        }

        @JavascriptInterface
        public void start() {
            wantRunning = true;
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
            if (rotSensor != null) {
                sensorManager.registerListener(this, rotSensor, SensorManager.SENSOR_DELAY_GAME);
            }
            if (linAccelSensor != null) {
                sensorManager.registerListener(this, linAccelSensor, SensorManager.SENSOR_DELAY_GAME);
            }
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

            if (event.sensor.getType() == Sensor.TYPE_ROTATION_VECTOR) {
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
            } else if (event.sensor.getType() == Sensor.TYPE_LINEAR_ACCELERATION) {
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
            }

            if (stepTriggered || (now - lastDispatchMs) >= 65L) {
                lastDispatchMs = now;
                final float h = lastHeadingDeg;
                final int sc = stepCount;
                final boolean st = stepTriggered;
                web.post(() -> web.evaluateJavascript(
                    "try{window.dispatchEvent(new CustomEvent('campus:imu',{detail:{headingDeg:"
                        + (h >= 0f ? Math.round(h) : "null")
                        + ",stepCount:" + sc
                        + ",step:" + (st ? "true" : "false")
                        + ",ts:" + now + "}}));}catch(e){}",
                    null
                ));
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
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
    }

    @Override
    public void onPause() {
        super.onPause();
        CampusMessagingService.setAppVisible(false);
        if (motionBridge != null) motionBridge.pauseSensors();
    }

    @Override
    public void onDestroy() {
        if (motionBridge != null) {
            motionBridge.stop();
            motionBridge = null;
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
