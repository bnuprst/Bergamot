<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Events } from '@wailsio/runtime'
import * as Workspace from '../bindings/bergamot/workspaceservice'
import type { FileNode, NoteDocument, SearchResult, TagCount } from '../bindings/bergamot/models'
import FileTreeItem from './components/FileTreeItem.vue'
import MarkdownEditor from './components/MarkdownEditor.vue'
import { NoteLifecycleController, type SaveState } from './noteLifecycle'

const workspacePath = ref('')
const tree = ref<FileNode[]>([])
const tags = ref<TagCount[]>([])
const searchResults = ref<SearchResult[]>([])

const searchQuery = ref('')
const activeTag = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)

const activeNote = ref<NoteDocument | null>(null)
const editorContent = ref('')
const saveState = ref<SaveState>('saved')
const statusError = ref('')

const theme = ref<'dark' | 'light'>(
  (localStorage.getItem('bergamot-theme') as 'dark' | 'light') || 'dark'
)
const wysiwyg = ref(localStorage.getItem('bergamot-wysiwyg') !== 'false')

let searchTimer: ReturnType<typeof setTimeout> | null = null
let unsubWorkspace: (() => void) | null = null
let unsubCloseRequested: (() => void) | null = null
let unsubDiscardClose: (() => void) | null = null

const lifecycle = new NoteLifecycleController({
  readFile: (relPath) => Workspace.ReadFile(relPath),
  saveFile: (relPath, content) => Workspace.SaveFile(relPath, content),
  renameFile: (oldRelPath, newName) => Workspace.RenameFile(oldRelPath, newName),
  deleteFile: (relPath) => Workspace.DeleteFile(relPath),
  onAfterSave: async () => {
    tags.value = (await Workspace.GetTags()) ?? []
  },
  onAfterMutate: () => refreshWorkspaceData(),
  onStateChange: (next) => {
    activeNote.value = next.activeNote
    editorContent.value = next.editorContent
    saveState.value = next.saveState
  },
  onError: (msg) => {
    statusError.value = msg
  },
  onClearError: () => {
    statusError.value = ''
  },
})

const isFiltering = computed(() => searchQuery.value.trim().length > 0 || activeTag.value.length > 0)

const workspaceName = computed(() => {
  if (!workspacePath.value) return 'No Workspace'
  const parts = workspacePath.value.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || workspacePath.value
})

const wordCount = computed(() => {
  const trimmed = editorContent.value.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
})

const charCount = computed(() => editorContent.value.length)

function applyTheme(mode: 'dark' | 'light') {
  document.documentElement.dataset.theme = mode
  localStorage.setItem('bergamot-theme', mode)
}

function toggleWysiwyg() {
  wysiwyg.value = !wysiwyg.value
  localStorage.setItem('bergamot-wysiwyg', String(wysiwyg.value))
}

function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  applyTheme(theme.value)
}

async function refreshWorkspaceData() {
  try {
    workspacePath.value = await Workspace.GetWorkspace()
    if (!workspacePath.value) {
      tree.value = []
      tags.value = []
      searchResults.value = []
      return
    }
    const [nextTree, nextTags] = await Promise.all([
      Workspace.GetTree(),
      Workspace.GetTags(),
    ])
    tree.value = nextTree ?? []
    tags.value = nextTags ?? []
    if (isFiltering.value) {
      await runSearch()
    }
  } catch (err) {
    statusError.value = String(err)
  }
}

async function pickWorkspace() {
  if (lifecycle.hasPendingSave()) {
    const saved = await lifecycle.flushSave()
    if (!saved) return
  }
  statusError.value = ''
  try {
    const dir = await Workspace.PickWorkspace()
    if (dir) {
      lifecycle.clearActiveNote()
      activeTag.value = ''
      searchQuery.value = ''
      await refreshWorkspaceData()
    }
  } catch (err) {
    statusError.value = String(err)
  }
}

async function openNote(relPath: string) {
  await lifecycle.openNote(relPath)
}

async function flushSave(): Promise<boolean> {
  return lifecycle.flushSave()
}

function onEditorChange(next: string) {
  lifecycle.onEditorChange(next)
}

async function createNote(dirRelPath = '') {
  if (!workspacePath.value) {
    await pickWorkspace()
    if (!workspacePath.value) return
  }
  const name = window.prompt('New note name (e.g. ideas.md):', '')
  if (!name?.trim()) return
  try {
    const createdPath = await Workspace.CreateFile(dirRelPath, name.trim())
    await refreshWorkspaceData()
    await openNote(createdPath)
  } catch (err) {
    statusError.value = String(err)
  }
}

async function renameNote(relPath: string, currentName: string) {
  const next = window.prompt('Rename note:', currentName)
  if (!next?.trim() || next.trim() === currentName) return
  await lifecycle.renameNote(relPath, next.trim())
}

async function deleteNote(relPath: string) {
  if (!window.confirm(`Delete "${relPath}"?`)) return
  await lifecycle.deleteNote(relPath)
}

