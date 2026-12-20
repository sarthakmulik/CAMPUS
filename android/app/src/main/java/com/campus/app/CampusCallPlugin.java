package com.campus.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Rational;
import android.view.WindowManager;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.List;

/**
 * Native Capacitor bridge for CAMPUS real-time calling on Android:
 *  - Persistent pending accepted-call resume across lock-screen unlock & process recreation
 *  - Foreground Service (camera|microphone) lifecycle + live ongoing notification sync
 *  - AudioFocus + MODE_IN_COMMUNICATION + speaker / earpiece / Bluetooth routing
 *  - Native Picture-in-Picture (PiP) state + remote actions for active video calls
 *  - Runtime permission orchestration (RECORD_AUDIO, CAMERA, POST_NOTIFICATIONS, full-screen intent)
 */
@CapacitorPlugin(
        name = "CampusCall",
        permissions = {
                @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone"),
                @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera"),
                @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
        }
)
public class CampusCallPlugin extends Plugin {

    public static final String ACTION_CALL_OPEN = "com.campus.app.ACTION_CALL_OPEN";
    private static final String PENDING_CALL_PREFS = "campus_pending_call";
    private static final long PENDING_CALL_TTL_MS = 60_000L;

    private static volatile CampusCallPlugin activeInstance = null;
    private static volatile String pendingAction = null;
    private static volatile String pendingCallId = null;

    // Live active call flags mirrored from JS so PiP & notification actions stay accurate
    private static volatile boolean activeCallLive = false;
    private static volatile String activeCallId = "";
    private static volatile boolean activeCallIsVideo = true;
    private static volatile boolean activeCallIsMuted = false;
    private static volatile boolean autoPipEnabled = true;

