package com.campus.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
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
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;

/**
 * Coordinates Android incoming call full-screen notifications, ringtone playback,
 * rhythmic vibration, and deterministic cleanup on accept/decline/end/expiry.
 */
public final class CampusCallRingManager {

    public static final String CHANNEL_INCOMING_CALLS = "campus_calls_incoming";
    private static final String TAG_CALL_PREFIX = "campus_call_";
    private static final long MAX_RING_MS = 45_000L;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static Ringtone activeRingtone = null;
    private static Vibrator activeVibrator = null;
    private static String activeCallId = null;
    private static Runnable timeoutRunnable = null;

    private CampusCallRingManager() {}

    public static int notificationIdForCall(String callId) {
        if (callId == null || callId.isEmpty()) return 7101;
        return 7100 + (Math.abs(callId.hashCode()) % 10000);
    }

    public static String notificationTagForCall(String callId) {
        return TAG_CALL_PREFIX + (callId == null ? "active" : callId);
    }

    public static void ensureIncomingChannel(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL_INCOMING_CALLS) != null) return;

        NotificationChannel ch = new NotificationChannel(
                CHANNEL_INCOMING_CALLS,
                "Incoming video calls",
                NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Full-screen alerts and ringing for CAMPUS voice and video calls.");
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        // Ringtone & vibration are driven directly by CampusCallRingManager so
        // answering/cancelling stops audio instantaneously without OS lag.
        ch.setSound(null, null);
        ch.enableVibration(false);
        nm.createNotificationChannel(ch);
    }

    public static void showIncomingCallNotification(
            Context ctx,
            String callId,
            String callerName,
            String groupTitle,
            boolean isGroup
    ) {
        if (ctx == null || callId == null || callId.isEmpty()) return;
        NotificationManagerCompat nm = NotificationManagerCompat.from(ctx);
        if (!nm.areNotificationsEnabled()) return;

        ensureIncomingChannel(ctx);

        String title = (isGroup && groupTitle != null && !groupTitle.trim().isEmpty())
                ? groupTitle.trim()
                : (callerName != null && !callerName.trim().isEmpty() ? callerName.trim() : "CAMPUS Student");
        String subtitle = isGroup
                ? (callerName != null && !callerName.trim().isEmpty()
                    ? callerName.trim() + " invited you to a group video call"
                    : "Incoming group video call")
                : "Incoming CAMPUS video call";

        int reqBase = Math.abs(notificationIdForCall(callId)) * 10;

        Intent fullScreenIntent = new Intent(ctx, MainActivity.class);
        fullScreenIntent.setAction(CampusCallPlugin.ACTION_CALL_OPEN);
        fullScreenIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        fullScreenIntent.putExtra("call_id", callId);
        fullScreenIntent.putExtra("call_action", "incoming");
        PendingIntent fullScreenPi = PendingIntent.getActivity(
                ctx,
                reqBase + 1,
                fullScreenIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent declineIntent = new Intent(ctx, CampusCallActionReceiver.class);
        declineIntent.setAction(CampusCallActionReceiver.ACTION_CALL_DECLINE);
        declineIntent.putExtra("call_id", callId);
        PendingIntent declinePi = PendingIntent.getBroadcast(
                ctx,
                reqBase + 2,
                declineIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent answerIntent = new Intent(ctx, CampusCallActionReceiver.class);
        answerIntent.setAction(CampusCallActionReceiver.ACTION_CALL_ANSWER);
        answerIntent.putExtra("call_id", callId);
        PendingIntent answerPi = PendingIntent.getBroadcast(
                ctx,
                reqBase + 3,
                answerIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Person callerPerson = new Person.Builder()
                .setName(title)
                .setImportant(true)
                .build();

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_INCOMING_CALLS)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(Color.parseColor("#6654f5"))
                .setContentTitle(title)
                .setContentText(subtitle)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setOngoing(true)
                .setAutoCancel(false)
                .setTimeoutAfter(MAX_RING_MS)
                .setContentIntent(fullScreenPi)
                .setFullScreenIntent(fullScreenPi, true)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(callerPerson, declinePi, answerPi));

        try {
            nm.notify(notificationTagForCall(callId), notificationIdForCall(callId), builder.build());
        } catch (SecurityException ignored) {
        }

        startRinging(ctx, callId);
    }

    public static synchronized void startRinging(Context ctx, String callId) {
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
            } catch (Exception ignored) {
            }
        }

        if (ringerMode == AudioManager.RINGER_MODE_NORMAL || ringerMode == AudioManager.RINGER_MODE_VIBRATE) {
            try {
                Vibrator vib = null;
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
            } catch (Exception ignored) {
            }
        }

        if (timeoutRunnable != null) {
            MAIN.removeCallbacks(timeoutRunnable);
        }
        final Context appCtx = ctx.getApplicationContext();
        timeoutRunnable = () -> stopAll(appCtx, callId);
        MAIN.postDelayed(timeoutRunnable, MAX_RING_MS);
    }

    public static synchronized void stopAll(Context ctx, String callId) {
        if (callId == null || activeCallId == null || callId.equals(activeCallId)) {
            stopRingAudioOnly();
            activeCallId = null;
        }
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
}
