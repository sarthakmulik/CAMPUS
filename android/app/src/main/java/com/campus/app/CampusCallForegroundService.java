package com.campus.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.content.ContextCompat;

/**
 * Foreground Service started ONLY while an active CAMPUS voice/video call is
 * connecting or in progress so Android 14+ (API 34+) keeps camera, microphone,
 * and WebRTC networking alive across screen-locks and background navigation.
 * Supports live in-place updates for Mute/Unmute, Speaker/Earpiece, and status.
 */
public class CampusCallForegroundService extends Service {

    private static final String TAG = "CampusCallFgs";

    public static final String ACTION_START = "com.campus.app.ACTION_START_CALL_FGS";
    public static final String ACTION_UPDATE = "com.campus.app.ACTION_UPDATE_CALL_FGS";
    public static final String ACTION_STOP = "com.campus.app.ACTION_STOP_CALL_FGS";
    public static final String EXTRA_CALL_ID = "call_id";
    public static final String EXTRA_LABEL = "call_label";
    public static final String EXTRA_IS_MUTED = "is_muted";
    public static final String EXTRA_IS_VIDEO = "is_video";
    public static final String EXTRA_AUDIO_ROUTE = "audio_route";

    private static final String CHANNEL_ID = "campus_calls_ongoing";
    private static final int NOTIFICATION_ID = 4092;
    private static volatile boolean running = false;

    private PowerManager.WakeLock cpuWakeLock = null;
    private String lastLabel = "CAMPUS call in progress";
    private String lastCallId = "";
    private boolean lastMuted = false;
    private boolean lastVideo = true;
    private String lastRoute = "speaker";
    private long startedAtMs = 0L;

    public static boolean isRunning() {
        return running;
    }