    private static AudioFocusRequest activeAudioFocusRequest = null;
    private static String currentAudioRoute = "speaker";

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        Intent launchIntent = getActivity() != null ? getActivity().getIntent() : null;
        if (launchIntent != null) {
            captureCallIntent(launchIntent);
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    public static boolean hasLiveWebView() {
        return activeInstance != null;
    }

    public static String getCurrentAudioRoute() {
        return currentAudioRoute;
    }

    public static boolean isActiveCallMuted() {
        return activeCallIsMuted;
    }

    public static boolean shouldEnterPipOnLeave() {
        return activeCallLive && activeCallIsVideo && autoPipEnabled && !activeCallId.isEmpty();
    }

    public static String getActiveCallId() {
        return activeCallId;
    }

    /**
     * Persists a minimal non-sensitive accepted-call reference so unlocking the
     * phone or process recreation always resumes the exact active call.
     */
    public static void persistPendingCallAction(Context ctx, String action, String callId) {
        if (ctx == null || action == null || callId == null || callId.isEmpty()) return;
        pendingAction = action;
        pendingCallId = callId;
        try {
            ctx.getApplicationContext()
                    .getSharedPreferences(PENDING_CALL_PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putString("action", action)
                    .putString("call_id", callId)
                    .putLong("ts_ms", System.currentTimeMillis())
                    .apply();
        } catch (Exception ignored) {
        }
    }

    public static void clearPendingCallAction(Context ctx, String callId) {
        if (callId == null || callId.isEmpty() || callId.equals(pendingCallId)) {
            pendingAction = null;
            pendingCallId = null;
        }
        if (ctx == null) return;
        try {
            SharedPreferences prefs = ctx.getApplicationContext()
                    .getSharedPreferences(PENDING_CALL_PREFS, Context.MODE_PRIVATE);
            String stored = prefs.getString("call_id", "");
            if (callId == null || callId.isEmpty() || callId.equals(stored)) {
                prefs.edit().clear().apply();
            }
        } catch (Exception ignored) {
        }
    }

    public static String[] getPersistedPendingCall(Context ctx) {
        if (pendingAction != null && pendingCallId != null) {
            return new String[]{ pendingAction, pendingCallId };
        }
        if (ctx == null) return null;
        try {
            SharedPreferences prefs = ctx.getApplicationContext()
                    .getSharedPreferences(PENDING_CALL_PREFS, Context.MODE_PRIVATE);
            String action = prefs.getString("action", "");
            String callId = prefs.getString("call_id", "");
            long ts = prefs.getLong("ts_ms", 0L);
            if (action.isEmpty() || callId.isEmpty()) return null;
            if (ts <= 0L || (System.currentTimeMillis() - ts) > PENDING_CALL_TTL_MS) {
                prefs.edit().clear().apply();
                return null;
            }
            return new String[]{ action, callId };
        } catch (Exception ignored) {
            return null;
        }
    }

    public static void captureCallIntent(Intent intent) {
        if (intent == null) return;
        String callId = intent.getStringExtra("call_id");
        String action = intent.getStringExtra("call_action");
        if (callId != null && !callId.isEmpty() && action != null && !action.isEmpty()) {
            dispatchOrQueueAction(action, callId);
        }
    }

    public static void dispatchOrQueueAction(String action, String callId) {
        CampusCallPlugin inst = activeInstance;
        if (inst != null) {
            JSObject payload = new JSObject();
            payload.put("action", action);
            payload.put("callId", callId);
            inst.notifyListeners("callAction", payload, true);
        } else {
            pendingAction = action;
            pendingCallId = callId;
        }
    }

    public static void dispatchAudioRouteChanged(String route) {
        CampusCallPlugin inst = activeInstance;
        if (inst != null) {
            JSObject payload = new JSObject();
            payload.put("route", route);
            inst.notifyListeners("audioRouteChanged", payload, true);
        }
    }

    public static void notifyPipModeChanged(boolean inPip) {
        CampusCallPlugin inst = activeInstance;
        if (inst != null) {
            JSObject payload = new JSObject();
            payload.put("inPip", inPip);
            inst.notifyListeners("pipModeChanged", payload, true);
        }
    }

    public static void flushPersistedPendingIfAny(Context ctx) {
        String[] pending = getPersistedPendingCall(ctx);
        if (pending == null) return;
        if (CampusCallRingManager.isCallTerminal(pending[1])) {
            clearPendingCallAction(ctx, pending[1]);
            return;
        }
        dispatchOrQueueAction(pending[0], pending[1]);
    }

    public static PictureInPictureParams buildPipParams(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ctx == null) return null;
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(9, 16));
        String cid = activeCallId;
        if (cid != null && !cid.isEmpty()) {
            List<RemoteAction> actions = new ArrayList<>();
            int reqBase = Math.abs(CampusCallRingManager.notificationIdForCall(cid)) * 10 + 50;

            Intent muteIntent = new Intent(ctx, CampusCallActionReceiver.class);
            muteIntent.setAction(CampusCallActionReceiver.ACTION_CALL_TOGGLE_MUTE);
            muteIntent.setData(Uri.parse("campus-call://" + cid + "/pip-mute"));
            muteIntent.putExtra("call_id", cid);
            PendingIntent mutePi = PendingIntent.getBroadcast(
                    ctx, reqBase + 1, muteIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            actions.add(new RemoteAction(
                    Icon.createWithResource(ctx, activeCallIsMuted ? R.drawable.ic_call_mic_off : R.drawable.ic_call_mic),
                    activeCallIsMuted ? "Unmute" : "Mute",
                    activeCallIsMuted ? "Unmute microphone" : "Mute microphone",
                    mutePi));

            Intent hangupIntent = new Intent(ctx, CampusCallActionReceiver.class);
            hangupIntent.setAction(CampusCallActionReceiver.ACTION_CALL_HANGUP);
            hangupIntent.setData(Uri.parse("campus-call://" + cid + "/pip-hangup"));
            hangupIntent.putExtra("call_id", cid);
            PendingIntent hangupPi = PendingIntent.getBroadcast(
                    ctx, reqBase + 2, hangupIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            actions.add(new RemoteAction(
                    Icon.createWithResource(ctx, R.drawable.ic_call_decline),
                    "End",
                    "End call",
                    hangupPi));

            builder.setActions(actions);
        }
        return builder.build();
    }

    @PluginMethod
    public void consumePendingCallAction(PluginCall call) {
        JSObject ret = new JSObject();
        String[] pending = getPersistedPendingCall(getContext());
        if (pending != null) {
            ret.put("action", pending[0]);
            ret.put("callId", pending[1]);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void confirmPendingCallHandled(PluginCall call) {
        String callId = call.getString("callId", "");
        clearPendingCallAction(getContext(), callId);
        call.resolve();
    }

    @PluginMethod
    public void startForegroundService(PluginCall call) {
        String callId = call.getString("callId", "");
        String label = call.getString("label", "Video call active");
        String route = call.getString("audioRoute", "speaker");
        boolean isMuted = Boolean.TRUE.equals(call.getBoolean("isMuted", false));
        boolean isVideo = Boolean.TRUE.equals(call.getBoolean("isVideo", true));

        activeCallLive = !callId.isEmpty();
        activeCallId = callId;
        activeCallIsMuted = isMuted;
        activeCallIsVideo = isVideo;

        Context ctx = getContext();
        if (!callId.isEmpty()) {
            CampusCallRingManager.stopAll(ctx, callId);
        }
        acquireAudioSession(ctx, route);
        CampusCallForegroundService.startForCall(ctx, callId, label, isMuted, isVideo, currentAudioRoute);
        call.resolve();
    }

    @PluginMethod
    public void updateOngoingNotification(PluginCall call) {
        String callId = call.getString("callId", activeCallId);
        String label = call.getString("label", "");
        boolean isMuted = Boolean.TRUE.equals(call.getBoolean("isMuted", activeCallIsMuted));
        boolean isVideo = Boolean.TRUE.equals(call.getBoolean("isVideo", activeCallIsVideo));
        String route = call.getString("audioRoute", currentAudioRoute);

        activeCallId = callId != null ? callId : "";
        activeCallIsMuted = isMuted;
        activeCallIsVideo = isVideo;
        if (route != null && !route.isEmpty()) {
            currentAudioRoute = route;
        }

        if (CampusCallForegroundService.isRunning() && !activeCallId.isEmpty()) {
            CampusCallForegroundService.updateState(getContext(), activeCallId, label, isMuted, isVideo, currentAudioRoute);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getActivity() != null && getActivity().isInPictureInPictureMode()) {
            try {
                PictureInPictureParams params = buildPipParams(getContext());
                if (params != null) getActivity().setPictureInPictureParams(params);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void setPipEnabled(PluginCall call) {
        autoPipEnabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        call.resolve();
    }

    @PluginMethod
    public void stopForegroundService(PluginCall call) {
        activeCallLive = false;
        activeCallId = "";
        activeCallIsMuted = false;
        Context ctx = getContext();
        CampusCallForegroundService.stopForCall(ctx);
        releaseAudioSession(ctx);
        setWindowWakeFlags(getActivity(), false);
        clearPendingCallAction(ctx, "");
        call.resolve();
    }

    @PluginMethod
    public void dismissIncomingNotification(PluginCall call) {
        String callId = call.getString("callId", "");
        CampusCallRingManager.stopAll(getContext(), callId);
        call.resolve();
    }

    @PluginMethod
    public void setLockScreenWake(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> setWindowWakeFlags(activity, enabled));
        }
        call.resolve();
    }

    @PluginMethod
    public void setAudioRoute(PluginCall call) {
        String route = call.getString("route", "speaker");
        applyAudioRoute(getContext(), route);
        if (CampusCallForegroundService.isRunning() && !activeCallId.isEmpty()) {
            CampusCallForegroundService.updateState(
                    getContext(), activeCallId, "", activeCallIsMuted, activeCallIsVideo, currentAudioRoute);
        }
        JSObject ret = new JSObject();
        ret.put("route", currentAudioRoute);
        call.resolve(ret);
    }

    public static String toggleSpeakerEarpieceStatic(Context ctx) {
        String next = "speaker".equals(currentAudioRoute) ? "earpiece" : "speaker";
        applyAudioRoute(ctx, next);
        dispatchAudioRouteChanged(currentAudioRoute);
        return currentAudioRoute;
    }

    public static void setMutedFromNative(boolean muted) {
        activeCallIsMuted = muted;
    }

    @PluginMethod
    public void getAvailableAudioRoutes(PluginCall call) {
        Context ctx = getContext();
        List<String> routes = new ArrayList<>();
        routes.add("speaker");
        routes.add("earpiece");
        if (hasBluetoothAudioDevice(ctx)) {
            routes.add("bluetooth");
        }
        JSObject ret = new JSObject();
        ret.put("current", currentAudioRoute);
        ret.put("routes", new JSArray(routes));
        call.resolve(ret);
    }

    @PluginMethod
    public void ensureCallPermissions(PluginCall call) {
        List<String> missing = new ArrayList<>();
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            missing.add("microphone");
        }
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            missing.add("camera");
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED) {
            missing.add("notifications");
        }
        if (missing.isEmpty()) {
            call.resolve(buildPermissionResult());
            return;
        }
        requestPermissionForAliases(missing.toArray(new String[0]), call, "onPermissionsResult");
    }

    @PermissionCallback
    private void onPermissionsResult(PluginCall call) {
        call.resolve(buildPermissionResult());
    }

    @PluginMethod
    public void openFullScreenIntentSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && getActivity() != null) {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                        Uri.parse("package:" + getContext().getPackageName()));
                getActivity().startActivity(intent);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        if (getActivity() != null) {
            try {
                Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
                getActivity().startActivity(intent);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void getCallNotificationStatus(PluginCall call) {
        JSObject obj = buildPermissionResult();
        obj.put("incomingChannelImportance", CampusCallRingManager.getIncomingChannelImportance(getContext()));
        obj.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(obj);
    }

    private JSObject buildPermissionResult() {
        JSObject obj = new JSObject();
        obj.put("microphone", getPermissionState("microphone") == PermissionState.GRANTED);
        obj.put("camera", getPermissionState("camera") == PermissionState.GRANTED);
        boolean notifOk = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || getPermissionState("notifications") == PermissionState.GRANTED;
        obj.put("notifications", notifOk);
        boolean fsiOk = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            NotificationManager nm = getContext().getSystemService(NotificationManager.class);
            fsiOk = nm == null || nm.canUseFullScreenIntent();
        }
        obj.put("fullScreenIntent", fsiOk);
        return obj;
    }

    private static void setWindowWakeFlags(Activity activity, boolean enabled) {
        if (activity == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                activity.setShowWhenLocked(enabled);
                activity.setTurnScreenOn(enabled);
            }
            if (enabled) {
                activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        } catch (Exception ignored) {
        }
    }

    public static void acquireAudioSession(Context ctx, String initialRoute) {
        if (ctx == null) return;
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return;

        try {
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build();
                activeAudioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                        .setAudioAttributes(attrs)
                        .build();
                am.requestAudioFocus(activeAudioFocusRequest);
            } else {
                am.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
            }
            applyAudioRoute(ctx, initialRoute);
        } catch (Exception ignored) {
        }
    }

    public static void releaseAudioSession(Context ctx) {
        if (ctx == null) return;
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                am.clearCommunicationDevice();
            } else {
                am.setSpeakerphoneOn(false);
                if (am.isBluetoothScoOn()) {
                    am.stopBluetoothSco();
                    am.setBluetoothScoOn(false);
                }
            }
            am.setMode(AudioManager.MODE_NORMAL);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activeAudioFocusRequest != null) {
                am.abandonAudioFocusRequest(activeAudioFocusRequest);
                activeAudioFocusRequest = null;
            }
        } catch (Exception ignored) {
        }
        currentAudioRoute = "speaker";
    }

    private static void applyAudioRoute(Context ctx, String requestedRoute) {
        if (ctx == null) return;
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return;
        String target = requestedRoute == null ? "speaker" : requestedRoute;

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                int targetType = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
                if ("earpiece".equals(target)) {
                    targetType = AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
                } else if ("bluetooth".equals(target)) {
                    targetType = AudioDeviceInfo.TYPE_BLUETOOTH_SCO;
                }

                List<AudioDeviceInfo> devices = am.getAvailableCommunicationDevices();
                AudioDeviceInfo chosen = null;
                for (AudioDeviceInfo dev : devices) {
                    if (dev.getType() == targetType) {
                        chosen = dev;
                        break;
                    }
                    if ("bluetooth".equals(target) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                            && dev.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                        chosen = dev;
                        break;
                    }
                }
                if (chosen != null) {
                    am.setCommunicationDevice(chosen);
                    currentAudioRoute = target;
                    return;
                }
            }

            if ("earpiece".equals(target)) {
                am.setSpeakerphoneOn(false);
                currentAudioRoute = "earpiece";
            } else {
                am.setSpeakerphoneOn(true);
                currentAudioRoute = "speaker";
            }
        } catch (Exception ignored) {
        }
    }

    private static boolean hasBluetoothAudioDevice(Context ctx) {
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return false;
        for (AudioDeviceInfo dev : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            int t = dev.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                    || t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                    || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t == AudioDeviceInfo.TYPE_BLE_HEADSET)) {
                return true;
            }
        }
        return false;
    }
}
