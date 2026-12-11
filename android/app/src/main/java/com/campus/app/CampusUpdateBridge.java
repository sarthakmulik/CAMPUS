package com.campus.app;

import android.app.Activity;
import android.content.Intent;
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
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Native Android in-app updater bridge for direct signed GitHub Releases distribution.
 *
 * Security & reliability invariants:
 * - Enforces strict HTTPS + trusted host allowlist across initial URLs AND redirects.
 * - Requires a 64-char SHA-256 hex digest and verifies every downloaded APK before install.
 * - Loops cross-host HTTP redirects manually (HttpURLConnection won't cross github.com -> CDN).
 * - Handles Android 8+ REQUEST_INSTALL_PACKAGES permission seamlessly on onResume().
 */
public final class CampusUpdateBridge {

    private static final String REPO_RELEASE_PREFIX = "/sarthakmulik/CAMPUS/releases/";
    private static final String REPO_RAW_PREFIX = "/sarthakmulik/CAMPUS/";
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_REDIRECTS = 6;
    private static final int MAX_MANIFEST_BYTES = 128 * 1024;

    private final Activity activity;
    private final WebView webView;
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "campus-updater");
        t.setDaemon(true);
        return t;
    });

    private final AtomicBoolean activeDownload = new AtomicBoolean(false);
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong(0);

    private volatile File pendingInstallFile = null;
    private volatile String pendingInstallSha = null;
    private volatile boolean awaitingPermissionReturn = false;

    public CampusUpdateBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        cleanupStaleApks();
    }

    @JavascriptInterface
    public String getAppVersionInfo() {
        JSONObject out = new JSONObject();
        try {
            PackageInfo info = getCurrentPackageInfo();
            long code = 0;
            String name = "";
            if (info != null) {
                code = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                        ? info.getLongVersionCode()
                        : info.versionCode;
                name = info.versionName != null ? info.versionName : "";
            }
            out.put("versionCode", code);
            out.put("versionName", name);
            out.put("packageName", activity.getPackageName());
            out.put("canRequestPackageInstalls", canInstallPackages());
            out.put("sdkInt", Build.VERSION.SDK_INT);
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

    /**
     * Fetches the remote android-version.json manifest natively (bypassing WebView CORS limits)
     * across candidate endpoints in priority order, emitting `campus:app-update` on completion.
     */
    @JavascriptInterface
    public void checkRemoteManifest(final String urlsJson, final String requestId) {
        executor.execute(() -> {
            String lastError = "Unable to check for updates.";
            try {
                JSONArray urls = new JSONArray(urlsJson != null ? urlsJson : "[]");
                for (int i = 0; i < urls.length(); i++) {
                    String rawUrl = urls.optString(i, "").trim();
                    if (!isTrustedManifestUrl(rawUrl)) continue;
                    try {
                        String body = httpGetString(rawUrl, true);
                        if (body != null && !body.trim().isEmpty()) {
                            JSONObject parsed = new JSONObject(body);
                            JSONObject detail = new JSONObject();
                            detail.put("type", "manifest");
                            detail.put("requestId", requestId != null ? requestId : "");
                            detail.put("ok", true);
                            detail.put("manifest", parsed);
                            emit(detail);
                            return;
                        }
                    } catch (Throwable err) {
                        String msg = err.getMessage();
                        if (msg != null && !msg.isEmpty()) lastError = msg;
                    }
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
        final String cleanSha = expectedSha256 != null ? expectedSha256.trim().toLowerCase(Locale.US) : "";
        if (!isTrustedApkUrl(apkUrl)) {
            emitState("error", 0, 0, "Untrusted update download source.");
            return;
        }
        if (!cleanSha.matches("^[0-9a-f]{64}$")) {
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
            HttpURLConnection conn = null;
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
                    // Integrity mismatch on cached file -> discard
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                }

                // Clean previous incomplete partial files
                if (partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }

                conn = openFollowedConnection(apkUrl, false);
                long totalBytes = conn.getContentLengthLong();
                long downloaded = 0;
                long lastEmitAt = 0;
                int lastPct = -1;

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] buf = new byte[32 * 1024];

                try (InputStream in = new BufferedInputStream(conn.getInputStream(), buf.length);
                     FileOutputStream out = new FileOutputStream(partFile, false)) {
                    int read;
                    while ((read = in.read(buf)) != -1) {
                        if (cancelled.get() || generation.get() != gen) {
                            throw new InterruptedException("Update download cancelled.");
                        }
                        out.write(buf, 0, read);
                        digest.update(buf, 0, read);
                        downloaded += read;

                        long now = System.currentTimeMillis();
                        int pct = totalBytes > 0 ? (int) Math.min(100, (downloaded * 100L) / totalBytes) : -1;
                        if (now - lastEmitAt >= 120 || (pct >= 0 && pct - lastPct >= 2) || (totalBytes > 0 && downloaded == totalBytes)) {
                            lastEmitAt = now;
                            lastPct = pct;
                            emitState("downloading", downloaded, totalBytes, null);
                        }
                    }
                    out.getFD().sync();
                }

                if (cancelled.get() || generation.get() != gen) {
                    throw new InterruptedException("Update download cancelled.");
                }

                emitState("verifying", downloaded, totalBytes > 0 ? totalBytes : downloaded, null);
                String actualSha = bytesToHex(digest.digest());
                if (!constantTimeHexEquals(actualSha, cleanSha)) {
                    throw new SecurityException("Downloaded APK checksum mismatch.");
                }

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
            } finally {
                if (conn != null) conn.disconnect();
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
        cancelDownload();
        executor.shutdownNow();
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
            boolean allowed = manifestMode ? isTrustedManifestUrl(current) : isTrustedApkUrl(current);
            if (!allowed) {
                throw new SecurityException("Blocked untrusted redirect host.");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setRequestProperty("User-Agent", "CAMPUS-Android-Updater/1.0");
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

    private boolean isTrustedApkUrl(String raw) {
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
        if (isTrustedApkUrl(raw)) return true;
        try {
            URL u = new URL(raw);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost() != null ? u.getHost().toLowerCase(Locale.US) : "";
            String path = u.getPath() != null ? u.getPath() : "";
            return "raw.githubusercontent.com".equals(host) && path.startsWith(REPO_RAW_PREFIX);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void cleanupStaleApks() {
        executor.execute(() -> {
            try {
                File updatesDir = new File(activity.getCacheDir(), "updates");
                if (!updatesDir.exists() || !updatesDir.isDirectory()) return;
                PackageInfo info = getCurrentPackageInfo();
                long currentCode = info != null
                        ? ((Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) ? info.getLongVersionCode() : info.versionCode)
                        : 0;
                File[] files = updatesDir.listFiles();
                if (files == null) return;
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
            } catch (Throwable ignored) {}
        });
    }

    private PackageInfo getCurrentPackageInfo() {
        try {
            PackageManager pm = activity.getPackageManager();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return pm.getPackageInfo(activity.getPackageName(), PackageManager.PackageInfoFlags.of(0));
            }
            //noinspection deprecation
            return pm.getPackageInfo(activity.getPackageName(), 0);
        } catch (Throwable ignored) {
            return null;
        }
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
