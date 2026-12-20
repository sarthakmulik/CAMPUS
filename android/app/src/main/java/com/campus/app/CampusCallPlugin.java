package com.campus.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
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
 *  - Foreground Service (camera|microphone) lifecycle
 *  - AudioFocus + MODE_IN_COMMUNICATION + speaker / earpiece / Bluetooth routing
 *  - Full-screen / notification tap intent queueing across cold launches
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

    private static volatile CampusCallPlugin activeInstance = null;
    private static volatile String pendingAction = null;
    private static volatile String pendingCallId = null;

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
            pendingAction = null;
            pendingCallId = null;
        } else {
            pendingAction = action;
            pendingCallId = callId;
        }
    }

    @PluginMethod
    public void consumePendingCallAction(PluginCall call) {
        JSObject ret = new JSObject();
        if (pendingAction != null && pendingCallId != null) {
            ret.put("action", pendingAction);
            ret.put("callId", pendingCallId);
            pendingAction = null;
            pendingCallId = null;
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void startForegroundService(PluginCall call) {
        String callId = call.getString("callId", "");
        String label = call.getString("label", "Video call active");
        String route = call.getString("audioRoute", "speaker");

        Context ctx = getContext();
        if (!callId.isEmpty()) {
            CampusCallRingManager.stopAll(ctx, callId);
        }
        CampusCallForegroundService.startForCall(ctx, callId, label);
        acquireAudioSession(ctx, route);
        call.resolve();
    }

    @PluginMethod
    public void stopForegroundService(PluginCall call) {
        Context ctx = getContext();
        CampusCallForegroundService.stopForCall(ctx);
        releaseAudioSession(ctx);
        setWindowWakeFlags(getActivity(), false);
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
        JSObject ret = new JSObject();
        ret.put("route", currentAudioRoute);
        call.resolve(ret);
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

            // Legacy / fallback routing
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
