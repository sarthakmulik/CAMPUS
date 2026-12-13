package com.campus.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.content.FileProvider;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Native Android updater bridge supporting:
 * - Layer A: Signed GitHub Releases APK download, SHA-256 verification, and FileProvider install.
 * - Layer B: Silent background Capacitor OTA web-bundle download, SHA-256 verification,
 *            Zip-Slip-guarded extraction, CAP_SERVER_PATH switching, and 2-strike auto-rollback.
 */
public final class CampusUpdateBridge {

    private static final String REPO_RELEASE_PREFIX = "/sarthakmulik/CAMPUS/releases/";
    private static final String REPO_RAW_PREFIX = "/sarthakmulik/CAMPUS/";
    private static final String REPO_JSDELIVR_PREFIX = "/gh/sarthakmulik/CAMPUS@";
    private static final int MANIFEST_CONNECT_TIMEOUT_MS = 5000;
    private static final int MANIFEST_READ_TIMEOUT_MS = 6500;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_REDIRECTS = 6;
    private static final int MAX_MANIFEST_BYTES = 128 * 1024;
    private static final long MAX_OTA_UNCOMPRESSED_BYTES = 64L * 1024L * 1024L;
    private static final int MAX_OTA_ZIP_ENTRIES = 2500;

    private static final String OTA_PREFS = "campus_ota_state";
    private static final String KEY_ACTIVE_CODE = "active_bundle_code";
    private static final String KEY_ACTIVE_VERSION = "active_bundle_version";
    private static final String KEY_ACTIVE_PATH = "active_bundle_path";
    private static final String KEY_PENDING_VERIFY_CODE = "pending_verify_code";
    private static final String KEY_PENDING_BOOT_ATTEMPTS = "pending_boot_attempts";
    private static final String KEY_QUARANTINED_CODE = "quarantined_bundle_code";

    private static volatile CampusUpdateBridge activeInstance = null;

