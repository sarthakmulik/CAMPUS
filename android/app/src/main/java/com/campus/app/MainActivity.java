package com.campus.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.HapticFeedbackConstants;
import android.view.View;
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
            // The listener returns the insets untouched — Capacitor's own
            // (SystemBars) handlers keep receiving them.
            ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (v, insets) -> {
                applyInsets(insets);
                return insets;
            });
        }
        dismissSourceNotification(getIntent());
    }

    public static final String AUTH_PREFS = "campus_native_auth";

    public class CampusAuthBridge {
        @JavascriptInterface
        public void syncSession(String url, String anonKey, String accessToken, String refreshToken, String userId, String displayName) {
            SharedPreferences prefs = getApplicationContext().getSharedPreferences(AUTH_PREFS, Context.MODE_PRIVATE);
            // Preserve newer tokens refreshed natively in the background until WebView consumes them
            if (prefs.getBoolean("needs_web_sync", false)) return;
            prefs.edit()
                .putString("url", url != null ? url : "")
                .putString("anon_key", anonKey != null ? anonKey : "")
                .putString("access_token", accessToken != null ? accessToken : "")
                .putString("refresh_token", refreshToken != null ? refreshToken : "")
                .putString("user_id", userId != null ? userId : "")
                .putString("display_name", displayName != null ? displayName : "You")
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
            prefs.edit().putBoolean("needs_web_sync", false).apply();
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
    }

    public class CampusHapticBridge {
        private final View target;

        CampusHapticBridge(View target) {
            this.target = target;
        }

        @JavascriptInterface
        public void tick(int strengthMs) {
            runOnUiThread(() -> {
                int flag = strengthMs >= 14
                    ? HapticFeedbackConstants.CONTEXT_CLICK
                    : HapticFeedbackConstants.CLOCK_TICK;
                target.performHapticFeedback(flag, HapticFeedbackConstants.FLAG_IGNORE_GLOBAL_SETTING);
            });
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
        if (measured.top == insetTop && measured.bottom == insetBottom
                && measured.left == insetLeft && measured.right == insetRight) {
            return;
        }
        // physical px → CSS px: the WebView lays out in density-independent
        // pixels, but inset values arrive in physical device px. Injecting
        // them raw inflated every reserved space by the density factor
        // (~2.6 on a moto g72) — the giant white band above the header in
        // 1.0.4 was exactly this unit bug.
        float density = getResources().getDisplayMetrics().density;
        if (density <= 0) density = 1f;
        insetTop = Math.round(measured.top / density);
        insetBottom = Math.round(measured.bottom / density);
        insetLeft = Math.round(measured.left / density);
        insetRight = Math.round(measured.right / density);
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
    }

    @Override
    public void onPause() {
        super.onPause();
        CampusMessagingService.setAppVisible(false);
    }

    @Override
    public void onDestroy() {
        activeWebView = null;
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
        if ("chat".equalsIgnoreCase(data.getHost())) {
            String chatPath = data.getPath();
            if (chatPath != null && chatPath.length() > 1) {
                CampusMessagingService.clearChatHistory(chatPath.substring(1));
            }
        }
        String nid = data.getQueryParameter("nid");
        if (nid == null || nid.isEmpty()) return;
        String tag = data.getQueryParameter("tag");
        try {
            NotificationManagerCompat.from(this).cancel(
                    tag == null || tag.isEmpty() ? "campus" : tag, nid.hashCode());
        } catch (Exception ignored) {
        }
    }
}