async function runSearch() {
  if (!workspacePath.value) {
    searchResults.value = []
    return
  }
  try {
    searchResults.value = (await Workspace.Search(searchQuery.value, activeTag.value)) ?? []
  } catch (err) {
    statusError.value = String(err)
  }
}

function toggleTag(tag: string) {
  activeTag.value = activeTag.value === tag ? '' : tag
}

function clearFilters() {
  searchQuery.value = ''
  activeTag.value = ''
}

function onGlobalKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
    e.preventDefault()
    searchInputRef.value?.focus()
    searchInputRef.value?.select()
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
    e.preventDefault()
    void createNote('')
  }
}

watch([searchQuery, activeTag], () => {
  if (searchTimer) clearTimeout(searchTimer)
  if (!isFiltering.value) {
    searchResults.value = []
    return
  }
  searchTimer = setTimeout(() => {
    void runSearch()
  }, 120)
})

function onBeforeUnload() {
  if (lifecycle.hasPendingSave()) {
    void flushSave()
  }
}

onMounted(async () => {
  applyTheme(theme.value)
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('beforeunload', onBeforeUnload)
  unsubWorkspace = Events.On('workspace:changed', () => {
    void refreshWorkspaceData()
  })
  unsubCloseRequested = Events.On('app:close-requested', async (ev) => {
    const id = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '')
    let ok = false
    try {
      ok = await flushSave()
    } catch {
      ok = false
    }
    await Events.Emit('app:close-response', { id, ok })
  })
  unsubDiscardClose = Events.On('app:discard-and-close', () => {
    lifecycle.setDiscardOnClose(true)
  })
  await refreshWorkspaceData()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('beforeunload', onBeforeUnload)
  lifecycle.dispose()
  if (searchTimer) clearTimeout(searchTimer)
  unsubWorkspace?.()
  unsubCloseRequested?.()
  unsubDiscardClose?.()
})
</script>

<template>
  <div class="layout">
    <aside class="sidebar">
      <header class="sidebar-header">
        <button class="workspace-btn" :title="workspacePath || 'Open folder'" @click="pickWorkspace">
          <span class="folder-dot">◈</span>
          <span class="workspace-name">{{ workspaceName }}</span>
        </button>
        <button class="icon-btn" title="New Note (Ctrl+N)" @click="createNote('')">+</button>
      </header>

      <div class="search-box">
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          type="search"
          placeholder="Search notes… (Ctrl+K)"
          class="search-input"
        />
        <button v-if="isFiltering" class="clear-btn" title="Clear filters" @click="clearFilters">
          Clear
        </button>
      </div>

      <section v-if="tags.length" class="tags-section">
        <div class="section-label">Tags</div>
        <div class="tag-cloud">
          <button
            v-for="item in tags"
            :key="item.tag"
            class="tag-pill"
            :class="{ selected: activeTag === item.tag }"
            @click="toggleTag(item.tag)"
          >
            #{{ item.tag }} <span class="tag-count">{{ item.count }}</span>
          </button>
        </div>
      </section>

      <div class="list-area">
        <template v-if="!workspacePath">
          <div class="empty-sidebar">
            <p>Open a folder of Markdown notes to get started.</p>
            <button class="primary-btn" @click="pickWorkspace">Open Workspace</button>
          </div>
        </template>

        <template v-else-if="isFiltering">
          <div class="section-label">
            Matches ({{ searchResults.length }})
            <span v-if="activeTag" class="filter-chip">#{{ activeTag }}</span>
          </div>
          <div v-if="!searchResults.length" class="empty-hint">No matching notes.</div>
          <button
            v-for="res in searchResults"
            :key="res.path"
            class="search-item"
            :class="{ active: activeNote?.path === res.path }"
            @click="openNote(res.path)"
          >
            <div class="search-title">{{ res.title || res.name }}</div>
            <div class="search-path">{{ res.path }}</div>
            <div v-if="res.snippet" class="search-snippet">{{ res.snippet }}</div>
          </button>
        </template>

        <template v-else>
          <div class="section-label">Files</div>
          <div v-if="!tree.length" class="empty-hint">
            No Markdown files yet.
            <button class="link-btn" @click="createNote('')">Create one</button>
          </div>
          <FileTreeItem
            v-for="node in tree"
            :key="node.path"
            :node="node"
            :active-path="activeNote?.path ?? ''"
            @select="openNote"
            @create-in="createNote"
            @rename="renameNote"
            @delete="deleteNote"
          />
        </template>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div class="topbar-left">
          <span v-if="activeNote" class="active-path">{{ activeNote.path }}</span>
          <span v-else class="active-path muted">Bergamot</span>
          <div v-if="activeNote?.tags?.length" class="note-tags">
            <button
              v-for="t in activeNote.tags"
              :key="t"
              class="tag-pill small"
              @click="toggleTag(t)"
            >
              #{{ t }}
            </button>
          </div>
        </div>
        <div class="topbar-right">
          <span v-if="activeNote" class="save-badge" :class="saveState">
            {{ saveState === 'saved' ? 'Saved' : saveState === 'saving' ? 'Saving…' : 'Unsaved' }}
          </span>
          <button
            class="mode-btn"
            :class="{ active: wysiwyg }"
            title="Toggle WYSIWYG Live Preview / Raw Markdown"
            @click="toggleWysiwyg"
          >
            {{ wysiwyg ? 'Live' : 'Source' }}
          </button>
          <button class="icon-btn" title="Toggle theme" @click="toggleTheme">
            {{ theme === 'dark' ? '☀' : '☾' }}
          </button>
        </div>
      </header>

      <div v-if="statusError" class="error-banner">
        <span>{{ statusError }}</span>
        <button @click="statusError = ''">×</button>
      </div>

      <MarkdownEditor
        v-if="activeNote"
        :model-value="editorContent"
        :doc-key="activeNote.path"
        :theme="theme"
        :wysiwyg="wysiwyg"
        @update:model-value="onEditorChange"
        @save="flushSave"
      />

      <div v-else class="welcome">
        <h1>Bergamot</h1>
        <p>Fast WYSIWYG Markdown notes &amp; instant #tag search powered by Go + Wails v3 + CodeMirror 6.</p>
        <div class="welcome-actions">
          <button class="primary-btn" @click="pickWorkspace">
            {{ workspacePath ? 'Switch Workspace' : 'Open Workspace Folder' }}
          </button>
          <button v-if="workspacePath" class="secondary-btn" @click="createNote('')">
            New Note
          </button>
        </div>
      </div>

      <footer class="statusbar">
        <span>{{ workspacePath || 'No workspace selected' }}</span>
        <span v-if="activeNote">{{ wordCount }} words · {{ charCount }} chars</span>
      </footer>
    </main>
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.sidebar {
  width: 270px;
  min-width: 220px;
  max-width: 340px;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 10px;
  gap: 10px;
}

