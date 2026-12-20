package com.campus.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.graphics.drawable.IconCompat;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Coordinates Android incoming call CallStyle notifications, lock-screen
 * IncomingCallActivity launch, ringtone playback, rhythmic vibration,
 * duplicate/stale rejection, async caller enrichment, and deterministic cleanup.
 */
public final class CampusCallRingManager {

    private static final String TAG = "CampusCallRing";

    // v2 ensures clean IMPORTANCE_HIGH public lockscreen channel config on upgrades
    // without silently deleting or bypassing user preferences on existing installs.
    public static final String CHANNEL_INCOMING_CALLS = "campus_calls_incoming_v2";
    private static final String TAG_CALL_PREFIX = "campus_call_";
    private static final long MAX_RING_MS = 45_000L;
    private static final int NET_TIMEOUT_MS = 2500;
    private static final int MAX_TERMINAL_CACHE = 64;
    private static final int COLOR_BRAND = Color.parseColor("#6654F5");
    private static final int COLOR_ACCEPT = Color.parseColor("#16A34A");
    private static final int COLOR_DECLINE = Color.parseColor("#DC2626");

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newCachedThreadPool();

    private static final Set<String> TERMINAL_CALLS = Collections.synchronizedSet(
            Collections.newSetFromMap(new LinkedHashMap<String, Boolean>(MAX_TERMINAL_CACHE, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
                    return size() > MAX_TERMINAL_CACHE;
                }
            }));

    private static Ringtone activeRingtone = null;
    private static Vibrator activeVibrator = null;
    private static String activeCallId = null;
    private static int activeStateVersion = -1;
    private static Bitmap activeAvatarBitmap = null;
    private static Runnable timeoutRunnable = null;

    private CampusCallRingManager() {}

    public static int notificationIdForCall(String callId) {
        if (callId == null || callId.isEmpty()) return 7101;
        return 7100 + (Math.abs(callId.hashCode()) % 10000);
    }

    public static String notificationTagForCall(String callId) {
        return TAG_CALL_PREFIX + (callId == null ? "active" : callId);
    }

    public static synchronized boolean isCallStillRinging(String callId) {
        if (callId == null || callId.isEmpty()) return false;
        if (TERMINAL_CALLS.contains(callId)) return false;
        return callId.equals(activeCallId);
    }

    public static synchronized boolean isCallTerminal(String callId) {
        if (callId == null || callId.isEmpty()) return true;
        return TERMINAL_CALLS.contains(callId);
    }

    public static synchronized Bitmap getCachedAvatar(String callId) {
        if (callId != null && callId.equals(activeCallId)) {
            return activeAvatarBitmap;
        }
        return null;
    }

    public static synchronized String getActiveIncomingCallId() {
        return activeCallId;
    }

    public static int getIncomingChannelImportance(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return NotificationManager.IMPORTANCE_HIGH;
        }
        ensureIncomingChannel(ctx);
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return NotificationManager.IMPORTANCE_NONE;
        NotificationChannel ch = nm.getNotificationChannel(CHANNEL_INCOMING_CALLS);
        return ch != null ? ch.getImportance() : NotificationManager.IMPORTANCE_HIGH;
    }

    public static boolean canUseFullScreenIntentCompat(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return true;
        }
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        return nm == null || nm.canUseFullScreenIntent();
    }

    public static void ensureIncomingChannel(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_INCOMING_CALLS) != null) return;

        NotificationChannel ch = new NotificationChannel(
                CHANNEL_INCOMING_CALLS,
                "Incoming calls",
                NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Full-screen alerts and controls for incoming CAMPUS voice and video calls.");
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        ch.enableLights(true);
        ch.setLightColor(COLOR_BRAND);
        ch.setShowBadge(true);
        // Ringtone & vibration are driven directly by CampusCallRingManager so
        // answering/declining/ending stops audio instantaneously without overlap.
        ch.setSound(null, null);
        ch.enableVibration(false);
        nm.createNotificationChannel(ch);
    }

    public static String resolveDisplayTitle(String callerName, String groupTitle, boolean isGroup) {
        if (isGroup && groupTitle != null && !groupTitle.trim().isEmpty()) {
            return groupTitle.trim();
        }
        if (callerName != null && !callerName.trim().isEmpty()) {
            return callerName.trim();
        }
        return "Incoming CAMPUS call";
    }

    public static String resolveDisplaySubtitle(String callerName, boolean isGroup) {
        if (isGroup) {
            if (callerName != null && !callerName.trim().isEmpty()) {
                return callerName.trim() + " invited you to a group video call";
            }
            return "Incoming group video call";
        }
        return "Incoming CAMPUS video call";
    }

    public static String computeInitials(String name) {
        if (name == null || name.trim().isEmpty()) return "C";
        String[] parts = name.trim().split("\\s+");
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (!p.isEmpty()) {
                sb.append(Character.toUpperCase(p.charAt(0)));
                if (sb.length() == 2) break;
            }
        }
        return sb.length() > 0 ? sb.toString() : "C";
    }

    /** Direct Activity PendingIntent target for Accept (avoids Android 12+ trampoline block). */
    public static Intent buildAcceptActivityIntent(Context ctx, String callId) {
        Intent accept = new Intent(ctx, MainActivity.class);
        accept.setAction(CampusCallPlugin.ACTION_CALL_OPEN);
        accept.setData(Uri.parse("campus-call://" + callId + "/accept"));
        accept.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        accept.putExtra("call_id", callId);
        accept.putExtra("call_action", "accept");
        return accept;
    }

    public static void showIncomingCallNotification(
            Context ctx,
            String callId,
            String callerId,
            String callerName,
            String callerAvatarUrl,
            String groupTitle,
            boolean isGroup,
            int stateVersion,
            long expiresAtMs
    ) {
        if (ctx == null || callId == null || callId.isEmpty()) return;
        final Context appCtx = ctx.getApplicationContext();

        synchronized (CampusCallRingManager.class) {
            if (TERMINAL_CALLS.contains(callId)) {
                Log.i(TAG, "Ignoring incoming_call for already terminal callId=" + callId);
                return;
            }
            if (callId.equals(activeCallId) && stateVersion >= 0 && stateVersion <= activeStateVersion) {
                Log.i(TAG, "Ignoring duplicate incoming_call callId=" + callId + " version=" + stateVersion);
                return;
            }
            if (activeCallId != null && !activeCallId.equals(callId)) {
                // Keep new call cleanly replacing old stale ring state
                stopRingAudioOnly();
            }
            activeCallId = callId;
            activeStateVersion = stateVersion;
            activeAvatarBitmap = null;
        }

        long remainingMs = MAX_RING_MS;
        if (expiresAtMs > 0L) {
            long diff = expiresAtMs - System.currentTimeMillis();
            if (diff <= 0L) {
                Log.i(TAG, "Ignoring expired incoming_call callId=" + callId);
                markCallTerminalAndStop(appCtx, callId);
                return;
            }
            remainingMs = Math.min(MAX_RING_MS, diff);
        }

        NotificationManagerCompat nm = NotificationManagerCompat.from(appCtx);
        if (!nm.areNotificationsEnabled()) {
            Log.w(TAG, "Notifications disabled by user — cannot post incoming call callId=" + callId);
            return;
        }
        ensureIncomingChannel(appCtx);
        int channelImportance = getIncomingChannelImportance(appCtx);
        if (channelImportance == NotificationManager.IMPORTANCE_NONE) {
            Log.w(TAG, "Incoming call channel blocked by user — channel=" + CHANNEL_INCOMING_CALLS);
            return;
        }

        boolean fsiAllowed = canUseFullScreenIntentCompat(appCtx);
        Log.i(TAG, "Posting incoming call notification callId=" + callId
                + " fsiAllowed=" + fsiAllowed + " chImportance=" + channelImportance
                + " isGroup=" + isGroup + " hasCallerName=" + (callerName != null && !callerName.trim().isEmpty()));

        postNotificationInternal(appCtx, callId, callerId, callerName, groupTitle, isGroup, null, remainingMs, true);
        startRinging(appCtx, callId, remainingMs);

        // Enrich missing caller name and/or avatar bitmap asynchronously — NEVER blocks initial alert.
        final boolean needName = (callerName == null || callerName.trim().isEmpty()) && callerId != null && !callerId.isEmpty();
        final boolean needAvatar = callerAvatarUrl != null && callerAvatarUrl.startsWith("https://");
        if (needName || needAvatar) {
            final long snapshotRemaining = remainingMs;
            IO.execute(() -> {
                String resolvedName = callerName;
                String resolvedAvatarUrl = callerAvatarUrl;
                if (needName) {
                    String[] fetched = fetchCallerProfile(appCtx, callerId);
                    if (fetched != null) {
                        if (fetched[0] != null && !fetched[0].trim().isEmpty()) {
                            resolvedName = fetched[0].trim();
                        }
                        if ((resolvedAvatarUrl == null || !resolvedAvatarUrl.startsWith("https://"))
                                && fetched[1] != null && fetched[1].startsWith("https://")) {
                            resolvedAvatarUrl = fetched[1];
                        }
                    }
                }
                Bitmap avatarBmp = null;
                if (resolvedAvatarUrl != null && resolvedAvatarUrl.startsWith("https://")) {
                    avatarBmp = fetchCircularAvatar(resolvedAvatarUrl);
                }
                if (!isCallStillRinging(callId)) return;
                synchronized (CampusCallRingManager.class) {
                    if (!callId.equals(activeCallId)) return;
                    if (avatarBmp != null) activeAvatarBitmap = avatarBmp;
                }
                String finalTitle = resolveDisplayTitle(resolvedName, groupTitle, isGroup);
                String finalSubtitle = resolveDisplaySubtitle(resolvedName, isGroup);
                IncomingCallActivity.updateCallerIfShowing(callId, finalTitle, finalSubtitle, avatarBmp);
                postNotificationInternal(appCtx, callId, callerId, resolvedName, groupTitle, isGroup, avatarBmp, snapshotRemaining, false);
            });
        }
    }

    private static void postNotificationInternal(
            Context ctx,
            String callId,
            String callerId,
            String callerName,
            String groupTitle,
            boolean isGroup,
            Bitmap avatarBmp,
            long remainingMs,
            boolean triggerFullScreen
    ) {
        NotificationManagerCompat nm = NotificationManagerCompat.from(ctx);
        if (!nm.areNotificationsEnabled()) return;

        String title = resolveDisplayTitle(callerName, groupTitle, isGroup);
        String subtitle = resolveDisplaySubtitle(callerName, isGroup);
        String personKey = (callerId != null && !callerId.isEmpty()) ? callerId : callId;

        int reqBase = Math.abs(notificationIdForCall(callId)) * 10;

        // 1) Full-screen / body tap -> lightweight lock-screen IncomingCallActivity
        Intent fullScreenIntent = new Intent(ctx, IncomingCallActivity.class);
        fullScreenIntent.setData(Uri.parse("campus-call://" + callId + "/ring"));
        fullScreenIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_CALLER_NAME, callerName == null ? "" : callerName);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_GROUP_TITLE, groupTitle == null ? "" : groupTitle);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_IS_GROUP, isGroup);
        PendingIntent fullScreenPi = PendingIntent.getActivity(
                ctx,
                reqBase + 1,
                fullScreenIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 2) Decline -> explicit BroadcastReceiver (never needs Activity start)
        Intent declineIntent = new Intent(ctx, CampusCallActionReceiver.class);
        declineIntent.setAction(CampusCallActionReceiver.ACTION_CALL_DECLINE);
        declineIntent.setData(Uri.parse("campus-call://" + callId + "/decline"));
        declineIntent.putExtra("call_id", callId);
        PendingIntent declinePi = PendingIntent.getBroadcast(
                ctx,
                reqBase + 2,
                declineIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 3) Accept -> DIRECT Activity PendingIntent (NO Android 12+ trampoline block!)
        Intent answerIntent = buildAcceptActivityIntent(ctx, callId);
        PendingIntent answerPi = PendingIntent.getActivity(
                ctx,
                reqBase + 3,
                answerIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Person.Builder personBuilder = new Person.Builder()
                .setName(title)
                .setKey(personKey)
                .setImportant(true);
        if (avatarBmp != null) {
            personBuilder.setIcon(IconCompat.createWithBitmap(avatarBmp));
        }
        Person callerPerson = personBuilder.build();

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_INCOMING_CALLS)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(COLOR_BRAND)
                .setSubText("CAMPUS")
                .setContentTitle(title)
                .setContentText(subtitle)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(!triggerFullScreen)
                .setWhen(System.currentTimeMillis())
                .setShowWhen(true)
                .setTimeoutAfter(Math.max(5_000L, remainingMs))
                .setContentIntent(fullScreenPi);

        if (avatarBmp != null) {
            builder.setLargeIcon(avatarBmp);
        }

        if (triggerFullScreen && canUseFullScreenIntentCompat(ctx)) {
            builder.setFullScreenIntent(fullScreenPi, true);
        }

        boolean appliedCallStyle = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                NotificationCompat.CallStyle callStyle = NotificationCompat.CallStyle
                        .forIncomingCall(callerPerson, declinePi, answerPi)
                        .setIsVideo(true)
                        .setAnswerButtonColorHint(COLOR_ACCEPT)
                        .setDeclineButtonColorHint(COLOR_DECLINE);
                builder.setStyle(callStyle);
                appliedCallStyle = true;
            } catch (Throwable t) {
                Log.w(TAG, "CallStyle failed, using explicit action fallback: " + t.getMessage());
            }
        }

        if (!appliedCallStyle) {
            // Guaranteed visible Decline + Accept buttons on pre-API 31 or if CallStyle fails
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(subtitle))
                    .addAction(new NotificationCompat.Action.Builder(
                            R.drawable.ic_call_decline, "Decline", declinePi).build())
                    .addAction(new NotificationCompat.Action.Builder(
                            R.drawable.ic_call_accept, "Accept", answerPi).build());
        }

        try {
            Notification built = builder.build();
            built.flags |= Notification.FLAG_INSISTENT;
            nm.notify(notificationTagForCall(callId), notificationIdForCall(callId), built);
        } catch (SecurityException e) {
            Log.e(TAG, "SecurityException posting incoming call notification", e);
        } catch (Throwable t) {
            Log.e(TAG, "Unexpected error posting incoming call notification", t);
        }
    }

    public static synchronized void startRinging(Context ctx, String callId, long durationMs) {
        if (ctx == null || callId == null) return;
        stopRingAudioOnly();
        activeCallId = callId;

        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        int ringerMode = am != null ? am.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;

        if (ringerMode == AudioManager.RINGER_MODE_NORMAL) {
            try {
                Uri ringUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                if (ringUri != null) {
                    Ringtone ringtone = RingtoneManager.getRingtone(ctx.getApplicationContext(), ringUri);
                    if (ringtone != null) {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            ringtone.setLooping(true);
                        }
                        ringtone.setAudioAttributes(
                                new AudioAttributes.Builder()
                                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                                        .build());
                        ringtone.play();
                        activeRingtone = ringtone;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Unable to play ringtone: " + e.getMessage());
            }
        }

        if (ringerMode == AudioManager.RINGER_MODE_NORMAL || ringerMode == AudioManager.RINGER_MODE_VIBRATE) {
            try {
                Vibrator vib;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    VibratorManager vm = ctx.getSystemService(VibratorManager.class);
                    vib = vm != null ? vm.getDefaultVibrator() : null;
                } else {
                    vib = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
                }
                if (vib != null && vib.hasVibrator()) {
                    long[] pattern = new long[]{0L, 600L, 700L};
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        vib.vibrate(VibrationEffect.createWaveform(pattern, 0));
                    } else {
                        vib.vibrate(pattern, 0);
                    }
                    activeVibrator = vib;
                }
            } catch (Exception e) {
                Log.w(TAG, "Unable to start vibration: " + e.getMessage());
            }
        }

        if (timeoutRunnable != null) {
            MAIN.removeCallbacks(timeoutRunnable);
        }
        final Context appCtx = ctx.getApplicationContext();
        final long timeout = Math.max(5_000L, Math.min(MAX_RING_MS, durationMs));
        timeoutRunnable = () -> markCallTerminalAndStop(appCtx, callId);
        MAIN.postDelayed(timeoutRunnable, timeout);
    }

    public static synchronized void markCallTerminalAndStop(Context ctx, String callId) {
        if (callId != null && !callId.isEmpty()) {
            TERMINAL_CALLS.add(callId);
        }
        stopAll(ctx, callId);
    }

    public static synchronized void stopAll(Context ctx, String callId) {
        if (callId == null || callId.isEmpty() || activeCallId == null || callId.equals(activeCallId)) {
            stopRingAudioOnly();
            activeCallId = null;
            activeStateVersion = -1;
            activeAvatarBitmap = null;
        }
        IncomingCallActivity.finishIfShowing(callId);
        if (ctx != null && callId != null && !callId.isEmpty()) {
            try {
                NotificationManagerCompat.from(ctx).cancel(
                        notificationTagForCall(callId),
                        notificationIdForCall(callId));
            } catch (Exception ignored) {
            }
        }
    }

    private static void stopRingAudioOnly() {
        if (timeoutRunnable != null) {
            MAIN.removeCallbacks(timeoutRunnable);
            timeoutRunnable = null;
        }
        if (activeRingtone != null) {
            try {
                if (activeRingtone.isPlaying()) activeRingtone.stop();
            } catch (Exception ignored) {
            }
            activeRingtone = null;
        }
        if (activeVibrator != null) {
            try {
                activeVibrator.cancel();
            } catch (Exception ignored) {
            }
            activeVibrator = null;
        }
    }

    /** Fallback profile lookup using CampusAuthBridge prefs if FCM omitted caller_name. */
    private static String[] fetchCallerProfile(Context ctx, String callerId) {
        if (callerId == null || !callerId.matches("(?i)[0-9a-f-]{32,36}")) return null;
        SharedPreferences prefs = ctx.getSharedPreferences(MainActivity.AUTH_PREFS, Context.MODE_PRIVATE);
        String url = prefs.getString("url", "");
        String anonKey = prefs.getString("anon_key", "");
        String access = prefs.getString("access_token", "");
        if (url.isEmpty() || !url.startsWith("https://") || anonKey.isEmpty() || access.isEmpty()) return null;

        String cleanBase = url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
        HttpURLConnection conn = null;
        try {
            URL target = new URL(cleanBase + "/rest/v1/profiles?select=full_name,username,avatar_url&id=eq." + callerId + "&limit=1");
            conn = (HttpURLConnection) target.openConnection();
            conn.setConnectTimeout(NET_TIMEOUT_MS);
            conn.setReadTimeout(NET_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("apikey", anonKey);
            conn.setRequestProperty("Authorization", "Bearer " + access);
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200) return null;
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            JSONArray arr = new JSONArray(sb.toString());
            if (arr.length() == 0) return null;
            JSONObject obj = arr.getJSONObject(0);
            String full = obj.optString("full_name", "").trim();
            String user = obj.optString("username", "").trim();
            String name = !full.isEmpty() ? full : user;
            String avatar = obj.optString("avatar_url", "").trim();
            return new String[]{name, avatar};
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static Bitmap fetchCircularAvatar(String avatarUrl) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(avatarUrl).openConnection();
            conn.setConnectTimeout(NET_TIMEOUT_MS);
            conn.setReadTimeout(NET_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            if (conn.getResponseCode() != 200) return null;
            try (InputStream is = conn.getInputStream()) {
                Bitmap raw = BitmapFactory.decodeStream(is);
                if (raw == null) return null;
                int size = 192;
                int minDim = Math.min(raw.getWidth(), raw.getHeight());
                int x = (raw.getWidth() - minDim) / 2;
                int y = (raw.getHeight() - minDim) / 2;
                Bitmap square = Bitmap.createBitmap(raw, x, y, minDim, minDim);
                Bitmap scaled = Bitmap.createScaledBitmap(square, size, size, true);
                Bitmap output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(output);
                Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                Rect rect = new Rect(0, 0, size, size);
                canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint);
                paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC_IN));
                canvas.drawBitmap(scaled, rect, rect, paint);
                if (square != raw) square.recycle();
                if (scaled != square && scaled != raw) scaled.recycle();
                raw.recycle();
                return output;
            }
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
