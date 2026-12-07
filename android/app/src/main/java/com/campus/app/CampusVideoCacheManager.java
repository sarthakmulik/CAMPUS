package com.campus.app;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.CacheWriter;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Disk-backed Jetpack Media3 SimpleCache HTTP-Range streaming proxy for the
 * Capacitor WebView (`https://localhost/__campus_video_stream/<token>`).
 *
 * Keeps video bytes keyed by canonical storage path so short-lived Backblaze B2
 * signed URL rotations reuse already-cached segments instead of re-downloading.
 * Chat / ephemeral media is strictly excluded.
 */
public final class CampusVideoCacheManager {

    public static final String STREAM_HOST = "localhost";
    public static final String STREAM_PREFIX = "/__campus_video_stream/";
    private static final long MAX_CACHE_BYTES = 128L * 1024L * 1024L; // 128 MB LRU disk cache
    private static final int MAX_STREAM_ENTRIES = 120;
    private static final int DEFAULT_PREWARM_BYTES = 512 * 1024;
    private static final int MAX_PREWARM_BYTES = 1024 * 1024;
    private static final Pattern RANGE_PATTERN = Pattern.compile("bytes=(\\d+)-(\\d*)");

    private static volatile SimpleCache sharedCache;
    private static final Object CACHE_LOCK = new Object();

    private static final class StreamEntry {
        final String signedUrl;
        final String canonicalKey;
        final String mimeType;

        StreamEntry(String signedUrl, String canonicalKey, String mimeType) {
            this.signedUrl = signedUrl;
            this.canonicalKey = canonicalKey;
            this.mimeType = mimeType;
        }
    }

