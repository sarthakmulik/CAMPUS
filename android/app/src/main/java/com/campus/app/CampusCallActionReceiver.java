package com.campus.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Handles Android call notification buttons (Decline, Hang up) cleanly
 * both when WebView is live and when the app was backgrounded or killed.
 * Accept now uses a direct Activity PendingIntent to avoid Android 12+
 * notification trampoline restrictions.
 */
public class CampusCallActionReceiver extends BroadcastReceiver {

    private static final String TAG = "CampusCallAction";

    public static final String ACTION_CALL_ANSWER = "com.campus.app.ACTION_CALL_ANSWER";
    public static final String ACTION_CALL_DECLINE = "com.campus.app.ACTION_CALL_DECLINE";
    public static final String ACTION_CALL_HANGUP = "com.campus.app.ACTION_CALL_HANGUP";
    public static final String ACTION_CALL_TOGGLE_MUTE = "com.campus.app.ACTION_CALL_TOGGLE_MUTE";
    public static final String ACTION_CALL_TOGGLE_SPEAKER = "com.campus.app.ACTION_CALL_TOGGLE_SPEAKER";

    private static final int CONNECT_TIMEOUT_MS = 4500;
    private static final int READ_TIMEOUT_MS = 4500;
    private static final ExecutorService IO = Executors.newCachedThreadPool();

    public static void declineCallAsync(Context appCtx, String callId) {
        if (appCtx == null || callId == null || !callId.matches("(?i)[0-9a-f-]{32,36}")) return;
        IO.execute(() -> {
            try {
                callBackendRpcWithRefresh(appCtx, "/rest/v1/rpc/rpc_decline_call",
                        new JSONObject().put("p_call_id", callId).put("p_reason", "declined").toString());
                callBackendRpcWithRefresh(appCtx, "/functions/v1/call-signal",
                        new JSONObject().put("action", "end_ring").put("call_id", callId).toString());
            } catch (Exception e) {
                Log.w(TAG, "Background decline failed: " + e.getMessage());
            }
        });
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || context == null) return;
        final Context appCtx = context.getApplicationContext();
        final String action = intent.getAction();
        final String callId = intent.getStringExtra("call_id");
        if (callId == null || !callId.matches("(?i)[0-9a-f-]{32,36}")) return;

        if (ACTION_CALL_ANSWER.equals(action)) {
            // Backwards-compatible fallback only; new notifications use direct Activity PendingIntent
            CampusCallRingManager.stopAll(appCtx, callId);
            CampusCallPlugin.dispatchOrQueueAction("accept", callId);
            try {
                appCtx.startActivity(CampusCallRingManager.buildAcceptActivityIntent(appCtx, callId));
            } catch (Exception e) {
                Log.w(TAG, "Fallback broadcast answer startActivity blocked: " + e.getMessage());
            }
            return;
        }

        if (ACTION_CALL_DECLINE.equals(action)) {
            CampusCallRingManager.markCallTerminalAndStop(appCtx, callId);
            if (CampusCallPlugin.hasLiveWebView()) {
                CampusCallPlugin.dispatchOrQueueAction("decline", callId);
                return;
            }
            final PendingResult pending = goAsync();
            IO.execute(() -> {
                try {
                    callBackendRpcWithRefresh(appCtx, "/rest/v1/rpc/rpc_decline_call",
                            new JSONObject().put("p_call_id", callId).put("p_reason", "declined").toString());
                    callBackendRpcWithRefresh(appCtx, "/functions/v1/call-signal",
                            new JSONObject().put("action", "end_ring").put("call_id", callId).toString());
                } catch (Exception e) {
                    Log.w(TAG, "Background decline failed: " + e.getMessage());
                } finally {
                    pending.finish();
                }
            });
            return;
        }

