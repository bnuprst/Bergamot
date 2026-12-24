import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  LEGACY_THEME_STORAGE_KEY,
  LEGACY_WYSIWYG_STORAGE_KEY,
  MAX_AUTOSAVE_DELAY_MS,
  MAX_EDITOR_FONT_SIZE,
  MIN_AUTOSAVE_DELAY_MS,
  MIN_EDITOR_FONT_SIZE,
  SETTINGS_STORAGE_KEY,
  SettingsStore,
  loadSettings,
  validateSettings,
} from '../src/settings.ts'

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
    dump() {
      return Object.fromEntries(data.entries())
    },
  }
}

test('loadSettings returns defaults when storage is empty', () => {
  const storage = createMemoryStorage()
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS)
})

test('loadSettings migrates legacy theme and wysiwyg preferences', () => {
  const storage = createMemoryStorage({
    [LEGACY_THEME_STORAGE_KEY]: 'light',
    [LEGACY_WYSIWYG_STORAGE_KEY]: 'false',
  })

  const loaded = loadSettings(storage)
  assert.equal(loaded.theme, 'light')
  assert.equal(loaded.defaultMode, 'source')
  assert.equal(loaded.autosave, true)
  assert.equal(loaded.autosaveDelayMs, 500)

  // Migration persists versioned settings key
  const persisted = storage.getItem(SETTINGS_STORAGE_KEY)
  assert.ok(persisted)
  const parsed = JSON.parse(persisted!)
  assert.equal(parsed.version, 1)
  assert.equal(parsed.settings.theme, 'light')
  assert.equal(parsed.settings.defaultMode, 'source')
})

test('validateSettings clamps out-of-range numbers and rejects invalid values', () => {
  const validated = validateSettings({
    theme: 'sepia',
    worktreeLabel: 'path',
    language: 'fr',
    defaultMode: 'preview',
    fontSize: 999,
    lineWrapping: 'yes',
    showLineNumbersInSource: null,
    autosave: 0,
    autosaveDelayMs: 5,
  })

  assert.equal(validated.theme, DEFAULT_SETTINGS.theme)
  assert.equal(validated.worktreeLabel, 'title')
  assert.equal(validated.language, 'en')
  assert.equal(validated.defaultMode, DEFAULT_SETTINGS.defaultMode)
  assert.equal(validated.fontSize, MAX_EDITOR_FONT_SIZE)
  assert.equal(validated.lineWrapping, DEFAULT_SETTINGS.lineWrapping)
  assert.equal(validated.showLineNumbersInSource, DEFAULT_SETTINGS.showLineNumbersInSource)
  assert.equal(validated.autosave, DEFAULT_SETTINGS.autosave)
  assert.equal(validated.autosaveDelayMs, MIN_AUTOSAVE_DELAY_MS)

  const lowFont = validateSettings({ fontSize: 2, autosaveDelayMs: 999999 })
  assert.equal(lowFont.fontSize, MIN_EDITOR_FONT_SIZE)
  assert.equal(lowFont.autosaveDelayMs, MAX_AUTOSAVE_DELAY_MS)
})

test('loadSettings falls back safely on malformed JSON', () => {
  const storage = createMemoryStorage({
    [SETTINGS_STORAGE_KEY]: '{not valid json',
  })
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS)
})

test('SettingsStore persists updates, notifies subscribers, and resets to defaults', () => {
  const storage = createMemoryStorage()
  const store = new SettingsStore(storage)
  const seen: Array<{ theme: string; autosave: boolean }> = []
  const unsub = store.subscribe((s) => {
    seen.push({ theme: s.theme, autosave: s.autosave })
  })

  store.update({ theme: 'light', worktreeLabel: 'filename', language: 'uk', fontSize: 18, autosave: false, autosaveDelayMs: 1200 })
  assert.equal(store.getSnapshot().theme, 'light')
  assert.equal(store.getSnapshot().worktreeLabel, 'filename')
  assert.equal(store.getSnapshot().language, 'uk')
  assert.equal(store.getSnapshot().fontSize, 18)
  assert.equal(store.getSnapshot().autosave, false)
  assert.equal(store.getSnapshot().autosaveDelayMs, 1200)

  // Reloading from same storage restores settings
  const reloaded = new SettingsStore(storage)
  assert.equal(reloaded.getSnapshot().theme, 'light')
  assert.equal(reloaded.getSnapshot().worktreeLabel, 'filename')
  assert.equal(reloaded.getSnapshot().language, 'uk')
  assert.equal(reloaded.getSnapshot().fontSize, 18)
  assert.equal(reloaded.getSnapshot().autosave, false)
  assert.equal(reloaded.getSnapshot().autosaveDelayMs, 1200)

  store.update({ worktreeLabel: 'title', language: 'pl' })
  assert.equal(new SettingsStore(storage).getSnapshot().worktreeLabel, 'title')
  assert.equal(new SettingsStore(storage).getSnapshot().language, 'pl')

  store.reset()
  assert.deepEqual(store.getSnapshot(), DEFAULT_SETTINGS)
  assert.equal(seen.length, 3)
  assert.deepEqual(seen[0], { theme: 'light', autosave: false })
  assert.deepEqual(seen[1], { theme: 'light', autosave: false })
  assert.deepEqual(seen[2], { theme: 'dark', autosave: true })
  unsub()
})