    private final DefaultHttpDataSource.Factory httpFactory;
    private final CacheDataSource.Factory cacheDataSourceFactory;
    private final SimpleCache cache;
    private final ExecutorService prewarmExecutor = Executors.newFixedThreadPool(2);
    private final Map<String, StreamEntry> streamRegistry = Collections.synchronizedMap(
            new LinkedHashMap<String, StreamEntry>(MAX_STREAM_ENTRIES, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, StreamEntry> eldest) {
                    return size() > MAX_STREAM_ENTRIES;
                }
            }
    );
    private final Set<String> activePrewarms = Collections.synchronizedSet(new HashSet<>());

    public CampusVideoCacheManager(@NonNull Context context) {
        Context appCtx = context.getApplicationContext();
        this.cache = getOrCreateCache(appCtx);
        this.httpFactory = new DefaultHttpDataSource.Factory()
                .setConnectTimeoutMs(8_000)
                .setReadTimeoutMs(12_000)
                .setAllowCrossProtocolRedirects(true)
                .setUserAgent("CAMPUS-Android-Media3");
        this.cacheDataSourceFactory = new CacheDataSource.Factory()
                .setCache(this.cache)
                .setUpstreamDataSourceFactory(this.httpFactory)
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
    }

    private static SimpleCache getOrCreateCache(Context appCtx) {
        if (sharedCache != null) return sharedCache;
        synchronized (CACHE_LOCK) {
            if (sharedCache == null) {
                File dir = new File(appCtx.getCacheDir(), "campus_media3_video_cache");
                LeastRecentlyUsedCacheEvictor evictor = new LeastRecentlyUsedCacheEvictor(MAX_CACHE_BYTES);
                StandaloneDatabaseProvider dbProvider = new StandaloneDatabaseProvider(appCtx);
                sharedCache = new SimpleCache(dir, evictor, dbProvider);
            }
            return sharedCache;
        }
    }

    @Nullable
    public String registerStream(@Nullable String signedUrl, @Nullable String canonicalKey) {
        if (signedUrl == null || canonicalKey == null) return null;
        String cleanUrl = signedUrl.trim();
        String cleanKey = canonicalKey.trim();
        if (!cleanUrl.startsWith("https://") || cleanKey.isEmpty()) return null;
        // Never persist chat/view-once media inside disk SimpleCache.
        if (cleanKey.contains("/chat/") || cleanKey.startsWith("chat/")) return null;

        String token = sha256Hex(cleanKey).substring(0, 24);
        String mime = inferMime(cleanKey);
        streamRegistry.put(token, new StreamEntry(cleanUrl, cleanKey, mime));
        return "https://" + STREAM_HOST + STREAM_PREFIX + token;
    }

    public void prewarm(@Nullable String signedUrl, @Nullable String canonicalKey, int maxBytes) {
        if (signedUrl == null || canonicalKey == null) return;
        String cleanUrl = signedUrl.trim();
        String cleanKey = canonicalKey.trim();
        if (!cleanUrl.startsWith("https://") || cleanKey.isEmpty()) return;
        if (cleanKey.contains("/chat/") || cleanKey.startsWith("chat/")) return;

        int targetBytes = maxBytes > 0 ? Math.min(maxBytes, MAX_PREWARM_BYTES) : DEFAULT_PREWARM_BYTES;
        try {
            long alreadyCached = cache.getCachedBytes(cleanKey, 0, targetBytes);
            if (alreadyCached >= Math.min(targetBytes, 256 * 1024)) {
                return;
            }
        } catch (Exception ignored) {
        }

        if (!activePrewarms.add(cleanKey)) return;
        prewarmExecutor.execute(() -> {
            try {
                CacheDataSource dataSource = cacheDataSourceFactory.createDataSource();
                DataSpec spec = new DataSpec.Builder()
                        .setUri(Uri.parse(cleanUrl))
                        .setKey(cleanKey)
                        .setPosition(0)
                        .setLength(targetBytes)
                        .build();
                CacheWriter writer = new CacheWriter(dataSource, spec, new byte[64 * 1024], null);
                writer.cache();
            } catch (Exception ignored) {
                // Best-effort prefetch; playback falls back cleanly on stream open.
            } finally {
                activePrewarms.remove(cleanKey);
            }
        });
    }

    public void clearSession() {
        streamRegistry.clear();
    }

    public boolean isStreamRequest(@Nullable WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return false;
        Uri uri = request.getUrl();
        String host = uri.getHost();
        String path = uri.getPath();
        return STREAM_HOST.equalsIgnoreCase(host) && path != null && path.startsWith(STREAM_PREFIX);
    }

    @NonNull
    public WebResourceResponse handleRequest(@NonNull WebResourceRequest request) {
        Uri uri = request.getUrl();
        String path = uri != null ? uri.getPath() : null;
        if (path == null || !path.startsWith(STREAM_PREFIX)) {
            return emptyError(404, "Not Found");
        }
        String token = path.substring(STREAM_PREFIX.length());
        StreamEntry entry = streamRegistry.get(token);
        if (entry == null) {
            return emptyError(404, "Not Found");
        }

        String rangeHeader = null;
        Map<String, String> reqHeaders = request.getRequestHeaders();
        if (reqHeaders != null) {
            for (Map.Entry<String, String> h : reqHeaders.entrySet()) {
                if ("range".equalsIgnoreCase(h.getKey())) {
                    rangeHeader = h.getValue();
                    break;
                }
            }
        }

        long rangeStart = 0;
        long rangeEnd = -1;
        boolean hasRange = false;
        if (rangeHeader != null) {
            Matcher m = RANGE_PATTERN.matcher(rangeHeader.trim());
            if (m.find()) {
                hasRange = true;
                rangeStart = Long.parseLong(m.group(1));
                String endStr = m.group(2);
                if (endStr != null && !endStr.isEmpty()) {
                    rangeEnd = Long.parseLong(endStr);
                }
            }
        }

        long requestedLen = (hasRange && rangeEnd >= rangeStart)
                ? (rangeEnd - rangeStart + 1)
                : C.LENGTH_UNSET;

        CacheDataSource dataSource = cacheDataSourceFactory.createDataSource();
        try {
            DataSpec spec = new DataSpec.Builder()
                    .setUri(Uri.parse(entry.signedUrl))
                    .setKey(entry.canonicalKey)
                    .setPosition(rangeStart)
                    .setLength(requestedLen)
                    .build();
            long openedLen = dataSource.open(spec);

            long totalLength = -1;
            Map<String, List<String>> upstreamHeaders = dataSource.getResponseHeaders();
            if (upstreamHeaders != null) {
                totalLength = parseTotalFromContentRange(upstreamHeaders);
            }
            if (totalLength <= 0 && !hasRange && openedLen > 0) {
                totalLength = openedLen;
            }
            if (totalLength <= 0 && openedLen > 0 && requestedLen == C.LENGTH_UNSET) {
                totalLength = rangeStart + openedLen;
            }
            if (totalLength <= 0) {
                long cachedResourceLen = androidx.media3.datasource.cache.ContentMetadata.getContentLength(
                        cache.getContentMetadata(entry.canonicalKey));
                if (cachedResourceLen > 0) {
                    totalLength = cachedResourceLen;
                }
            }

            long serveLength = openedLen;
            if (serveLength == C.LENGTH_UNSET && totalLength > rangeStart) {
                serveLength = hasRange && rangeEnd >= rangeStart
                        ? Math.min(rangeEnd - rangeStart + 1, totalLength - rangeStart)
                        : (totalLength - rangeStart);
            }

            Map<String, String> respHeaders = new HashMap<>();
            respHeaders.put("Accept-Ranges", "bytes");
            respHeaders.put("Cache-Control", "no-store");
            if (serveLength > 0) {
                respHeaders.put("Content-Length", String.valueOf(serveLength));
            }

            if (hasRange && totalLength > 0 && serveLength > 0) {
                long effectiveEnd = Math.min(totalLength - 1, rangeStart + serveLength - 1);
                respHeaders.put("Content-Range", "bytes " + rangeStart + "-" + effectiveEnd + "/" + totalLength);
                return new WebResourceResponse(
                        entry.mimeType,
                        null,
                        206,
                        "Partial Content",
                        respHeaders,
                        new DataSourceInputStream(dataSource)
                );
            }

            return new WebResourceResponse(
                    entry.mimeType,
                    null,
                    200,
                    "OK",
                    respHeaders,
                    new DataSourceInputStream(dataSource)
            );
        } catch (Exception e) {
            try { dataSource.close(); } catch (Exception ignored) {}
            return emptyError(502, "Bad Gateway");
        }
    }

    public void shutdown() {
        prewarmExecutor.shutdownNow();
    }

    private static long parseTotalFromContentRange(Map<String, List<String>> headers) {
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if ("content-range".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                for (String val : entry.getValue()) {
                    if (val == null) continue;
                    int slash = val.lastIndexOf('/');
                    if (slash > 0 && slash + 1 < val.length()) {
                        String totalPart = val.substring(slash + 1).trim();
                        if (!"*".equals(totalPart)) {
                            try {
                                return Long.parseLong(totalPart);
                            } catch (NumberFormatException ignored) {
                            }
                        }
                    }
                }
            }
        }
        return -1;
    }

    private static String inferMime(String key) {
        String lower = key.toLowerCase(Locale.US);
        int q = lower.indexOf('?');
        if (q >= 0) lower = lower.substring(0, q);
        if (lower.endsWith(".webm")) return "video/webm";
        if (lower.endsWith(".mov")) return "video/quicktime";
        return "video/mp4";
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(input.hashCode());
        }
    }

    private static WebResourceResponse emptyError(int code, String reason) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/plain", "utf-8", code, reason, headers, new ByteArrayInputStream(new byte[0]));
    }

    private static final class DataSourceInputStream extends InputStream {
        private final DataSource dataSource;
        private final byte[] singleByte = new byte[1];
        private boolean closed = false;

        DataSourceInputStream(DataSource dataSource) {
            this.dataSource = dataSource;
        }

        @Override
        public int read() throws IOException {
            int n = read(singleByte, 0, 1);
            return n == -1 ? -1 : (singleByte[0] & 0xFF);
        }

        @Override
        public int read(@NonNull byte[] b, int off, int len) throws IOException {
            if (closed) return -1;
            int read = dataSource.read(b, off, len);
            return read == C.RESULT_END_OF_INPUT ? -1 : read;
        }

        @Override
        public void close() throws IOException {
            if (closed) return;
            closed = true;
            dataSource.close();
        }
    }
}
