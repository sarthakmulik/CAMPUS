package com.campus.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Native background notification action handler for Chats:
 *  - Inline Reply (RemoteInput) -> directly calls Supabase RPC send_chat_message & marks read
 *  - ❤️ Like -> directly calls Supabase RPC toggle_chat_reaction & marks read
 *  - Mark read -> updates conversation_members.last_read_at
 *
 * Uses goAsync() + HTTPS REST directly instead of starting an Activity from the
 * background (which Android 10+ silently blocks), and handles automatic JWT refresh
 * when the access token has expired.
 */
public class ReplyReceiver extends BroadcastReceiver {

    private static final int CONNECT_TIMEOUT_MS = 4000;
    private static final int READ_TIMEOUT_MS = 4000;
    private static final ExecutorService IO = Executors.newCachedThreadPool();

    @Override
    public void onReceive(Context context, Intent intent) {
        final Context appCtx = context.getApplicationContext();
        final String nid = intent.getStringExtra("nid");
        final String tag = intent.getStringExtra("tag");
        final String chat = intent.getStringExtra("chat");
        final String title = intent.getStringExtra("title");
        final String messageId = intent.getStringExtra("message_id");
        final int notifId = intent.getIntExtra("notif_id", 0);
        final String action = intent.getAction();

        final String resolvedTag = (tag == null || tag.isEmpty()) ? "campus" : tag;
        final int cancelId = notifId != 0
                ? notifId
                : (nid != null && !nid.isEmpty() ? nid.hashCode() : resolvedTag.hashCode());

        if (chat == null || !chat.matches("(?i)[0-9a-f-]{32,36}")) {
            cancelNotif(appCtx, resolvedTag, cancelId, chat);
            return;
        }

        final String replyText;
        if (!CampusMessagingService.ACTION_LIKE_CHAT.equals(action)
                && !CampusMessagingService.ACTION_MARK_READ.equals(action)) {
            Bundle results = RemoteInput.getResultsFromIntent(intent);
            CharSequence raw = results == null
                    ? null
                    : results.getCharSequence(CampusMessagingService.KEY_REPLY_TEXT);
            if (raw == null || raw.toString().trim().isEmpty()) {
                return;
            }
            replyText = raw.toString().trim();
        } else {
            replyText = null;
        }

        final PendingResult pendingResult = goAsync();
        IO.execute(() -> {
            try {
                handleAction(appCtx, action, chat, title, messageId, replyText, resolvedTag, cancelId, nid);
            } finally {
                pendingResult.finish();
            }
        });
    }

    private void handleAction(
            Context ctx,
            String action,
            String chatId,
            String title,
            String messageId,
            String replyText,
            String resolvedTag,
            int cancelId,
            String nid
    ) {
        SharedPreferences prefs = ctx.getSharedPreferences(MainActivity.AUTH_PREFS, Context.MODE_PRIVATE);
        String baseUrl = prefs.getString("url", "");
        String anonKey = prefs.getString("anon_key", "");
        String accessToken = prefs.getString("access_token", "");
        String refreshToken = prefs.getString("refresh_token", "");
        String userId = prefs.getString("user_id", "");

        if (baseUrl.isEmpty() || !baseUrl.startsWith("https://") || anonKey.isEmpty() || accessToken.isEmpty() || userId.isEmpty()) {
            CampusMessagingService.showReplyErrorNotification(
                    ctx, chatId, title, "Open CAMPUS once to enable quick reply.", resolvedTag, cancelId);
            return;
        }

        if (CampusMessagingService.ACTION_MARK_READ.equals(action)) {
            cancelNotif(ctx, resolvedTag, cancelId, chatId);
            sendMarkRead(ctx, prefs, baseUrl, anonKey, accessToken, refreshToken, chatId, userId);
            MainActivity.notifyWebChatUpdated(chatId);
            return;
        }

        if (CampusMessagingService.ACTION_LIKE_CHAT.equals(action)) {
            if (messageId == null || !messageId.matches("(?i)[0-9a-f-]{32,36}")) {
                cancelNotif(ctx, resolvedTag, cancelId, chatId);
                return;
            }
            try {
                JSONObject body = new JSONObject();
                body.put("p_message", messageId);
                body.put("p_emoji", "❤️");
                HttpResult res = postRpcWithRefresh(
                        ctx, prefs, baseUrl, anonKey, accessToken, refreshToken,
                        "/rest/v1/rpc/toggle_chat_reaction", body.toString());
                if (res.code >= 200 && res.code < 300) {
                    sendMarkRead(ctx, prefs, baseUrl, anonKey, res.activeAccessToken, res.activeRefreshToken, chatId, userId);
                    cancelNotif(ctx, resolvedTag, cancelId, chatId);
                    MainActivity.notifyWebChatUpdated(chatId);
                } else {
                    CampusMessagingService.showReplyErrorNotification(
                            ctx, chatId, title, "Could not react — tap to open chat.", resolvedTag, cancelId);
                }
            } catch (Exception e) {
                CampusMessagingService.showReplyErrorNotification(
                        ctx, chatId, title, "Could not react — tap to open chat.", resolvedTag, cancelId);
            }
            return;
        }

        // Default: Inline Reply
        try {
            JSONObject body = new JSONObject();
            body.put("p_conversation", chatId);
            body.put("p_body", replyText.length() > 2000 ? replyText.substring(0, 2000) : replyText);
            body.put("p_parent_id", JSONObject.NULL);
            body.put("p_attachments", new org.json.JSONArray());
            body.put("p_shared_kind", JSONObject.NULL);
            body.put("p_shared_id", JSONObject.NULL);

            HttpResult res = postRpcWithRefresh(
                    ctx, prefs, baseUrl, anonKey, accessToken, refreshToken,
                    "/rest/v1/rpc/send_chat_message", body.toString());
            if (res.code >= 200 && res.code < 300) {
                sendMarkRead(ctx, prefs, baseUrl, anonKey, res.activeAccessToken, res.activeRefreshToken, chatId, userId);
                CampusMessagingService.showRepliedNotification(
                        ctx, chatId, title, messageId, replyText, resolvedTag, cancelId, nid);
                MainActivity.notifyWebChatUpdated(chatId);
            } else {
                CampusMessagingService.showReplyErrorNotification(
                        ctx, chatId, title, "Reply could not send — tap to open chat.", resolvedTag, cancelId);
            }
        } catch (Exception e) {
            CampusMessagingService.showReplyErrorNotification(
                    ctx, chatId, title, "No connection — tap to open chat.", resolvedTag, cancelId);
        }
    }