    private final Activity activity;
    private final WebView webView;
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "campus-updater");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService manifestExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "campus-manifest-check");
        t.setDaemon(true);
        return t;
    });

    /**
     * Attaches (or reuses) CampusUpdateBridge on the given WebView idempotently.
     * Safe to invoke both from CampusUpdaterPlugin.load() (pre-URL load) and MainActivity.onCreate().
     */
    public static synchronized CampusUpdateBridge attach(Activity activity, WebView webView) {
        CampusUpdateBridge cur = activeInstance;
        if (cur != null && cur.activity == activity && cur.webView == webView) {
            return cur;
        }
        if (cur != null) {
            cur.shutdown();
        }
        CampusUpdateBridge created = new CampusUpdateBridge(activity, webView);
        webView.addJavascriptInterface(created, "CampusUpdateBridge");
        activeInstance = created;
        return created;
    }

    private final AtomicBoolean activeDownload = new AtomicBoolean(false);
    private final AtomicBoolean activeOtaDownload = new AtomicBoolean(false);
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong(0);

    private final long bootActiveBundleCode;
    private final String bootActiveBundleVersion;
    private final String bootActiveBundlePath;

    private volatile File pendingInstallFile = null;
    private volatile String pendingInstallSha = null;
    private volatile boolean awaitingPermissionReturn = false;

    /**
     * Must run in MainActivity.onCreate() BEFORE super.onCreate() so Capacitor's Bridge
     * reads the validated (or rolled-back) CAP_SERVER_PATH on startup.
     */
    public static void prepareOtaBeforeBoot(Context context) {
        if (context == null) return;
        try {
            long installedCode = readInstalledVersionCode(context);
            SharedPreferences capPrefs = context.getSharedPreferences(
                    com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME,
                    Context.MODE_PRIVATE);
            SharedPreferences otaPrefs = context.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);

            String capPath = capPrefs.getString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "");
            long activeCode = otaPrefs.getLong(KEY_ACTIVE_CODE, 0L);
            String activePath = otaPrefs.getString(KEY_ACTIVE_PATH, "");
            long pendingVerify = otaPrefs.getLong(KEY_PENDING_VERIFY_CODE, 0L);
            int attempts = otaPrefs.getInt(KEY_PENDING_BOOT_ATTEMPTS, 0);

            // If a newer native APK was installed (or active OTA isn't strictly newer), revert to built-in APK bundle.
            if (activeCode > 0 && installedCode > 0 && activeCode <= installedCode) {
                rollbackOtaPrefs(capPrefs, otaPrefs, 0L);
                return;
            }

            if (capPath == null || capPath.isEmpty()) {
                if (activeCode > 0 || pendingVerify > 0) {
                    rollbackOtaPrefs(capPrefs, otaPrefs, 0L);
                }
                return;
            }

            File bundleDir = new File(capPath);
            boolean dirOk = !activePath.isEmpty()
                    && capPath.equals(activePath)
                    && isValidOtaDir(bundleDir);

            if (!dirOk) {
                long badCode = pendingVerify > 0 ? pendingVerify : activeCode;
                rollbackOtaPrefs(capPrefs, otaPrefs, badCode);
                return;
            }

            if (pendingVerify > 0) {
                if (attempts >= 2) {
                    // Quarantine broken bundle so Bridge loads cleanly from built-in APK assets.
                    rollbackOtaPrefs(capPrefs, otaPrefs, pendingVerify);
                    return;
                }
                otaPrefs.edit().putInt(KEY_PENDING_BOOT_ATTEMPTS, attempts + 1).commit();
            }
        } catch (Throwable ignored) {
        }
    }

    private static void rollbackOtaPrefs(SharedPreferences capPrefs, SharedPreferences otaPrefs, long quarantineCode) {
        capPrefs.edit()
                .putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "")
                .commit();
        SharedPreferences.Editor ed = otaPrefs.edit()
                .putLong(KEY_ACTIVE_CODE, 0L)
                .putString(KEY_ACTIVE_VERSION, "")
                .putString(KEY_ACTIVE_PATH, "")
                .putLong(KEY_PENDING_VERIFY_CODE, 0L)
                .putInt(KEY_PENDING_BOOT_ATTEMPTS, 0);
        if (quarantineCode > 0) {
            ed.putLong(KEY_QUARANTINED_CODE, quarantineCode);
        }
        ed.commit();
    }

    public CampusUpdateBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;

        SharedPreferences capPrefs = activity.getSharedPreferences(
                com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME,
                Context.MODE_PRIVATE);
        SharedPreferences otaPrefs = activity.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);
        String capPath = capPrefs.getString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "");
        long activeCode = otaPrefs.getLong(KEY_ACTIVE_CODE, 0L);
        String activeVersion = otaPrefs.getString(KEY_ACTIVE_VERSION, "");
        String activePath = otaPrefs.getString(KEY_ACTIVE_PATH, "");

        if (capPath != null && !capPath.isEmpty() && capPath.equals(activePath) && activeCode > 0) {
            this.bootActiveBundleCode = activeCode;
            this.bootActiveBundleVersion = activeVersion != null ? activeVersion : "";
            this.bootActiveBundlePath = activePath;
        } else {
            this.bootActiveBundleCode = 0L;
            this.bootActiveBundleVersion = "";
            this.bootActiveBundlePath = "";
        }

        cleanupStaleStorage();
    }

    @JavascriptInterface
    public String getAppVersionInfo() {
        JSONObject out = new JSONObject();
        try {
            PackageInfo info = getCurrentPackageInfo(activity);
            long code = 0;
            String name = "";
            if (info != null) {
                code = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                        ? info.getLongVersionCode()
                        : info.versionCode;
                name = info.versionName != null ? info.versionName : "";
            }
            SharedPreferences otaPrefs = activity.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);
            out.put("versionCode", code);
            out.put("versionName", name);
            out.put("packageName", activity.getPackageName());
            out.put("canRequestPackageInstalls", canInstallPackages());
            out.put("sdkInt", Build.VERSION.SDK_INT);
            out.put("deviceModel", formatDeviceModel());
            out.put("androidRelease", Build.VERSION.RELEASE != null ? Build.VERSION.RELEASE : "");
            out.put("runningOtaBundleCode", bootActiveBundleCode);
            out.put("runningOtaBundleVersion", bootActiveBundleVersion);
            out.put("stagedOtaBundleCode", otaPrefs.getLong(KEY_ACTIVE_CODE, 0L));
            out.put("stagedOtaBundleVersion", otaPrefs.getString(KEY_ACTIVE_VERSION, ""));
            out.put("quarantinedOtaBundleCode", otaPrefs.getLong(KEY_QUARANTINED_CODE, 0L));
        } catch (Throwable ignored) {}
        return out.toString();
    }

    @JavascriptInterface
    public boolean canInstallPackages() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            return activity.getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {
            return false;
        }
    }

    @JavascriptInterface
    public void confirmOtaBootHealthy() {
        try {
            SharedPreferences otaPrefs = activity.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);
            if (otaPrefs.getLong(KEY_PENDING_VERIFY_CODE, 0L) != 0L || otaPrefs.getInt(KEY_PENDING_BOOT_ATTEMPTS, 0) != 0) {
                otaPrefs.edit()
                        .putLong(KEY_PENDING_VERIFY_CODE, 0L)
                        .putInt(KEY_PENDING_BOOT_ATTEMPTS, 0)
                        .apply();
            }
        } catch (Throwable ignored) {}
    }

    @JavascriptInterface
    public void reloadIntoLatestBundle() {
        activity.runOnUiThread(() -> {
            try {
                activity.recreate();
            } catch (Throwable ignored) {}
        });
    }

    /**
     * Fetches the remote android-version.json manifest natively (bypassing WebView CORS limits)
     * concurrently across candidate endpoints, choosing the freshest valid versionCode.
     */
    @JavascriptInterface
    public void checkRemoteManifest(final String urlsJson, final String requestId) {
        manifestExecutor.execute(() -> {
            String lastError = "Unable to check for updates.";
            final List<JSONObject> results = Collections.synchronizedList(new ArrayList<>());
            final List<String> errors = Collections.synchronizedList(new ArrayList<>());
            try {
                JSONArray rawList = new JSONArray(urlsJson != null ? urlsJson : "[]");
                List<String> trusted = new ArrayList<>();
                for (int i = 0; i < rawList.length(); i++) {
                    String candidate = rawList.optString(i, "").trim();
                    if (isTrustedManifestUrl(candidate)) trusted.add(candidate);
                }
                if (!trusted.isEmpty()) {
                    CountDownLatch latch = new CountDownLatch(trusted.size());
                    for (int idx = 0; idx < trusted.size(); idx++) {
                        final String url = trusted.get(idx);
                        final int order = idx;
                        manifestExecutor.execute(() -> {
                            try {
                                String body = httpGetString(url, true);
                                if (body != null && !body.trim().isEmpty()) {
                                    JSONObject parsed = new JSONObject(body);
                                    if (parsed.optLong("versionCode", 0L) > 0L) {
                                        parsed.put("_priority", order);
                                        results.add(parsed);
                                    }
                                }
                            } catch (Throwable err) {
                                String msg = err.getMessage();
                                if (msg != null && !msg.isEmpty()) errors.add(msg);
                            } finally {
                                latch.countDown();
                            }
                        });
                    }
                    // Wait up to 6.5s for all mirrors (returns sooner once every endpoint finishes)
                    try {
                        latch.await(MANIFEST_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                    } catch (InterruptedException ignored) {}
                }

                JSONObject best = null;
                long bestCode = -1L;
                long bestOtaCode = -1L;
                int bestOrder = Integer.MAX_VALUE;
                synchronized (results) {
                    for (JSONObject item : results) {
                        long vc = item.optLong("versionCode", 0L);
                        JSONObject ota = item.optJSONObject("ota");
                        long otaCode = ota != null ? ota.optLong("bundleCode", 0L) : 0L;
                        int order = item.optInt("_priority", Integer.MAX_VALUE);
                        boolean better = vc > bestCode
                                || (vc == bestCode && otaCode > bestOtaCode)
                                || (vc == bestCode && otaCode == bestOtaCode && order < bestOrder);
                        if (better) {
                            best = item;
                            bestCode = vc;
                            bestOtaCode = otaCode;
                            bestOrder = order;
                        }
                    }
                }
                if (best != null) {
                    best.remove("_priority");
                    JSONObject detail = new JSONObject();
                    detail.put("type", "manifest");
                    detail.put("requestId", requestId != null ? requestId : "");
                    detail.put("ok", true);
                    detail.put("manifest", best);
                    emit(detail);
                    return;
                }
                if (!errors.isEmpty()) {
                    lastError = errors.get(0);
                }
            } catch (Throwable err) {
                if (err.getMessage() != null) lastError = err.getMessage();
            }
            try {
                JSONObject detail = new JSONObject();
                detail.put("type", "manifest");
                detail.put("requestId", requestId != null ? requestId : "");
                detail.put("ok", false);
                detail.put("error", lastError);
                emit(detail);
            } catch (Throwable ignored) {}
        });
    }

    @JavascriptInterface
    public void downloadAndInstall(final String apkUrl, final String expectedSha256, final long targetVersionCode) {
        final String cleanSha = normalizeSha256(expectedSha256);
        if (!isTrustedReleaseUrl(apkUrl)) {
            emitState("error", 0, 0, "Untrusted update download source.");
            return;
        }
        if (cleanSha == null) {
            emitState("error", 0, 0, "Missing update verification signature.");
            return;
        }
        if (targetVersionCode <= 0) {
            emitState("error", 0, 0, "Invalid update version metadata.");
            return;
        }
        if (!activeDownload.compareAndSet(false, true)) {
            return;
        }

        cancelled.set(false);
        final long gen = generation.incrementAndGet();
        emitState("downloading", 0, 0, null);

        executor.execute(() -> {
            File updatesDir = new File(activity.getCacheDir(), "updates");
            File partFile = new File(updatesDir, "campus-update-" + targetVersionCode + ".apk.part");
            File finalFile = new File(updatesDir, "campus-update-" + targetVersionCode + ".apk");
            try {
                if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                    throw new IllegalStateException("Could not prepare update cache.");
                }

                // Reuse already-downloaded APK ONLY if its SHA-256 still matches cleanly
                if (finalFile.exists() && finalFile.isFile() && finalFile.length() > 1024 * 1024) {
                    emitState("verifying", finalFile.length(), finalFile.length(), null);
                    String cachedSha = sha256File(finalFile);
                    if (constantTimeHexEquals(cachedSha, cleanSha)) {
                        activeDownload.set(false);
                        proceedToInstall(finalFile, cleanSha);
                        return;
                    }
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                }

                if (partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }

                streamVerifiedDownload(apkUrl, partFile, cleanSha, gen, true);

                if (finalFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                }
                if (!partFile.renameTo(finalFile)) {
                    throw new IllegalStateException("Failed to finalize update package.");
                }

                activeDownload.set(false);
                proceedToInstall(finalFile, cleanSha);
            } catch (InterruptedException cancelErr) {
                activeDownload.set(false);
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
                emitState("cancelled", 0, 0, null);
            } catch (Throwable err) {
                activeDownload.set(false);
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
                String msg = err.getMessage();
                emitState("error", 0, 0, (msg != null && !msg.isEmpty()) ? msg : "Update download failed.");
            }
        });
    }

    /**
     * Silently downloads a web bundle zip over HTTPS, verifies its SHA-256, extracts with
     * Zip-Slip + size limits, and stages CAP_SERVER_PATH for the next launch.
     */
    @JavascriptInterface
    public void downloadAndApplyOta(
            final String otaUrl,
            final String expectedSha256,
            final long targetBundleCode,
            final String targetBundleVersion
    ) {
        final String cleanSha = normalizeSha256(expectedSha256);
        final String cleanVersion = targetBundleVersion != null ? targetBundleVersion.trim() : "";
        if (!isTrustedReleaseUrl(otaUrl) || cleanSha == null || targetBundleCode <= 0) {
            emitOtaEvent("error", targetBundleCode, cleanVersion, "Invalid silent update metadata.");
            return;
        }

        SharedPreferences otaPrefs = activity.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);
        long quarantined = otaPrefs.getLong(KEY_QUARANTINED_CODE, 0L);
        long stagedCode = otaPrefs.getLong(KEY_ACTIVE_CODE, 0L);
        if (targetBundleCode == quarantined) {
            emitOtaEvent("skipped", targetBundleCode, cleanVersion, null);
            return;
        }
        if (stagedCode >= targetBundleCode) {
            emitOtaEvent("ready", stagedCode, otaPrefs.getString(KEY_ACTIVE_VERSION, cleanVersion), null);
            return;
        }
        if (!activeOtaDownload.compareAndSet(false, true)) {
            return;
        }

        executor.execute(() -> {
            File otaRoot = new File(activity.getFilesDir(), "campus_ota");
            File zipPart = new File(otaRoot, "bundle_" + targetBundleCode + ".zip.part");
            File stagingDir = new File(otaRoot, "staging_" + targetBundleCode);
            File finalDir = new File(otaRoot, "bundle_" + targetBundleCode);
            try {
                if (!otaRoot.exists() && !otaRoot.mkdirs()) {
                    throw new IllegalStateException("Could not create OTA directory.");
                }
                if (zipPart.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    zipPart.delete();
                }
                deleteRecursive(stagingDir);

                streamVerifiedDownload(otaUrl, zipPart, cleanSha, -1L, false);
                extractZipSafely(zipPart, stagingDir);

                if (!isValidOtaDir(stagingDir)) {
                    throw new IllegalStateException("Extracted bundle missing index.html or assets.");
                }

                deleteRecursive(finalDir);
                if (!stagingDir.renameTo(finalDir)) {
                    throw new IllegalStateException("Could not promote extracted bundle.");
                }

                SharedPreferences capPrefs = activity.getSharedPreferences(
                        com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME,
                        Context.MODE_PRIVATE);
                capPrefs.edit()
                        .putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, finalDir.getAbsolutePath())
                        .commit();
                otaPrefs.edit()
                        .putLong(KEY_ACTIVE_CODE, targetBundleCode)
                        .putString(KEY_ACTIVE_VERSION, cleanVersion)
                        .putString(KEY_ACTIVE_PATH, finalDir.getAbsolutePath())
                        .putLong(KEY_PENDING_VERIFY_CODE, targetBundleCode)
                        .putInt(KEY_PENDING_BOOT_ATTEMPTS, 0)
                        .commit();

                emitOtaEvent("ready", targetBundleCode, cleanVersion, null);
            } catch (Throwable err) {
                deleteRecursive(stagingDir);
                String msg = err.getMessage();
                emitOtaEvent("error", targetBundleCode, cleanVersion, (msg != null && !msg.isEmpty()) ? msg : "Silent update failed.");
            } finally {
                //noinspection ResultOfMethodCallIgnored
                zipPart.delete();
                activeOtaDownload.set(false);
            }
        });
    }

    @JavascriptInterface
    public void cancelDownload() {
        cancelled.set(true);
        generation.incrementAndGet();
        pendingInstallFile = null;
        pendingInstallSha = null;
        awaitingPermissionReturn = false;
    }

    @JavascriptInterface
    public void openInstallPermissionSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        activity.runOnUiThread(() -> {
            try {
                awaitingPermissionReturn = true;
                Intent intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(intent);
            } catch (Throwable err) {
                awaitingPermissionReturn = false;
                emitState("error", 0, 0, "Could not open install permission settings.");
            }
        });
    }

    @JavascriptInterface
    public void openAppPermissionSettings() {
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + activity.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
            } catch (Throwable ignored) {}
        });
    }

    @JavascriptInterface
    public void openNotificationSettings() {
        activity.runOnUiThread(() -> {
            try {
                Intent intent;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
                } else {
                    intent = new Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + activity.getPackageName()));
                }
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
            } catch (Throwable fallback) {
                openAppPermissionSettings();
            }
        });
    }

    private static String formatDeviceModel() {
        String manufacturer = Build.MANUFACTURER != null ? Build.MANUFACTURER.trim() : "";
        String model = Build.MODEL != null ? Build.MODEL.trim() : "";
        if (model.isEmpty()) return manufacturer;
        if (manufacturer.isEmpty()) return model;
        if (model.toLowerCase(Locale.US).startsWith(manufacturer.toLowerCase(Locale.US))) {
            return model;
        }
        String brand = manufacturer.substring(0, 1).toUpperCase(Locale.US) + manufacturer.substring(1);
        return brand + " " + model;
    }

    public void onResume() {
        final File pending = pendingInstallFile;
        final String sha = pendingInstallSha;
        if (!awaitingPermissionReturn || pending == null || sha == null) return;
        if (!canInstallPackages()) return;

        awaitingPermissionReturn = false;
        pendingInstallFile = null;
        pendingInstallSha = null;
        executor.execute(() -> {
            try {
                if (!pending.exists() || !constantTimeHexEquals(sha256File(pending), sha)) {
                    emitState("error", 0, 0, "Update file expired — please retry download.");
                    return;
                }
                launchPackageInstaller(pending);
            } catch (Throwable err) {
                emitState("error", 0, 0, err.getMessage() != null ? err.getMessage() : "Could not launch installer.");
            }
        });
    }

    public void shutdown() {
        synchronized (CampusUpdateBridge.class) {
            if (activeInstance == this) {
                activeInstance = null;
            }
        }
        cancelDownload();
        executor.shutdownNow();
        manifestExecutor.shutdownNow();
    }

    private void streamVerifiedDownload(
            String urlStr,
            File destFile,
            String expectedSha,
            long expectedGen,
            boolean emitApkProgress
    ) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = openFollowedConnection(urlStr, false);
            long totalBytes = conn.getContentLengthLong();
            long downloaded = 0;
            long lastEmitAt = 0;
            int lastPct = -1;

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[32 * 1024];

            try (InputStream in = new BufferedInputStream(conn.getInputStream(), buf.length);
                 FileOutputStream out = new FileOutputStream(destFile, false)) {
                int read;
                while ((read = in.read(buf)) != -1) {
                    if (expectedGen > 0 && (cancelled.get() || generation.get() != expectedGen)) {
                        throw new InterruptedException("Update download cancelled.");
                    }
                    out.write(buf, 0, read);
                    digest.update(buf, 0, read);
                    downloaded += read;

                    if (emitApkProgress) {
                        long now = System.currentTimeMillis();
                        int pct = totalBytes > 0 ? (int) Math.min(100, (downloaded * 100L) / totalBytes) : -1;
                        if (now - lastEmitAt >= 120 || (pct >= 0 && pct - lastPct >= 2) || (totalBytes > 0 && downloaded == totalBytes)) {
                            lastEmitAt = now;
                            lastPct = pct;
                            emitState("downloading", downloaded, totalBytes, null);
                        }
                    }
                }
                out.getFD().sync();
            }

            if (expectedGen > 0 && (cancelled.get() || generation.get() != expectedGen)) {
                throw new InterruptedException("Update download cancelled.");
            }
            if (emitApkProgress) {
                emitState("verifying", downloaded, totalBytes > 0 ? totalBytes : downloaded, null);
            }

            String actualSha = bytesToHex(digest.digest());
            if (!constantTimeHexEquals(actualSha, expectedSha)) {
                throw new SecurityException("Downloaded update checksum mismatch.");
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void extractZipSafely(File zipFile, File destDir) throws Exception {
        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IllegalStateException("Could not prepare staging directory.");
        }
        String destCanonPrefix = destDir.getCanonicalPath() + File.separator;
        long totalBytes = 0;
        int entryCount = 0;
        byte[] buf = new byte[32 * 1024];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile), buf.length))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                entryCount++;
                if (entryCount > MAX_OTA_ZIP_ENTRIES) {
                    throw new SecurityException("Archive contains too many entries.");
                }
                String rawName = entry.getName();
                if (rawName == null || rawName.isEmpty()) continue;
                String normalized = rawName.replace('\\', '/').replaceAll("^/+", "");
                if (normalized.isEmpty()) continue;

                File outFile = new File(destDir, normalized);
                String outCanon = outFile.getCanonicalPath();
                if (!outCanon.startsWith(destCanonPrefix) && !outCanon.equals(destDir.getCanonicalPath())) {
                    throw new SecurityException("Blocked unsafe path in archive: " + normalized);
                }

                if (entry.isDirectory()) {
                    if (!outFile.exists() && !outFile.mkdirs()) {
                        throw new IllegalStateException("Could not create directory: " + normalized);
                    }
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null && !parent.exists() && !parent.mkdirs()) {
                        throw new IllegalStateException("Could not create parent directory.");
                    }
                    try (FileOutputStream fos = new FileOutputStream(outFile, false)) {
                        int read;
                        while ((read = zis.read(buf)) != -1) {
                            totalBytes += read;
                            if (totalBytes > MAX_OTA_UNCOMPRESSED_BYTES) {
                                throw new SecurityException("Archive exceeded uncompressed safety limit.");
                            }
                            fos.write(buf, 0, read);
                        }
                    }
                }
                zis.closeEntry();
            }
        }
    }

    private void proceedToInstall(File apkFile, String expectedSha) {
        if (!canInstallPackages()) {
            pendingInstallFile = apkFile;
            pendingInstallSha = expectedSha;
            emitState("needs_permission", apkFile.length(), apkFile.length(), null);
            return;
        }
        launchPackageInstaller(apkFile);
    }

    private void launchPackageInstaller(File apkFile) {
        activity.runOnUiThread(() -> {
            try {
                Uri contentUri = FileProvider.getUriForFile(
                        activity,
                        activity.getPackageName() + ".fileprovider",
                        apkFile);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(contentUri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                emitState("installing", apkFile.length(), apkFile.length(), null);
                activity.startActivity(intent);
            } catch (Throwable err) {
                emitState("error", 0, 0, "Could not start Android installer.");
            }
        });
    }

    private String httpGetString(String initialUrl, boolean manifestMode) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = openFollowedConnection(initialUrl, manifestMode);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            try (InputStream in = new BufferedInputStream(conn.getInputStream(), buf.length)) {
                int read;
                while ((read = in.read(buf)) != -1) {
                    total += read;
                    if (total > MAX_MANIFEST_BYTES) {
                        throw new IllegalStateException("Update manifest too large.");
                    }
                    out.write(buf, 0, read);
                }
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private HttpURLConnection openFollowedConnection(String startUrl, boolean manifestMode) throws Exception {
        String current = startUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            boolean allowed = manifestMode ? isTrustedManifestUrl(current) : isTrustedReleaseUrl(current);
            if (!allowed) {
                throw new SecurityException("Blocked untrusted redirect host.");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(manifestMode ? MANIFEST_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(manifestMode ? MANIFEST_READ_TIMEOUT_MS : READ_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setRequestProperty("User-Agent", "CAMPUS-Android-Updater/1.1");
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (manifestMode) {
                conn.setRequestProperty("Cache-Control", "no-cache");
            }
            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IllegalStateException("Empty redirect location.");
                }
                URL resolved = new URL(url, loc);
                current = resolved.toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IllegalStateException("HTTP " + code + " from update server.");
            }
            return conn;
        }
        throw new IllegalStateException("Too many redirects fetching update.");
    }

    private boolean isTrustedReleaseUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        try {
            URL u = new URL(raw);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost() != null ? u.getHost().toLowerCase(Locale.US) : "";
            String path = u.getPath() != null ? u.getPath() : "";
            if ("github.com".equals(host) && path.startsWith(REPO_RELEASE_PREFIX)) return true;
            if ("objects.githubusercontent.com".equals(host)) return true;
            return "release-assets.githubusercontent.com".equals(host);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean isTrustedManifestUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        if (isTrustedReleaseUrl(raw)) return true;
        try {
            URL u = new URL(raw);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost() != null ? u.getHost().toLowerCase(Locale.US) : "";
            String path = u.getPath() != null ? u.getPath() : "";
            if ("raw.githubusercontent.com".equals(host) && path.startsWith(REPO_RAW_PREFIX)) return true;
            if (("cdn.jsdelivr.net".equals(host) || "fastly.jsdelivr.net".equals(host))
                    && path.startsWith(REPO_JSDELIVR_PREFIX)) return true;
            return false;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void cleanupStaleStorage() {
        executor.execute(() -> {
            // 1. Clean old APK update cache files
            try {
                File updatesDir = new File(activity.getCacheDir(), "updates");
                if (updatesDir.exists() && updatesDir.isDirectory()) {
                    long currentCode = readInstalledVersionCode(activity);
                    File[] files = updatesDir.listFiles();
                    if (files != null) {
                        long now = System.currentTimeMillis();
                        for (File f : files) {
                            String name = f.getName();
                            boolean remove = name.endsWith(".part") || (now - f.lastModified() > 7L * 24 * 3600 * 1000);
                            if (!remove && name.startsWith("campus-update-") && name.endsWith(".apk")) {
                                try {
                                    String num = name.substring("campus-update-".length(), name.length() - ".apk".length());
                                    long fileCode = Long.parseLong(num);
                                    if (currentCode > 0 && fileCode <= currentCode) remove = true;
                                } catch (NumberFormatException ignored) {
                                    remove = true;
                                }
                            }
                            if (remove) {
                                //noinspection ResultOfMethodCallIgnored
                                f.delete();
                            }
                        }
                    }
                }
            } catch (Throwable ignored) {}

            // 2. Clean unused OTA directories while keeping BOTH currently running path and staged path intact
            try {
                File otaRoot = new File(activity.getFilesDir(), "campus_ota");
                if (!otaRoot.exists() || !otaRoot.isDirectory()) return;
                SharedPreferences otaPrefs = activity.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE);
                String activePath = otaPrefs.getString(KEY_ACTIVE_PATH, "");
                File[] children = otaRoot.listFiles();
                if (children == null) return;
                for (File child : children) {
                    String abs = child.getAbsolutePath();
                    if (abs.equals(bootActiveBundlePath) || abs.equals(activePath)) continue;
                    deleteRecursive(child);
                }
            } catch (Throwable ignored) {}
        });
    }

    private static boolean isValidOtaDir(File dir) {
        if (dir == null || !dir.isDirectory()) return false;
        File idx = new File(dir, "index.html");
        File assets = new File(dir, "assets");
        return idx.isFile() && idx.length() > 100 && assets.isDirectory();
    }

    private static void deleteRecursive(File target) {
        if (target == null || !target.exists()) return;
        File[] children = target.listFiles();
        if (children != null) {
            for (File c : children) deleteRecursive(c);
        }
        //noinspection ResultOfMethodCallIgnored
        target.delete();
    }

    private static long readInstalledVersionCode(Context context) {
        PackageInfo info = getCurrentPackageInfo(context);
        if (info == null) return 0L;
        return (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                ? info.getLongVersionCode()
                : info.versionCode;
    }

    private static PackageInfo getCurrentPackageInfo(Context context) {
        try {
            PackageManager pm = context.getPackageManager();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return pm.getPackageInfo(context.getPackageName(), PackageManager.PackageInfoFlags.of(0));
            }
            //noinspection deprecation
            return pm.getPackageInfo(context.getPackageName(), 0);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String normalizeSha256(String sha) {
        if (sha == null) return null;
        String s = sha.trim().toLowerCase(Locale.US);
        return s.matches("^[0-9a-f]{64}$") ? s : null;
    }

    private static String sha256File(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[32 * 1024];
        try (InputStream in = new BufferedInputStream(new FileInputStream(file), buf.length)) {
            int read;
            while ((read = in.read(buf)) != -1) {
                digest.update(buf, 0, read);
            }
        }
        return bytesToHex(digest.digest());
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    private static boolean constantTimeHexEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        return MessageDigest.isEqual(
                a.toLowerCase(Locale.US).getBytes(StandardCharsets.US_ASCII),
                b.toLowerCase(Locale.US).getBytes(StandardCharsets.US_ASCII));
    }

    private void emitState(String status, long downloaded, long total, String error) {
        try {
            JSONObject detail = new JSONObject();
            detail.put("type", "state");
            detail.put("status", status);
            detail.put("downloaded", downloaded);
            detail.put("total", total);
            if (error != null) detail.put("error", error);
            emit(detail);
        } catch (Throwable ignored) {}
    }

    private void emitOtaEvent(String status, long bundleCode, String bundleVersion, String error) {
        try {
            JSONObject detail = new JSONObject();
            detail.put("type", "ota");
            detail.put("status", status);
            detail.put("bundleCode", bundleCode);
            if (bundleVersion != null) detail.put("bundleVersion", bundleVersion);
            if (error != null) detail.put("error", error);
            emit(detail);
        } catch (Throwable ignored) {}
    }

    private void emit(JSONObject detail) {
        if (webView == null) return;
        final String json = detail.toString();
        webView.post(() -> {
            try {
                webView.evaluateJavascript(
                        "try{window.dispatchEvent(new CustomEvent('campus:app-update',{detail:" + json + "}));}catch(e){}",
                        null);
            } catch (Throwable ignored) {}
        });
    }
}
