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
 */
public class CampusCallForegroundService extends Service {

    public static final String ACTION_START = "com.campus.app.ACTION_START_CALL_FGS";
    public static final String ACTION_STOP = "com.campus.app.ACTION_STOP_CALL_FGS";
    public static final String EXTRA_CALL_ID = "call_id";
    public static final String EXTRA_LABEL = "call_label";

    private static final String CHANNEL_ID = "campus_calls_ongoing";
    private static final int NOTIFICATION_ID = 4092;
    private static volatile boolean running = false;

    private PowerManager.WakeLock cpuWakeLock = null;

    public static boolean isRunning() {
        return running;
    }

    public static void startForCall(Context context, String callId, String label) {
        if (context == null) return;
        Intent intent = new Intent(context, CampusCallForegroundService.class);
        intent.setAction(ACTION_START);
        if (callId != null && !callId.trim().isEmpty()) {
            intent.putExtra(EXTRA_CALL_ID, callId.trim());
        }
        if (label != null && !label.trim().isEmpty()) {
            intent.putExtra(EXTRA_LABEL, label.trim());
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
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
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        ensureChannel();
        String callId = intent != null ? intent.getStringExtra(EXTRA_CALL_ID) : null;
        String label = intent != null ? intent.getStringExtra(EXTRA_LABEL) : null;
        if (label == null || label.trim().isEmpty()) {
            label = "CAMPUS video call in progress";
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setAction(CampusCallPlugin.ACTION_CALL_OPEN);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (callId != null) openIntent.putExtra("call_id", callId);
        openIntent.putExtra("call_action", "open");
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                NOTIFICATION_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent hangupIntent = new Intent(this, CampusCallActionReceiver.class);
        hangupIntent.setAction(CampusCallActionReceiver.ACTION_CALL_HANGUP);
        if (callId != null) hangupIntent.putExtra("call_id", callId);
        PendingIntent hangupPi = PendingIntent.getBroadcast(
                this,
                NOTIFICATION_ID + 1,
                hangupIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder nb = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(Color.parseColor("#6654f5"))
                .setSubText("CAMPUS")
                .setContentTitle("CAMPUS Call")
                .setContentText(label)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setUsesChronometer(true)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(contentIntent);

        boolean styled = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                Person callPerson = new Person.Builder()
                        .setName(label)
                        .setImportant(true)
                        .build();
                nb.setStyle(NotificationCompat.CallStyle
                        .forOngoingCall(callPerson, hangupPi)
                        .setIsVideo(true));
                styled = true;
            } catch (Throwable t) {
                Log.w("CampusCallFgs", "Ongoing CallStyle fallback: " + t.getMessage());
            }
        }
        if (!styled) {
            nb.addAction(R.drawable.ic_call_decline, "Hang up", hangupPi);
        }
        Notification notification = nb.build();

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
                    // Android 14+ rejects FGS camera|microphone without runtime permission
                    Log.w("CampusCallFgs", "Skipping call FGS start: no mic/camera permission granted");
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
            Log.w("CampusCallFgs", "Call FGS SecurityException: " + e.getMessage());
            releaseWakeLock();
            running = false;
            stopSelf();
        } catch (RuntimeException e) {
            // Includes ForegroundServiceStartNotAllowedException on API 31+
            Log.w("CampusCallFgs", "Call FGS start not allowed: " + e.getMessage());
            releaseWakeLock();
            running = false;
            stopSelf();
        }
        return START_NOT_STICKY;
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
        channel.setDescription("Keeps voice and video calls running cleanly while multitasking.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }
}
