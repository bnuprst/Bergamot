<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import {
  EXPORT_FORMATS,
  EXPORT_PREFS_STORAGE_KEY,
  isMobilePlatform,
  parseStoredExportPreferences,
  previewExportFilename,
  type ExportDestination,
  type ExportFormat,
} from '../exportOptions'
import type { LanguageCode } from '../settings'
import { translate, type MessageKey } from '../i18n'

const props = defineProps<{
  open: boolean
  noteName: string
  exporting: boolean
  language: LanguageCode
  error?: string
}>()

function t(key: MessageKey): string {
  return translate(props.language, key)
}

function formatLabel(id: ExportFormat): string {
  if (id === 'docx') return t('export.docxLabel')
  if (id === 'pdf') return t('export.pdfLabel')
  return t('export.odtLabel')
}

function formatDesc(id: ExportFormat): string {
  if (id === 'docx') return t('export.docxDesc')
  if (id === 'pdf') return t('export.pdfDesc')
  return t('export.odtDesc')
}

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'clear-error'): void
  (e: 'export', payload: { format: ExportFormat; destination: ExportDestination; openAfter: boolean }): void
}>()

const dialogRef = ref<HTMLDialogElement | null>(null)
const isMobile = isMobilePlatform()
const initialPrefs = parseStoredExportPreferences(localStorage.getItem(EXPORT_PREFS_STORAGE_KEY), isMobile)

const selectedFormat = ref<ExportFormat>(initialPrefs.format)
const selectedDestination = ref<ExportDestination>(initialPrefs.destination)
const openAfter = ref<boolean>(initialPrefs.openAfter)

const previewName = computed(() => previewExportFilename(props.noteName, selectedFormat.value))

function persistPrefs() {
  localStorage.setItem(
    EXPORT_PREFS_STORAGE_KEY,
    JSON.stringify({
      format: selectedFormat.value,
      destination: selectedDestination.value,
      openAfter: openAfter.value,
    })
  )
}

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

watch([selectedFormat, selectedDestination, openAfter], () => {
  if (props.error) {
    emit('clear-error')
  }
})

function onBackdropClick(e: MouseEvent) {
  if (e.target === dialogRef.value && !props.exporting) {
    emit('close')
  }
}

function onCancel() {
  if (!props.exporting) {
    emit('close')
  }
}

function onSubmit() {
  if (props.exporting) return
  persistPrefs()
  emit('export', {
    format: selectedFormat.value,
    destination: selectedDestination.value,
    openAfter: openAfter.value,
  })
}
</script>

<template>
  <dialog
    ref="dialogRef"
    class="export-modal"
    @cancel.prevent="onCancel"
    @click="onBackdropClick"
  >
    <form class="export-card" @submit.prevent="onSubmit">
      <header class="export-header">
        <div>
          <h2 class="export-title">{{ t('export.title') }}</h2>
          <p class="export-subtitle" :title="previewName">{{ previewName }}</p>
        </div>
        <button
          type="button"
          class="close-btn"
          :title="t('export.closeTitle')"
          :disabled="exporting"
          @click="onCancel"
        >
          ×
        </button>
      </header>

      <fieldset class="export-section" :disabled="exporting">
        <legend class="export-label">{{ t('export.format') }}</legend>
        <div class="format-list" role="radiogroup" :aria-label="t('export.formatAria')">
          <label
            v-for="fmt in EXPORT_FORMATS"
            :key="fmt.id"
            class="format-option"
            :class="{ selected: selectedFormat === fmt.id }"
          >
            <input
              v-model="selectedFormat"
              type="radio"
              name="export-format"
              :value="fmt.id"
              class="sr-only"
            />
            <span class="format-badge">{{ fmt.extension }}</span>
            <span class="format-info">
              <span class="format-name">{{ formatLabel(fmt.id) }}</span>
              <span class="format-desc">{{ formatDesc(fmt.id) }}</span>
            </span>
          </label>
        </div>
      </fieldset>

      <fieldset class="export-section" :disabled="exporting">
        <legend class="export-label">{{ t('export.destination') }}</legend>
        <div class="dest-toggle" :class="{ single: isMobile }" role="radiogroup" :aria-label="t('export.destinationAria')">
          <label v-if="!isMobile" class="dest-option" :class="{ selected: selectedDestination === 'dialog' }">
            <input
              v-model="selectedDestination"
              type="radio"
              name="export-dest"
              value="dialog"
              class="sr-only"
            />
            <span>{{ t('export.chooseLocation') }}</span>
          </label>
          <label class="dest-option" :class="{ selected: selectedDestination === 'current' }">
            <input
              v-model="selectedDestination"
              type="radio"
              name="export-dest"
              value="current"
              class="sr-only"
            />
            <span>{{ t('export.currentFolder') }}</span>
          </label>
        </div>
      </fieldset>

      <label class="checkbox-row">
        <input v-model="openAfter" type="checkbox" :disabled="exporting" />
        <span>{{ t('export.openAfter') }}</span>
      </label>

      <div v-if="error" class="export-error" role="alert">
        {{ error }}
      </div>

      <footer class="export-actions">
        <button type="button" class="secondary-btn" :disabled="exporting" @click="onCancel">
          {{ t('modal.cancel') }}
        </button>
        <button type="submit" class="primary-btn" :disabled="exporting">
          {{ exporting ? t('export.exporting') : t('export.export') }}
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.export-modal {
  margin: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-sidebar);
  color: var(--text);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  width: min(400px, calc(100vw - 32px));
}

.export-modal::backdrop {
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(2px);
}

.export-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
}

.export-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.export-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.export-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 310px;
}

.close-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  color: var(--text-muted);
}

.close-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.export-section {
  border: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.export-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-faint);
  margin-bottom: 4px;
  padding: 0;
}

.format-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.format-option {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  cursor: pointer;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}

.format-option:hover {
  background: var(--bg-hover);
}

.format-option.selected {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.format-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  font-weight: 600;
  padding: 3px 6px;
  border-radius: 5px;
  background: var(--bg-elevated);
  color: var(--text-muted);
  border: 1px solid var(--border);
  flex-shrink: 0;
}

.format-option.selected .format-badge {
  color: var(--accent);
  border-color: var(--accent);
}

.format-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.format-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.format-desc {
  font-size: 11px;
  color: var(--text-muted);
}

.dest-toggle {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.dest-toggle.single {
  grid-template-columns: 1fr;
}

.dest-option {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  cursor: pointer;
  transition: border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease;
}

.dest-option:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.dest-option.selected {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
}

.checkbox-row input {
  accent-color: var(--accent);
}

.export-error {
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(248, 113, 113, 0.14);
  border: 1px solid rgba(248, 113, 113, 0.35);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}

.export-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 2px;
}

.primary-btn {
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--accent);
  color: #09090b;
  font-weight: 600;
  font-size: 13px;
}

.primary-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.primary-btn:disabled,
.secondary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.secondary-btn {
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 13px;
}

.secondary-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
