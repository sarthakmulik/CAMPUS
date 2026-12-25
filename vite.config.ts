import { existsSync, readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Firebase config presence is baked into the bundle: the Android push plugin
// hard-crashes (uncatchable IllegalStateException) when register() is called
// without google-services.json, so nativePush must never call register() on
// an unconfigured Android build. iOS uses plain APNs and needs no such guard.
// Rebuild web assets after adding/removing the config.
const pushAndroid = existsSync(new URL('./android/app/google-services.json', import.meta.url))

function readBundledReleaseVersion(): string {
  try {
    const gradleUrl = new URL('./android/app/build.gradle', import.meta.url)
    if (existsSync(gradleUrl)) {
      const gradle = readFileSync(gradleUrl, 'utf8')
      const m = gradle.match(/versionName\s+["']([^"']+)["']/)
      if (m?.[1]?.trim()) return m[1].trim()
    }
    const manifestUrl = new URL('./public/android-version.json', import.meta.url)
    if (!existsSync(manifestUrl)) return '1.0.49'
    const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8')) as {
      versionName?: string
      ota?: { bundleVersion?: string }
    }
    const otaVer = typeof parsed.ota?.bundleVersion === 'string' ? parsed.ota.bundleVersion.trim() : ''
    const nativeVer = typeof parsed.versionName === 'string' ? parsed.versionName.trim() : ''
    return otaVer || nativeVer || '1.0.49'
  } catch {
    return '1.0.49'
  }
}

export default defineConfig({
  plugins: [react()],
  define: {
    __CAMPUS_PUSH_ANDROID__: JSON.stringify(pushAndroid),
    __CAMPUS_APP_VERSION__: JSON.stringify(readBundledReleaseVersion()),
  },
  worker: {
    format: 'es',
  },
  build: {
    // The APK serves these chunks from local disk, so splitting is about parse
    // time and update granularity, not download size: the home path only pays
    // for react + supabase + the feed, and each lazy screen is its own chunk.
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          supabase: ['@supabase/supabase-js'],
        },
      },
    },
  },
})