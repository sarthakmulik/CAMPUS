package com.campus.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.os.Build;
import android.os.IBinder;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * Lightweight Foreground Service started ONLY while an active location match
 * is in progress so brief screen-locks or app switches do not drop GNSS lock.
 */
public class CampusLocationForegroundService extends Service {

    public static final String ACTION_START = "com.campus.app.ACTION_START_MATCH_GPS";
    public static final String ACTION_STOP = "com.campus.app.ACTION_STOP_MATCH_GPS";
    public static final String EXTRA_LABEL = "match_label";

    private static final String CHANNEL_ID = "campus_match_location";
    private static final int NOTIFICATION_ID = 4088;
    private static volatile boolean running = false;

    public static boolean isRunning() {
        return running;
    }

    public static void startForMatch(Context context, String label) {
        if (context == null) return;
        Intent intent = new Intent(context, CampusLocationForegroundService.class);
        intent.setAction(ACTION_START);
        if (label != null && !label.trim().isEmpty()) {
            intent.putExtra(EXTRA_LABEL, label.trim());
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void stopForMatch(Context context) {
        if (context == null) return;
        Intent intent = new Intent(context, CampusLocationForegroundService.class);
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
            running = false;
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        ensureChannel();
        String label = intent != null ? intent.getStringExtra(EXTRA_LABEL) : null;
        if (label == null || label.trim().isEmpty()) {
            label = "Live GPS match tracking active";
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                NOTIFICATION_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(Color.parseColor("#6654f5"))
                .setContentTitle("CAMPUS Live Match")
                .setContentText(label)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(contentIntent)
                .build();

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            running = true;
        } catch (SecurityException e) {
            running = false;
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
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
                "Live Match GPS",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps precise GPS active while playing a CAMPUS Manhunt match.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }
}
