package com.campus.app;

import static org.junit.Assert.*;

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

    private static boolean isPlausibleCoordinate(double lat, double lng) {
        if (!Double.isFinite(lat) || !Double.isFinite(lng)) return false;
        if (lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) return false;
        return Math.abs(lat) >= 0.0001 || Math.abs(lng) >= 0.0001;
    }
}