.sidebar-header {
  display: flex;
  align-items: center;
  gap: 6px;
}

.workspace-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  font-weight: 600;
}

.workspace-btn:hover {
  background: var(--bg-hover);
}

.folder-dot {
  color: var(--accent);
}

.workspace-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 16px;
}

.icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.search-box {
  display: flex;
  gap: 6px;
}

.search-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
}

.clear-btn {
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--text-muted);
  background: var(--bg-elevated);
}

.clear-btn:hover {
  color: var(--text);
}

.tags-section {
  max-height: 120px;
  overflow-y: auto;
}

.section-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-faint);
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.tag-cloud {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.tag-pill {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-muted);
  transition: background-color 0.12s ease, color 0.12s ease;
}

.tag-pill:hover,
.tag-pill.selected {
  background: var(--accent-soft);
  color: var(--accent);
}

.tag-pill.small {
  font-size: 11px;
  padding: 1px 7px;
}

.tag-count {
  opacity: 0.65;
  margin-left: 2px;
}

.list-area {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.search-item {
  text-align: left;
  padding: 8px;
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.search-item:hover {
  background: var(--bg-hover);
}

.search-item.active {
  background: var(--bg-active);
}

.search-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.search-path {
  font-size: 11px;
  color: var(--text-faint);
}

.search-snippet {
  font-size: 12px;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin-top: 2px;
}

.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}

.topbar {
  height: 44px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.active-path {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.active-path.muted {
  color: var(--text-muted);
}

.note-tags {
  display: flex;
  gap: 4px;
  overflow: hidden;
}

.save-badge {
  font-size: 12px;
  color: var(--text-faint);
}

.save-badge.dirty {
  color: var(--accent);
}

.mode-btn {
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  background: var(--bg-elevated);
  color: var(--text-muted);
  border: 1px solid var(--border);
}

.mode-btn:hover {
  color: var(--text);
}

.mode-btn.active {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: transparent;
}

.error-banner {
  background: rgba(248, 113, 113, 0.14);
  color: var(--danger);
  padding: 6px 14px;
  font-size: 12px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.welcome {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 32px;
  gap: 10px;
}

.welcome h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
}

.welcome p {
  margin: 0;
  max-width: 420px;
  color: var(--text-muted);
}

.welcome-actions {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}

.primary-btn {
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--accent);
  color: #09090b;
  font-weight: 600;
  font-size: 13px;
}

.primary-btn:hover {
  filter: brightness(1.08);
}

.secondary-btn {
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 13px;
}

.secondary-btn:hover {
  background: var(--bg-hover);
}

.empty-sidebar,
.empty-hint {
  padding: 12px 6px;
  color: var(--text-muted);
  font-size: 13px;
}

.link-btn {
  color: var(--accent);
  text-decoration: underline;
}

.filter-chip {
  color: var(--accent);
  text-transform: none;
}

.statusbar {
  height: 28px;
  padding: 0 14px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-faint);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
</style>
