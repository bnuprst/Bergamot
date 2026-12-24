export type ThemeMode = 'dark' | 'light'
export type EditingMode = 'live' | 'source'
export type WorktreeLabelMode = 'title' | 'filename'
export type LanguageCode = 'en' | 'uk' | 'pl'

export interface AppSettings {
  theme: ThemeMode
  worktreeLabel: WorktreeLabelMode
  language: LanguageCode
  defaultMode: EditingMode
  fontSize: number
  lineWrapping: boolean
  showLineNumbersInSource: boolean
  autosave: boolean
  autosaveDelayMs: number
}

export interface SettingsStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export const SETTINGS_STORAGE_KEY = 'bergamot-settings-v1'
export const LEGACY_THEME_STORAGE_KEY = 'bergamot-theme'
export const LEGACY_WYSIWYG_STORAGE_KEY = 'bergamot-wysiwyg'

export const MIN_EDITOR_FONT_SIZE = 11
export const MAX_EDITOR_FONT_SIZE = 28
export const MIN_AUTOSAVE_DELAY_MS = 100
export const MAX_AUTOSAVE_DELAY_MS = 60000

export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  theme: 'dark',
  worktreeLabel: 'title',
  language: 'en',
  defaultMode: 'live',
  fontSize: 15,
  lineWrapping: true,
  showLineNumbersInSource: true,
  autosave: true,
  autosaveDelayMs: 500,
})

function normalizeTheme(value: unknown, fallback: ThemeMode): ThemeMode {
  return value === 'light' || value === 'dark' ? value : fallback
}

function normalizeWorktreeLabel(
  value: unknown,
  fallback: WorktreeLabelMode
): WorktreeLabelMode {
  return value === 'title' || value === 'filename' ? value : fallback
}

function normalizeLanguage(value: unknown, fallback: LanguageCode): LanguageCode {
  return value === 'en' || value === 'uk' || value === 'pl' ? value : fallback
}

function normalizeEditingMode(value: unknown, fallback: EditingMode): EditingMode {
  return value === 'live' || value === 'source' ? value : fallback
}

function normalizeNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  const rounded = Math.round(num)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function validateSettings(
  raw: unknown,
  base: Readonly<AppSettings> = DEFAULT_SETTINGS
): AppSettings {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}

  return {
    theme: normalizeTheme(obj.theme, base.theme),
    worktreeLabel: normalizeWorktreeLabel(obj.worktreeLabel, base.worktreeLabel),
    language: normalizeLanguage(obj.language, base.language),
    defaultMode: normalizeEditingMode(obj.defaultMode, base.defaultMode),
    fontSize: normalizeNumber(
      obj.fontSize,
      MIN_EDITOR_FONT_SIZE,
      MAX_EDITOR_FONT_SIZE,
      base.fontSize
    ),
    lineWrapping: normalizeBoolean(obj.lineWrapping, base.lineWrapping),
    showLineNumbersInSource: normalizeBoolean(
      obj.showLineNumbersInSource,
      base.showLineNumbersInSource
    ),
    autosave: normalizeBoolean(obj.autosave, base.autosave),
    autosaveDelayMs: normalizeNumber(
      obj.autosaveDelayMs,
      MIN_AUTOSAVE_DELAY_MS,
      MAX_AUTOSAVE_DELAY_MS,
      base.autosaveDelayMs
    ),
  }
}

export function loadSettings(storage: SettingsStorageLike | null): AppSettings {
  if (!storage) {
    return { ...DEFAULT_SETTINGS }
  }

  let storedRaw: string | null = null
  try {
    storedRaw = storage.getItem(SETTINGS_STORAGE_KEY)
  } catch {
    storedRaw = null
  }

  if (storedRaw !== null) {
    try {
      const parsed = JSON.parse(storedRaw) as Record<string, unknown>
      const payload =
        parsed && typeof parsed === 'object' && 'settings' in parsed
          ? parsed.settings
          : parsed
      return validateSettings(payload, DEFAULT_SETTINGS)
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }

  // Migrate legacy bergamot-theme and bergamot-wysiwyg keys if present
  let migratedTheme: ThemeMode = DEFAULT_SETTINGS.theme
  let migratedMode: EditingMode = DEFAULT_SETTINGS.defaultMode
  let didMigrate = false

  try {
    const legacyTheme = storage.getItem(LEGACY_THEME_STORAGE_KEY)
    if (legacyTheme === 'light' || legacyTheme === 'dark') {
      migratedTheme = legacyTheme
      didMigrate = true
    }
    const legacyWysiwyg = storage.getItem(LEGACY_WYSIWYG_STORAGE_KEY)
    if (legacyWysiwyg === 'false') {
      migratedMode = 'source'
      didMigrate = true
    } else if (legacyWysiwyg === 'true') {
      migratedMode = 'live'
      didMigrate = true
    }
  } catch {
    // Ignore storage read errors
  }

  const migrated: AppSettings = {
    ...DEFAULT_SETTINGS,
    theme: migratedTheme,
    defaultMode: migratedMode,
  }

  if (didMigrate) {
    saveSettings(storage, migrated)
  }

  return migrated
}

export function saveSettings(
  storage: SettingsStorageLike | null,
  settings: AppSettings
): void {
  if (!storage) return
  try {
    storage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        settings,
      })
    )
    // Keep legacy keys synchronized for backwards compatibility
    storage.setItem(LEGACY_THEME_STORAGE_KEY, settings.theme)
    storage.setItem(LEGACY_WYSIWYG_STORAGE_KEY, String(settings.defaultMode === 'live'))
  } catch {
    // Ignore storage write errors (e.g. quota or private mode)
  }
}

export class SettingsStore {
  private readonly storage: SettingsStorageLike | null
  private current: AppSettings
  private readonly listeners = new Set<(settings: AppSettings) => void>()

  constructor(storage: SettingsStorageLike | null) {
    this.storage = storage
    this.current = loadSettings(storage)
  }

  getSnapshot(): AppSettings {
    return { ...this.current }
  }

  subscribe(listener: (settings: AppSettings) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const next = validateSettings({ ...this.current, ...patch }, this.current)
    this.current = next
    saveSettings(this.storage, next)
    this.emit()
    return this.getSnapshot()
  }

  reset(): AppSettings {
    this.current = { ...DEFAULT_SETTINGS }
    saveSettings(this.storage, this.current)
    this.emit()
    return this.getSnapshot()
  }

  private emit() {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }
}
