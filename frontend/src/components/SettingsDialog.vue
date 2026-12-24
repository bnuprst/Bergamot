<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import {
  MAX_AUTOSAVE_DELAY_MS,
  MAX_EDITOR_FONT_SIZE,
  MIN_AUTOSAVE_DELAY_MS,
  MIN_EDITOR_FONT_SIZE,
  type AppSettings,
  type EditingMode,
  type LanguageCode,
  type ThemeMode,
  type WorktreeLabelMode,
} from '../settings'
import { LANGUAGE_OPTIONS, translate, type MessageKey } from '../i18n'

type SettingsCategory = 'general' | 'editor' | 'files'

const props = defineProps<{
  open: boolean
  settings: AppSettings
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'update', patch: Partial<AppSettings>): void
  (e: 'reset'): void
}>()

const dialogRef = ref<HTMLDialogElement | null>(null)
const activeCategory = ref<SettingsCategory>('general')

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      void nextTick(() => {
        if (dialogRef.value && !dialogRef.value.open) {
          dialogRef.value.showModal()
        }
      })
    } else if (dialogRef.value?.open) {
      dialogRef.value.close()
    }
  },
  { immediate: true }
)

function onBackdropClick(e: MouseEvent) {
  if (e.target === dialogRef.value) {
    emit('close')
  }
}

function onThemeChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value as ThemeMode
  emit('update', { theme: value })
}

function t(key: MessageKey): string {
  return translate(props.settings.language, key)
}

function onWorktreeLabelChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value as WorktreeLabelMode
  emit('update', { worktreeLabel: value })
}

function onLanguageChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value as LanguageCode
  emit('update', { language: value })
}

function onDefaultModeChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value as EditingMode
  emit('update', { defaultMode: value })
}

function onFontSizeChange(e: Event) {
  const raw = Number((e.target as HTMLInputElement).value)
  if (Number.isFinite(raw)) {
    emit('update', { fontSize: raw })
  }
}

function onLineWrappingChange(e: Event) {
  emit('update', { lineWrapping: (e.target as HTMLInputElement).checked })
}

function onShowLineNumbersChange(e: Event) {
  emit('update', { showLineNumbersInSource: (e.target as HTMLInputElement).checked })
}

function onAutosaveChange(e: Event) {
  emit('update', { autosave: (e.target as HTMLInputElement).checked })
}

function onAutosaveDelayChange(e: Event) {
  const raw = Number((e.target as HTMLInputElement).value)
  if (Number.isFinite(raw)) {
    emit('update', { autosaveDelayMs: raw })
  }
}
</script>

