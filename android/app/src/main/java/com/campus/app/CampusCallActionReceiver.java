package com.campus.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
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
 * Handles Android call notification buttons (Answer, Decline, Hang up) cleanly
 * both when WebView is live and when the app was backgrounded or killed.
 * Uses goAsync() + MainActivity.AUTH_PREFS with automatic 401 token refresh.
 */
public class CampusCallActionReceiver extends BroadcastReceiver {

    public static final String ACTION_CALL_ANSWER = "com.campus.app.ACTION_CALL_ANSWER";
    public static final String ACTION_CALL_DECLINE = "com.campus.app.ACTION_CALL_DECLINE";
    public static final String ACTION_CALL_HANGUP = "com.campus.app.ACTION_CALL_HANGUP";

    private static final int CONNECT_TIMEOUT_MS = 4500;
    private static final int READ_TIMEOUT_MS = 4500;
    private static final ExecutorService IO = Executors.newCachedThreadPool();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || context == null) return;
        final Context appCtx = context.getApplicationContext();
        final String action = intent.getAction();
        final String callId = intent.getStringExtra("call_id");
        if (callId == null || !callId.matches("(?i)[0-9a-f-]{32,36}")) return;

        if (ACTION_CALL_ANSWER.equals(action)) {
            CampusCallRingManager.stopAll(appCtx, callId);
            CampusCallPlugin.dispatchOrQueueAction("accept", callId);

            Intent open = new Intent(appCtx, MainActivity.class);
            open.setAction(CampusCallPlugin.ACTION_CALL_OPEN);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            open.putExtra("call_id", callId);
            open.putExtra("call_action", "accept");
            appCtx.startActivity(open);
            return;
        }

        if (ACTION_CALL_DECLINE.equals(action)) {
            CampusCallRingManager.stopAll(appCtx, callId);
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
                } catch (Exception ignored) {
                } finally {
                    pending.finish();
                }
            });
            return;
        }

        if (ACTION_CALL_HANGUP.equals(action)) {
            CampusCallRingManager.stopAll(appCtx, callId);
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
                } catch (Exception ignored) {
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
