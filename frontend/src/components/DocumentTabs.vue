<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { TabItem } from '../tabManager'
import type { LanguageCode } from '../settings'
import { translate, type MessageKey } from '../i18n'

const props = defineProps<{
  tabs: TabItem[]
  activeTabId: string | null
  language: LanguageCode
}>()

function t(key: MessageKey, params?: Record<string, string | number>): string {
  return translate(props.language, key, params)
}

const emit = defineEmits<{
  (e: 'activate', tabId: string): void
  (e: 'close', tabId: string): void
}>()

const listRef = ref<HTMLElement | null>(null)

const duplicateNames = computed(() => {
  const counts = new Map<string, number>()
  for (const tab of props.tabs) {
    const key = tab.note.name.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const dupes = new Set<string>()
  for (const [name, count] of counts.entries()) {
    if (count > 1) dupes.add(name)
  }
  return dupes
})

function tabHint(tab: TabItem): string {
  if (!duplicateNames.value.has(tab.note.name.toLowerCase())) return ''
  const parts = tab.note.path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length >= 2) {
    return parts[parts.length - 2]
  }
  return tab.note.workspaceName || ''
}

function onWheel(e: WheelEvent) {
  const el = listRef.value
  if (!el) return
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
    el.scrollLeft += e.deltaY
    e.preventDefault()
  }
}

function onAuxClick(e: MouseEvent, tabId: string) {
  if (e.button === 1) {
    e.preventDefault()
    emit('close', tabId)
  }
}

watch(
  () => props.activeTabId,
  async (activeId) => {
    if (!activeId) return
    await nextTick()
    const el = listRef.value?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
)
</script>

<template>
  <div
    v-if="tabs.length > 0"
    ref="listRef"
    class="tab-bar"
    role="tablist"
    :aria-label="t('tabs.openDocuments')"
    @wheel="onWheel"
  >
    <div
      v-for="tab in tabs"
      :key="tab.id"
      :data-tab-id="tab.id"
      class="tab-item"
      :class="{
        active: tab.id === activeTabId,
        dirty: tab.isDirty,
        conflict: tab.externalConflict,
      }"
      role="tab"
      :aria-selected="tab.id === activeTabId"
      :title="tab.note.path"
      @click="emit('activate', tab.id)"
      @auxclick="onAuxClick($event, tab.id)"
    >
      <span class="tab-label">
        <span class="tab-name">{{ tab.note.name }}</span>
        <span v-if="tabHint(tab)" class="tab-hint">{{ tabHint(tab) }}</span>
      </span>

      <span
        v-if="tab.externalConflict"
        class="tab-indicator conflict"
        :title="tab.externalDeleted ? t('tabs.deletedOnDisk') : t('tabs.changedOnDisk')"
        :aria-label="t('tabs.externalConflict')"
      >
        !
      </span>
      <span
        v-else-if="tab.isDirty"
        class="tab-indicator dirty"
        :title="t('tabs.unsavedChanges')"
        :aria-label="t('tabs.unsavedChanges')"
      >
        ●
      </span>

      <button
        type="button"
        class="tab-close"
        :title="t('tabs.closeTab', { name: tab.note.name })"
        :aria-label="t('tabs.closeTab', { name: tab.note.name })"
        @click.stop="emit('close', tab.id)"
      >
        ×
      </button>
    </div>
  </div>
</template>

<style scoped>
.tab-bar {
  display: flex;
  align-items: stretch;
  height: 36px;
  flex-shrink: 0;
  background: var(--bg-sidebar);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}

.tab-bar::-webkit-scrollbar {
  display: none;
}

.tab-item {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 96px;
  max-width: 220px;
  padding: 0 8px 0 12px;
  border-right: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 12.5px;
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
  transition: background-color 0.1s ease, color 0.1s ease;
}

.tab-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tab-item.active {
  background: var(--bg);
  color: var(--text);
  font-weight: 500;
}

.tab-item.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--accent);
}

.tab-item.conflict.active::after {
  background: var(--danger);
}

.tab-label {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.tab-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tab-hint {
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 1;
}

.tab-indicator {
  font-size: 10px;
  line-height: 1;
  flex-shrink: 0;
}

.tab-indicator.dirty {
  color: var(--accent);
}

.tab-indicator.conflict {
  color: var(--danger);
  font-weight: 700;
  font-size: 11px;
}

.tab-close {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  line-height: 1;
  color: var(--text-faint);
  flex-shrink: 0;
  opacity: 0.7;
  transition: background-color 0.1s ease, color 0.1s ease, opacity 0.1s ease;
}

.tab-item:hover .tab-close,
.tab-item.active .tab-close,
.tab-close:focus-visible {
  opacity: 1;
}

.tab-close:hover {
  background: var(--bg-elevated);
  color: var(--text);
}
</style>
