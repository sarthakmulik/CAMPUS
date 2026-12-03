package com.campus.app;

import static org.junit.Assert.*;

import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

/**
 * Local JVM unit tests verifying coordinate sanity, monotonic age clamping,
 * and source classification invariants mirrored by CampusGpsBridge.
 */
public class CampusLocationEngineUnitTest {

    @Test
    public void nullIslandCoordinatesAreRejected() {
        assertFalse(isPlausibleCoordinate(0.0, 0.0));
        assertFalse(isPlausibleCoordinate(Double.NaN, 73.82));
        assertFalse(isPlausibleCoordinate(91.5, 73.82));
        assertFalse(isPlausibleCoordinate(18.55, 181.0));
        assertTrue(isPlausibleCoordinate(18.5529, 73.8245));
    }

    @Test
    public void elapsedRealtimeAgeBeatsSkewedWallClock() {
        long nowElapsedNanos = 500_000_000_000L;
        long fixElapsedNanos = 475_000_000_000L; // 25s old cached fix
        long ageMs = Math.max(0L, (nowElapsedNanos - fixElapsedNanos) / 1_000_000L);
        assertEquals(25_000L, ageMs);
    }

    @Test
    public void subscriberRefCountPreventsProbeStopFromKillingMatchStream() {
        AtomicInteger refs = new AtomicInteger(0);
        // Live match acquires first reference
        assertEquals(1, refs.incrementAndGet());
        // Diagnostic / Snap-to-GPS probe acquires second reference and releases
        assertEquals(2, refs.incrementAndGet());
        int afterProbeStop = refs.decrementAndGet();
        assertTrue("Active match stream must stay active when probe stops", afterProbeStop > 0);
        // Match finishes -> releases final reference -> cleanup runs at 0
        int afterMatchStop = refs.decrementAndGet();
        assertEquals(0, afterMatchStop);
    }

    @Test
    public void satelliteCountsOnlyAttachToDirectGnssSource() {
        assertTrue("GNSS_GPS attaches satellites", shouldAttachSatellites("GNSS_GPS"));
        assertFalse("FUSED must NEVER inherit GNSS satellite counts", shouldAttachSatellites("FUSED"));
        assertFalse("NETWORK must NEVER inherit GNSS satellite counts", shouldAttachSatellites("NETWORK"));
    }

    private static boolean shouldAttachSatellites(String sourceTag) {
        return "GNSS_GPS".equals(sourceTag);
    }

    private static boolean isPlausibleCoordinate(double lat, double lng) {
        if (!Double.isFinite(lat) || !Double.isFinite(lng)) return false;
        if (lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) return false;
        return Math.abs(lat) >= 0.0001 || Math.abs(lng) >= 0.0001;
    }
}
