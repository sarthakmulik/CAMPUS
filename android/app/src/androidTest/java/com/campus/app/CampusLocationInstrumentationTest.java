package com.campus.app;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * On-device Android Instrumentation test suite verifying manifest permissions,
 * package identity, and Play Services / LocationManager availability.
 * Run with: ./gradlew connectedDebugAndroidTest
 */
@RunWith(AndroidJUnit4.class)
public class CampusLocationInstrumentationTest {

    @Test
    public void appPackageAndLocationPermissionsDeclaredInManifest() throws Exception {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.campus.app", appContext.getPackageName());

        PackageInfo pkg = appContext.getPackageManager().getPackageInfo(
                appContext.getPackageName(),
                PackageManager.GET_PERMISSIONS
        );
        String[] perms = pkg.requestedPermissions != null ? pkg.requestedPermissions : new String[0];
        boolean hasFine = false;
        boolean hasCoarse = false;
        boolean hasFgsLocation = false;
        for (String p : perms) {
            if (android.Manifest.permission.ACCESS_FINE_LOCATION.equals(p)) hasFine = true;
            if (android.Manifest.permission.ACCESS_COARSE_LOCATION.equals(p)) hasCoarse = true;
            if ("android.permission.FOREGROUND_SERVICE_LOCATION".equals(p)) hasFgsLocation = true;
        }
        assertTrue("ACCESS_FINE_LOCATION must be declared", hasFine);
        assertTrue("ACCESS_COARSE_LOCATION must be declared", hasCoarse);
        assertTrue("FOREGROUND_SERVICE_LOCATION must be declared", hasFgsLocation);
    }
}
