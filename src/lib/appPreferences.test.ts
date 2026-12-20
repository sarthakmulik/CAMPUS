import test from 'node:test'
import assert from 'node:assert/strict'
import {
  APP_PREFS_STORAGE_KEY,
  DEFAULT_APP_PREFERENCES,
  normalizeAppPreferences,
  readAppPreferences,
  updateAppPreferences,
} from './appPreferences'

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, value) },
  }
}

test('appPreferences defaults cleanly and persists partial updates', () => {
  const storage = makeMemoryStorage()
  assert.deepEqual(readAppPreferences(storage), DEFAULT_APP_PREFERENCES)

  const updated = updateAppPreferences({ hapticsEnabled: false, dataSaver: true }, storage)
  assert.deepEqual(updated, {
    ...DEFAULT_APP_PREFERENCES,
    hapticsEnabled: false,
    dataSaver: true,
    reduceMotion: false,
  })
  assert.deepEqual(readAppPreferences(storage), updated)

  storage.setItem(APP_PREFS_STORAGE_KEY, '{corrupt-json')
  assert.deepEqual(readAppPreferences(storage), DEFAULT_APP_PREFERENCES)

  assert.deepEqual(normalizeAppPreferences({ dataSaver: 'yes' as unknown as boolean }), DEFAULT_APP_PREFERENCES)
})