<template>
  <dialog
    ref="dialogRef"
    class="settings-modal"
    aria-labelledby="settings-dialog-title"
    @cancel.prevent="emit('close')"
    @click="onBackdropClick"
  >
    <div class="settings-card">
      <header class="settings-header">
        <h2 id="settings-dialog-title" class="settings-title">{{ t('settings.title') }}</h2>
        <button
          type="button"
          class="close-btn"
          :title="t('settings.closeTitle')"
          :aria-label="t('settings.closeAria')"
          @click="emit('close')"
        >
          ×
        </button>
      </header>

      <div class="settings-body">
        <nav class="settings-nav" :aria-label="t('settings.categoriesAria')">
          <button
            type="button"
            class="nav-item"
            :class="{ active: activeCategory === 'general' }"
            @click="activeCategory = 'general'"
          >
            {{ t('settings.categoryGeneral') }}
          </button>
          <button
            type="button"
            class="nav-item"
            :class="{ active: activeCategory === 'editor' }"
            @click="activeCategory = 'editor'"
          >
            {{ t('settings.categoryEditor') }}
          </button>
          <button
            type="button"
            class="nav-item"
            :class="{ active: activeCategory === 'files' }"
            @click="activeCategory = 'files'"
          >
            {{ t('settings.categoryFiles') }}
          </button>
        </nav>

        <div class="settings-content">
          <template v-if="activeCategory === 'general'">
            <section class="settings-group">
              <h3 class="group-title">{{ t('settings.groupAppearance') }}</h3>
              <div class="setting-row">
                <label for="setting-theme" class="setting-label">{{ t('settings.theme') }}</label>
                <select
                  id="setting-theme"
                  class="setting-select"
                  :value="settings.theme"
                  @change="onThemeChange"
                >
                  <option value="dark">{{ t('settings.themeDark') }}</option>
                  <option value="light">{{ t('settings.themeLight') }}</option>
                </select>
              </div>
              <div class="setting-row">
                <label for="setting-worktree-label" class="setting-label">{{ t('settings.worktreeLabels') }}</label>
                <select
                  id="setting-worktree-label"
                  class="setting-select"
                  :value="settings.worktreeLabel"
                  @change="onWorktreeLabelChange"
                >
                  <option value="title">{{ t('settings.worktreeLabelTitle') }}</option>
                  <option value="filename">{{ t('settings.worktreeLabelFilename') }}</option>
                </select>
              </div>
            </section>

            <section class="settings-group">
              <h3 class="group-title">{{ t('settings.groupLanguage') }}</h3>
              <div class="setting-row">
                <label for="setting-language" class="setting-label">{{ t('settings.appLanguage') }}</label>
                <select
                  id="setting-language"
                  class="setting-select"
                  :value="settings.language"
                  @change="onLanguageChange"
                >
                  <option
                    v-for="opt in LANGUAGE_OPTIONS"
                    :key="opt.code"
                    :value="opt.code"
                  >
                    {{ opt.label }}
                  </option>
                </select>
              </div>
            </section>
          </template>

          <template v-else-if="activeCategory === 'editor'">
            <section class="settings-group">
              <h3 class="group-title">{{ t('settings.groupEditing') }}</h3>
              <div class="setting-row">
                <label for="setting-default-mode" class="setting-label">{{ t('settings.defaultMode') }}</label>
                <select
                  id="setting-default-mode"
                  class="setting-select"
                  :value="settings.defaultMode"
                  @change="onDefaultModeChange"
                >
                  <option value="live">{{ t('topbar.modeLive') }}</option>
                  <option value="source">{{ t('topbar.modeSource') }}</option>
                </select>
              </div>

              <div class="setting-row">
                <label for="setting-font-size" class="setting-label">{{ t('settings.fontSize') }}</label>
                <div class="number-field">
                  <input
                    id="setting-font-size"
                    type="number"
                    class="setting-number"
                    :min="MIN_EDITOR_FONT_SIZE"
                    :max="MAX_EDITOR_FONT_SIZE"
                    :value="settings.fontSize"
                    @change="onFontSizeChange"
                  />
                  <span class="unit-label">px</span>
                </div>
              </div>

              <label class="setting-row toggle-row">
                <span class="setting-label">{{ t('settings.lineWrapping') }}</span>
                <input
                  type="checkbox"
                  class="setting-checkbox"
                  :checked="settings.lineWrapping"
                  @change="onLineWrappingChange"
                />
              </label>

              <label class="setting-row toggle-row">
                <span class="setting-label">{{ t('settings.showLineNumbers') }}</span>
                <input
                  type="checkbox"
                  class="setting-checkbox"
                  :checked="settings.showLineNumbersInSource"
                  @change="onShowLineNumbersChange"
                />
              </label>
            </section>
          </template>

          <template v-else-if="activeCategory === 'files'">
            <section class="settings-group">
              <h3 class="group-title">{{ t('settings.groupSaving') }}</h3>
              <label class="setting-row toggle-row">
                <div class="setting-label-stack">
                  <span class="setting-label">{{ t('settings.autosave') }}</span>
                  <span class="setting-hint">
                    {{ t('settings.autosaveHint') }}
                  </span>
                </div>
                <input
                  type="checkbox"
                  class="setting-checkbox"
                  :checked="settings.autosave"
                  @change="onAutosaveChange"
                />
              </label>

              <div class="setting-row" :class="{ disabled: !settings.autosave }">
                <label for="setting-autosave-delay" class="setting-label">{{ t('settings.autosaveDelay') }}</label>
                <div class="number-field">
                  <input
                    id="setting-autosave-delay"
                    type="number"
                    class="setting-number"
                    :min="MIN_AUTOSAVE_DELAY_MS"
                    :max="MAX_AUTOSAVE_DELAY_MS"
                    step="100"
                    :disabled="!settings.autosave"
                    :value="settings.autosaveDelayMs"
                    @change="onAutosaveDelayChange"
                  />
                  <span class="unit-label">ms</span>
                </div>
              </div>
            </section>
          </template>
        </div>
      </div>

      <footer class="settings-footer">
        <button type="button" class="secondary-btn" @click="emit('reset')">
          {{ t('settings.resetDefaults') }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
.settings-modal {
  margin: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-sidebar);
  color: var(--text);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  width: min(580px, calc(100vw - 32px));
}

.settings-modal::backdrop {
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(2px);
}

.settings-card {
  display: flex;
  flex-direction: column;
  min-height: 360px;
  max-height: min(520px, calc(100vh - 48px));
}

.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
}

.settings-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.close-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  color: var(--text-muted);
}

.close-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.settings-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.settings-nav {
  width: 140px;
  flex-shrink: 0;
  padding: 12px 10px;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.nav-item {
  text-align: left;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-muted);
}

.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.nav-item.active {
  background: var(--accent-soft);
  color: var(--accent);
}

.settings-content {
  flex: 1;
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.settings-group {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.group-title {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-faint);
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}

.setting-row.disabled {
  opacity: 0.55;
}

.toggle-row {
  cursor: pointer;
  user-select: none;
}

.setting-label-stack {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.setting-label {
  font-size: 13px;
  color: var(--text);
}

.setting-hint {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.setting-select,
.setting-number {
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  outline: none;
}

.setting-select {
  min-width: 130px;
}

.setting-number {
  width: 84px;
  text-align: right;
}

.setting-select:focus,
.setting-number:focus {
  border-color: var(--accent);
}

.setting-select:disabled,
.setting-number:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.number-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.unit-label {
  font-size: 12px;
  color: var(--text-muted);
  min-width: 20px;
}

.setting-checkbox {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}

.settings-footer {
  display: flex;
  justify-content: flex-end;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
}

.secondary-btn {
  padding: 7px 13px;
  border-radius: 6px;
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
}

.secondary-btn:hover {
  background: var(--bg-hover);
}
</style>
