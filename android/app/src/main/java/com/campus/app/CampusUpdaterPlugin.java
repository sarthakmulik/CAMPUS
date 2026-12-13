package com.campus.app;

import android.app.Activity;
import android.webkit.WebView;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Capacitor plugin companion for CampusUpdateBridge.
 *
 * Registered BEFORE super.onCreate() so Capacitor calls load() BEFORE
 * Bridge.loadWebView() starts loading index.html, eliminating any race
 * condition with WebView.addJavascriptInterface().
 */
@CapacitorPlugin(name = "CampusUpdater")
public class CampusUpdaterPlugin extends Plugin {

    @Override
    public void load() {
        super.load();
        Activity activity = getActivity();
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (activity != null && web != null) {
            if (activity instanceof MainActivity) {
                ((MainActivity) activity).ensureNativeBridgesAttached(web);
            } else {
                CampusUpdateBridge.attach(activity, web);
            }
        }
    }

    private CampusUpdateBridge ensureBridge() {
        Activity activity = getActivity();
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (activity == null || web == null) return null;
        return CampusUpdateBridge.attach(activity, web);
    }

    @PluginMethod
    public void getAppVersionInfo(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b == null) {
            call.reject("Updater bridge unavailable.");
            return;
        }
        try {
            JSObject ret = new JSObject(b.getAppVersionInfo());
            call.resolve(ret);
        } catch (Throwable err) {
            call.reject("Could not read version info.", err instanceof Exception ? (Exception) err : null);
        }
    }

    @PluginMethod
    public void checkRemoteManifest(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b == null) {
            call.reject("Updater bridge unavailable.");
            return;
        }
        String urlsJson = call.getString("urlsJson", "[]");
        String requestId = call.getString("requestId", "");
        b.checkRemoteManifest(urlsJson, requestId);
        call.resolve();
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b == null) {
            call.reject("Updater bridge unavailable.");
            return;
        }
        String apkUrl = call.getString("apkUrl", "");
        String expectedSha256 = call.getString("expectedSha256", "");
        long targetVersionCode = call.getLong("targetVersionCode", 0L);
        b.downloadAndInstall(apkUrl, expectedSha256, targetVersionCode);
        call.resolve();
    }

    @PluginMethod
    public void downloadAndApplyOta(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b == null) {
            call.reject("Updater bridge unavailable.");
            return;
        }
        String url = call.getString("otaUrl", "");
        String sha = call.getString("expectedSha256", "");
        long code = call.getLong("targetBundleCode", 0L);
        String ver = call.getString("targetBundleVersion", "");
        b.downloadAndApplyOta(url, sha, code, ver);
        call.resolve();
    }

    @PluginMethod
    public void confirmOtaBootHealthy(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.confirmOtaBootHealthy();
        call.resolve();
    }

    @PluginMethod
    public void reloadIntoLatestBundle(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.reloadIntoLatestBundle();
        call.resolve();
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.cancelDownload();
        call.resolve();
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.openInstallPermissionSettings();
        call.resolve();
    }

    @PluginMethod
    public void openAppPermissionSettings(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.openAppPermissionSettings();
        call.resolve();
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        CampusUpdateBridge b = ensureBridge();
        if (b != null) b.openNotificationSettings();
        call.resolve();
    }
}
