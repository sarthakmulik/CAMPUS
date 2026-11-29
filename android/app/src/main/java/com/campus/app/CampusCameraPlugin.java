package com.campus.app;

import android.app.Activity;
import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native CameraX bridge for CAMPUS Chats and Post / Reel creation.
 * Launches CampusCameraActivity with hardware preview, 9:16 image capture,
 * hardware H.264/AAC MP4 recording (tap/hold shutter + slide zoom), and review UI.
 */
@CapacitorPlugin(name = "CampusCamera")
public class CampusCameraPlugin extends Plugin {

    private volatile boolean launchInFlight = false;

    @PluginMethod
    public void open(PluginCall call) {
        if (launchInFlight) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        launchInFlight = true;
        String mode = call.getString("mode", "chat");
        String peerName = call.getString("peerName", "Chat");
        String initialMedia = call.getString("initialMedia", "both");

        Intent intent = new Intent(getContext(), CampusCameraActivity.class);
        intent.putExtra(CampusCameraActivity.EXTRA_MODE, mode);
        intent.putExtra(CampusCameraActivity.EXTRA_PEER_NAME, peerName);
        intent.putExtra(CampusCameraActivity.EXTRA_INITIAL_MEDIA, initialMedia);
        try {
            startActivityForResult(call, intent, "handleCameraResult");
        } catch (Exception e) {
            launchInFlight = false;
            call.reject("Could not launch camera.", e);
        }
    }

    @ActivityCallback
    private void handleCameraResult(PluginCall call, ActivityResult result) {
        launchInFlight = false;
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        JSObject ret = new JSObject();
        ret.put("cancelled", false);
        ret.put("filePath", data.getStringExtra(CampusCameraActivity.RESULT_FILE_PATH));
        ret.put("mime", data.getStringExtra(CampusCameraActivity.RESULT_MIME));
        ret.put("name", data.getStringExtra(CampusCameraActivity.RESULT_NAME));
        ret.put("size", data.getLongExtra(CampusCameraActivity.RESULT_SIZE, 0L));
        ret.put("caption", data.getStringExtra(CampusCameraActivity.RESULT_CAPTION));
        ret.put("viewOnce", data.getBooleanExtra(CampusCameraActivity.RESULT_VIEW_ONCE, false));
        ret.put("attachOnly", data.getBooleanExtra(CampusCameraActivity.RESULT_ATTACH_ONLY, false));
        ret.put("mediaKind", data.getStringExtra(CampusCameraActivity.RESULT_MEDIA_KIND));
        call.resolve(ret);
    }
}