    public static void startForCall(
            Context context,
            String callId,
            String label,
            boolean isMuted,
            boolean isVideo,
            String audioRoute
    ) {
        if (context == null) return;
        Intent intent = new Intent(context, CampusCallForegroundService.class);
        intent.setAction(ACTION_START);
        if (callId != null && !callId.trim().isEmpty()) {
            intent.putExtra(EXTRA_CALL_ID, callId.trim());
        }
        if (label != null && !label.trim().isEmpty()) {
            intent.putExtra(EXTRA_LABEL, label.trim());
        }
        intent.putExtra(EXTRA_IS_MUTED, isMuted);
        intent.putExtra(EXTRA_IS_VIDEO, isVideo);
        intent.putExtra(EXTRA_AUDIO_ROUTE, audioRoute != null ? audioRoute : "speaker");
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Exception e) {
            Log.w(TAG, "Unable to start call FGS: " + e.getMessage());
        }
    }

    public static void updateState(
            Context context,
            String callId,
            String label,
            boolean isMuted,
            boolean isVideo,
            String audioRoute
    ) {
        if (context == null || !running) return;
        Intent intent = new Intent(context, CampusCallForegroundService.class);
        intent.setAction(ACTION_UPDATE);
        if (callId != null && !callId.trim().isEmpty()) {
            intent.putExtra(EXTRA_CALL_ID, callId.trim());
        }
        if (label != null && !label.trim().isEmpty()) {
            intent.putExtra(EXTRA_LABEL, label.trim());
        }
        intent.putExtra(EXTRA_IS_MUTED, isMuted);
        intent.putExtra(EXTRA_IS_VIDEO, isVideo);
        intent.putExtra(EXTRA_AUDIO_ROUTE, audioRoute != null ? audioRoute : "speaker");
        try {
            context.startService(intent);
        } catch (Exception ignored) {
        }
    }

    public static void stopForCall(Context context) {
        if (context == null) return;
        Intent intent = new Intent(context, CampusCallForegroundService.class);
        intent.setAction(ACTION_STOP);
        try {
            context.stopService(intent);
        } catch (Exception ignored) {
        }
        running = false;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            releaseWakeLock();
            running = false;
            startedAtMs = 0L;
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        ensureChannel();
        if (intent != null) {
            String cid = intent.getStringExtra(EXTRA_CALL_ID);
            if (cid != null && !cid.trim().isEmpty()) lastCallId = cid.trim();
            String lbl = intent.getStringExtra(EXTRA_LABEL);
            if (lbl != null && !lbl.trim().isEmpty()) lastLabel = lbl.trim();
            if (intent.hasExtra(EXTRA_IS_MUTED)) lastMuted = intent.getBooleanExtra(EXTRA_IS_MUTED, lastMuted);
            if (intent.hasExtra(EXTRA_IS_VIDEO)) lastVideo = intent.getBooleanExtra(EXTRA_IS_VIDEO, lastVideo);
            String rt = intent.getStringExtra(EXTRA_AUDIO_ROUTE);
            if (rt != null && !rt.trim().isEmpty()) lastRoute = rt.trim();
        }
        if (startedAtMs <= 0L) {
            startedAtMs = System.currentTimeMillis();
        }

        Notification notification = buildOngoingNotification();

        if (intent != null && ACTION_UPDATE.equals(intent.getAction()) && running) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                try {
                    nm.notify(NOTIFICATION_ID, notification);
                } catch (SecurityException ignored) {
                }
            }
            return START_NOT_STICKY;
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                int types = 0;
                if (hasPerm(Manifest.permission.RECORD_AUDIO)) {
                    types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                }
                if (hasPerm(Manifest.permission.CAMERA)) {
                    types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
                }
                if (types == 0) {
                    Log.w(TAG, "Skipping call FGS start: no mic/camera permission granted");
                    stopSelf();
                    return START_NOT_STICKY;
                }
                startForeground(NOTIFICATION_ID, notification, types);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE | ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            acquireWakeLock();
            running = true;
        } catch (SecurityException e) {
            Log.w(TAG, "Call FGS SecurityException: " + e.getMessage());
            releaseWakeLock();
            running = false;
            stopSelf();
        } catch (RuntimeException e) {
            Log.w(TAG, "Call FGS start not allowed: " + e.getMessage());
            releaseWakeLock();
            running = false;
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private Notification buildOngoingNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setAction(CampusCallPlugin.ACTION_CALL_OPEN);
        openIntent.setData(Uri.parse("campus-call://" + (lastCallId.isEmpty() ? "active" : lastCallId) + "/open"));
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (!lastCallId.isEmpty()) openIntent.putExtra("call_id", lastCallId);
        openIntent.putExtra("call_action", "open");
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, NOTIFICATION_ID, openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent hangupIntent = new Intent(this, CampusCallActionReceiver.class);
        hangupIntent.setAction(CampusCallActionReceiver.ACTION_CALL_HANGUP);
        hangupIntent.setData(Uri.parse("campus-call://" + (lastCallId.isEmpty() ? "active" : lastCallId) + "/hangup"));
        if (!lastCallId.isEmpty()) hangupIntent.putExtra("call_id", lastCallId);
        PendingIntent hangupPi = PendingIntent.getBroadcast(
                this, NOTIFICATION_ID + 1, hangupIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent muteIntent = new Intent(this, CampusCallActionReceiver.class);
        muteIntent.setAction(CampusCallActionReceiver.ACTION_CALL_TOGGLE_MUTE);
        muteIntent.setData(Uri.parse("campus-call://" + (lastCallId.isEmpty() ? "active" : lastCallId) + "/mute"));
        if (!lastCallId.isEmpty()) muteIntent.putExtra("call_id", lastCallId);
        PendingIntent mutePi = PendingIntent.getBroadcast(
                this, NOTIFICATION_ID + 2, muteIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent speakerIntent = new Intent(this, CampusCallActionReceiver.class);
        speakerIntent.setAction(CampusCallActionReceiver.ACTION_CALL_TOGGLE_SPEAKER);
        speakerIntent.setData(Uri.parse("campus-call://" + (lastCallId.isEmpty() ? "active" : lastCallId) + "/speaker"));
        if (!lastCallId.isEmpty()) speakerIntent.putExtra("call_id", lastCallId);
        PendingIntent speakerPi = PendingIntent.getBroadcast(
                this, NOTIFICATION_ID + 3, speakerIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String routeLabel = "bluetooth".equals(lastRoute) ? "Bluetooth" : ("earpiece".equals(lastRoute) ? "Earpiece" : "Speaker");
        String statusLine = lastLabel + " • " + (lastMuted ? "Muted" : "Mic on") + " • " + routeLabel;

        NotificationCompat.Builder nb = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(Color.parseColor("#6654f5"))
                .setSubText("CAMPUS")
                .setContentTitle(lastLabel)
                .setContentText(statusLine)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setWhen(startedAtMs)
                .setUsesChronometer(true)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(contentIntent);

        // Quick controls: Mute/Unmute + Speaker/Earpiece (CallStyle shows End call automatically on API 31+)
        nb.addAction(
                lastMuted ? R.drawable.ic_call_mic_off : R.drawable.ic_call_mic,
                lastMuted ? "Unmute" : "Mute",
                mutePi);
        nb.addAction(
                R.drawable.ic_call_speaker,
                "speaker".equals(lastRoute) ? "Earpiece" : "Speaker",
                speakerPi);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                Person callPerson = new Person.Builder()
                        .setName(lastLabel)
                        .setImportant(true)
                        .build();
                nb.setStyle(NotificationCompat.CallStyle
                        .forOngoingCall(callPerson, hangupPi)
                        .setIsVideo(lastVideo));
                return nb.build();
            } catch (Throwable t) {
                Log.w(TAG, "Ongoing CallStyle fallback: " + t.getMessage());
            }
        }
        nb.addAction(R.drawable.ic_call_decline, "End call", hangupPi);
        return nb.build();
    }

    private boolean hasPerm(String permission) {
        return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void acquireWakeLock() {
        if (cpuWakeLock != null && cpuWakeLock.isHeld()) return;
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                cpuWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "campus:ActiveCallCpu");
                cpuWakeLock.setReferenceCounted(false);
                cpuWakeLock.acquire(4 * 60 * 60 * 1000L);
            }
        } catch (Exception ignored) {
        }
    }

    private void releaseWakeLock() {
        if (cpuWakeLock != null) {
            try {
                if (cpuWakeLock.isHeld()) cpuWakeLock.release();
            } catch (Exception ignored) {
            }
            cpuWakeLock = null;
        }
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        running = false;
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Ongoing Calls",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps voice and video calls running cleanly with quick Mute, Speaker & End controls.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }
}