        if (ACTION_CALL_TOGGLE_MUTE.equals(action)) {
            boolean nextMuted = !CampusCallPlugin.isActiveCallMuted();
            CampusCallPlugin.setMutedFromNative(nextMuted);
            if (CampusCallForegroundService.isRunning()) {
                CampusCallForegroundService.updateState(
                        appCtx, callId, "", nextMuted, true, CampusCallPlugin.getCurrentAudioRoute());
            }
            CampusCallPlugin.dispatchOrQueueAction("toggle_mute", callId);
            return;
        }

        if (ACTION_CALL_TOGGLE_SPEAKER.equals(action)) {
            String nextRoute = CampusCallPlugin.toggleSpeakerEarpieceStatic(appCtx);
            if (CampusCallForegroundService.isRunning()) {
                CampusCallForegroundService.updateState(
                        appCtx, callId, "", CampusCallPlugin.isActiveCallMuted(), true, nextRoute);
            }
            return;
        }

        if (ACTION_CALL_HANGUP.equals(action)) {
            CampusCallRingManager.markCallTerminalAndStop(appCtx, callId);
            CampusCallForegroundService.stopForCall(appCtx);
            CampusCallPlugin.releaseAudioSession(appCtx);
            if (CampusCallPlugin.hasLiveWebView()) {
                CampusCallPlugin.dispatchOrQueueAction("hangup", callId);
                return;
            }
            final PendingResult pending = goAsync();
            IO.execute(() -> {
                try {
                    callBackendRpcWithRefresh(appCtx, "/rest/v1/rpc/rpc_leave_call",
                            new JSONObject().put("p_call_id", callId).toString());
                    callBackendRpcWithRefresh(appCtx, "/functions/v1/call-signal",
                            new JSONObject().put("action", "end_ring").put("call_id", callId).toString());
                } catch (Exception e) {
                    Log.w(TAG, "Background hangup failed: " + e.getMessage());
                } finally {
                    pending.finish();
                }
            });
        }
    }

    private static void callBackendRpcWithRefresh(Context ctx, String path, String bodyJson) {
        SharedPreferences prefs = ctx.getSharedPreferences(MainActivity.AUTH_PREFS, Context.MODE_PRIVATE);
        String url = prefs.getString("url", "");
        String anonKey = prefs.getString("anon_key", "");
        String access = prefs.getString("access_token", "");
        String refresh = prefs.getString("refresh_token", "");
        if (url.isEmpty() || !url.startsWith("https://") || anonKey.isEmpty() || access.isEmpty()) return;

        String cleanBase = url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
        int code = postJson(cleanBase + path, anonKey, access, bodyJson);
        if (code == 401 && refresh != null && !refresh.isEmpty()) {
            String[] refreshed = refreshTokens(cleanBase, anonKey, refresh);
            if (refreshed != null) {
                prefs.edit()
                        .putString("access_token", refreshed[0])
                        .putString("refresh_token", refreshed[1])
                        .putBoolean("needs_web_sync", true)
                        .apply();
                postJson(cleanBase + path, anonKey, refreshed[0], bodyJson);
            }
        }
    }

    private static int postJson(String fullUrl, String anonKey, String bearer, String bodyJson) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", anonKey);
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setRequestProperty("Accept", "application/json");
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bodyJson.getBytes(StandardCharsets.UTF_8));
            }
            return conn.getResponseCode();
        } catch (Exception ignored) {
            return 0;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String[] refreshTokens(String cleanBase, String anonKey, String refreshToken) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(cleanBase + "/auth/v1/token?grant_type=refresh_token").openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", anonKey);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setDoOutput(true);
            JSONObject payload = new JSONObject().put("refresh_token", refreshToken);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            }
            if (conn.getResponseCode() != 200) return null;
            InputStream is = conn.getInputStream();
            BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            JSONObject res = new JSONObject(sb.toString());
            String nextAccess = res.optString("access_token", "");
            String nextRefresh = res.optString("refresh_token", "");
            if (nextAccess.isEmpty() || nextRefresh.isEmpty()) return null;
            return new String[]{nextAccess, nextRefresh};
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