    private void cancelNotif(Context ctx, String tag, int id, String chatId) {
        try {
            NotificationManagerCompat.from(ctx).cancel(tag, id);
        } catch (SecurityException ignored) {
        }
        CampusMessagingService.clearChatHistory(chatId);
    }

    private void sendMarkRead(
            Context ctx,
            SharedPreferences prefs,
            String baseUrl,
            String anonKey,
            String accessToken,
            String refreshToken,
            String chatId,
            String userId
    ) {
        try {
            JSONObject patch = new JSONObject();
            patch.put("last_read_at", isoUtcNow());
            String path = "/rest/v1/conversation_members?conversation_id=eq." + chatId + "&user_id=eq." + userId;
            requestWithRefresh(prefs, "PATCH", baseUrl, path, anonKey, accessToken, refreshToken, patch.toString());
        } catch (Exception ignored) {
        }
    }

    private HttpResult postRpcWithRefresh(
            Context ctx,
            SharedPreferences prefs,
            String baseUrl,
            String anonKey,
            String accessToken,
            String refreshToken,
            String path,
            String jsonBody
    ) throws Exception {
        return requestWithRefresh(prefs, "POST", baseUrl, path, anonKey, accessToken, refreshToken, jsonBody);
    }

    private HttpResult requestWithRefresh(
            SharedPreferences prefs,
            String method,
            String baseUrl,
            String path,
            String anonKey,
            String accessToken,
            String refreshToken,
            String jsonBody
    ) throws Exception {
        String cleanBase = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
        int code = executeHttp(method, cleanBase + path, anonKey, accessToken, jsonBody);
        String activeAccess = accessToken;
        String activeRefresh = refreshToken;

        if (code == 401 && refreshToken != null && !refreshToken.isEmpty()) {
            String[] refreshed = refreshTokens(cleanBase, anonKey, refreshToken);
            if (refreshed != null) {
                activeAccess = refreshed[0];
                activeRefresh = refreshed[1];
                prefs.edit()
                        .putString("access_token", activeAccess)
                        .putString("refresh_token", activeRefresh)
                        .putBoolean("needs_web_sync", true)
                        .apply();
                code = executeHttp(method, cleanBase + path, anonKey, activeAccess, jsonBody);
            }
        }
        return new HttpResult(code, activeAccess, activeRefresh);
    }

    private int executeHttp(String method, String fullUrl, String anonKey, String bearer, String jsonBody) throws Exception {
        if (fullUrl == null || !fullUrl.startsWith("https://")) {
            throw new IllegalArgumentException("HTTPS required");
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(fullUrl).openConnection();
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setRequestMethod(method);
        conn.setRequestProperty("apikey", anonKey);
        conn.setRequestProperty("Authorization", "Bearer " + bearer);
        conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        conn.setRequestProperty("Accept", "application/json");
        conn.setDoOutput(true);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
        }
        try {
            return conn.getResponseCode();
        } finally {
            conn.disconnect();
        }
    }

    private String[] refreshTokens(String cleanBase, String anonKey, String refreshToken) {
        if (cleanBase == null || !cleanBase.startsWith("https://")) return null;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(cleanBase + "/auth/v1/token?grant_type=refresh_token").openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", anonKey);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setDoOutput(true);
            JSONObject payload = new JSONObject();
            payload.put("refresh_token", refreshToken);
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

    private static String isoUtcNow() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static final class HttpResult {
        final int code;
        final String activeAccessToken;
        final String activeRefreshToken;
        HttpResult(int code, String access, String refresh) {
            this.code = code;
            this.activeAccessToken = access;
            this.activeRefreshToken = refresh;
        }
    }
}
