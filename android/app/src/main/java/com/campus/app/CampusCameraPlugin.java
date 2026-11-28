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
 * Native CameraX bridge for CAMPUS Chats.
 * Launches CampusCameraActivity with hardware preview, 9:16 image capture,
 * hardware H.264/AAC MP4 recording (hold shutter + slide zoom), and View-Once option.
 */
@CapacitorPlugin(name = "CampusCamera")
public class CampusCameraPlugin extends Plugin {

    @PluginMethod
    public void open(PluginCall call) {
        String peerName = call.getString("peerName", "Chat");
        Intent intent = new Intent(getContext(), CampusCameraActivity.class);
        intent.putExtra(CampusCameraActivity.EXTRA_PEER_NAME, peerName);
        startActivityForResult(call, intent, "handleCameraResult");
    }

    @ActivityCallback
    private void handleCameraResult(PluginCall call, ActivityResult result) {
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
        call.resolve(ret);
    }
}
