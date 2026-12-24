<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Events } from '@wailsio/runtime'
import * as Workspace from '../bindings/bergamot/workspaceservice'
import type {
  FileNode,
  NoteDocument,
  SearchResult,
  TagCount,
  WorkspaceRoot,
} from '../bindings/bergamot/models'
import FileTreeItem from './components/FileTreeItem.vue'
import MarkdownEditor from './components/MarkdownEditor.vue'
import ExportDialog from './components/ExportDialog.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import DocumentTabs from './components/DocumentTabs.vue'
import type { ExportDestination, ExportFormat } from './exportOptions'
import type { SaveState } from './noteLifecycle'
import { SettingsStore, type AppSettings } from './settings'
import { TabManager, type TabItem } from './tabManager'
import { isPathInsideWorkspace, pathKey, relativeFromWorkspace, samePath } from './pathUtils'
import { TreeStateStore } from './treeState'
import { RefreshCoordinator } from './refreshCoordinator'
import { getWorktreeItemLabel, getWorktreeItemTooltip } from './worktreeLabel'
import type { ClipboardCopyOutcome } from './editor/tableWidget'
import {
  translate,
  translateBackendError,
  translatePlural,
  type MessageKey,
  type PluralBaseKey,
} from './i18n'
import {
  DEFAULT_SIDEBAR_WIDTH,
  KEYBOARD_RESIZE_LARGE_STEP,
  KEYBOARD_RESIZE_STEP,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampSidebarWidth,
  getMaxSidebarWidth,
  parseStoredSidebarWidth,
} from './sidebarResize'

const workspaces = ref<WorkspaceRoot[]>([])
const openFiles = ref<FileNode[]>([])
const tags = ref<TagCount[]>([])
const searchResults = ref<SearchResult[]>([])
const treeState = new TreeStateStore(
  typeof localStorage !== 'undefined' ? localStorage : null,
  (snapshot) => {
    treeStateSnapshot.value = snapshot
  }
)
const treeStateSnapshot = ref(treeState.getSnapshot())
const EMPTY_COLLAPSED_FOLDERS: ReadonlySet<string> = new Set()

const searchQuery = ref('')
const activeTag = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)

const tabs = ref<TabItem[]>([])
const activeTabId = ref<string | null>(null)
const retainedTabIds = ref<string[]>([])

const activeNote = ref<NoteDocument | null>(null)
const editorContent = ref('')
const saveState = ref<SaveState>('saved')
const externalConflict = ref(false)
const externalDeleted = ref(false)
const isShuttingDown = ref(false)
const statusError = ref('')
const watcherError = ref('')
const statusNotice = ref('')
const exportDialogOpen = ref(false)
const settingsDialogOpen = ref(false)
const exportTarget = ref<{ path: string; name: string; content: string } | null>(null)
const isExporting = ref(false)
const exportError = ref('')
let statusNoticeTimer: ReturnType<typeof setTimeout> | null = null

type UnsavedChoice = 'save' | 'discard' | 'cancel'

interface UnsavedDialogConfig {
  fileNames: string[]
}

const unsavedDialogRef = ref<HTMLDialogElement | null>(null)
const unsavedSaveBtnRef = ref<HTMLButtonElement | null>(null)
const unsavedDialogState = ref<UnsavedDialogConfig | null>(null)
let unsavedDialogResolve: ((choice: UnsavedChoice) => void) | null = null

function closeUnsavedDialog(choice: UnsavedChoice) {
  const resolver = unsavedDialogResolve
  unsavedDialogResolve = null
  if (unsavedDialogRef.value?.open) {
    unsavedDialogRef.value.close()
  }
  unsavedDialogState.value = null
  resolver?.(choice)
}

function promptUnsavedChanges(dirtyTabs: TabItem[]): Promise<UnsavedChoice> {
  if (unsavedDialogResolve) {
    closeUnsavedDialog('cancel')
  }
  unsavedDialogState.value = {
    fileNames: dirtyTabs.map((t) => t.note.name),
  }
  return new Promise<UnsavedChoice>((resolve) => {
    unsavedDialogResolve = resolve
    void nextTick(() => {
      if (unsavedDialogRef.value && !unsavedDialogRef.value.open) {
        unsavedDialogRef.value.showModal()
      }
      unsavedSaveBtnRef.value?.focus()
    })
  })
}

function onUnsavedBackdropClick(e: MouseEvent) {
  if (e.target === unsavedDialogRef.value) {
    closeUnsavedDialog('cancel')
  }
}

interface ModalConfig {
  mode: 'prompt' | 'confirm'
  title: string
  message?: string
  placeholder?: string
  confirmLabel: string
  danger?: boolean
  value: string
}

const modalRef = ref<HTMLDialogElement | null>(null)
const modalInputRef = ref<HTMLInputElement | null>(null)
const modalState = ref<ModalConfig | null>(null)
let modalResolve: ((result: string | boolean | null) => void) | null = null

function closeModal(result: string | boolean | null) {
  const resolver = modalResolve
  modalResolve = null
  if (modalRef.value?.open) {
    modalRef.value.close()
  }
  modalState.value = null
  resolver?.(result)
}

async function openPrompt(opts: {
  title: string
  message?: string
  placeholder?: string
  initialValue?: string
  confirmLabel?: string
  selectStem?: boolean
}): Promise<string | null> {
  if (modalResolve) closeModal(null)
  modalState.value = {
    mode: 'prompt',
    title: opts.title,
    message: opts.message,
    placeholder: opts.placeholder ?? '',
    confirmLabel: opts.confirmLabel ?? t('modal.ok'),
    value: opts.initialValue ?? '',
  }
  return new Promise<string | null>((resolve) => {
    modalResolve = (res) => resolve(typeof res === 'string' ? res : null)
    void nextTick(() => {
      modalRef.value?.showModal()
      const input = modalInputRef.value
      if (input) {
        input.focus()
        if (opts.selectStem && input.value) {
          const dot = input.value.lastIndexOf('.')
          input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
        } else {
          input.select()
        }
      }
    })
  })
}

async function openConfirm(opts: {
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
}): Promise<boolean> {
  if (modalResolve) closeModal(false)
  modalState.value = {
    mode: 'confirm',
    title: opts.title,
    message: opts.message,
    confirmLabel: opts.confirmLabel ?? t('modal.confirm'),
    danger: opts.danger,
    value: '',
  }
  return new Promise<boolean>((resolve) => {
    modalResolve = (res) => resolve(res === true)
    void nextTick(() => {
      modalRef.value?.showModal()
    })
  })
}

function onModalSubmit() {
  if (!modalState.value) return
  if (modalState.value.mode === 'prompt') {
    closeModal(modalState.value.value)
  } else {
    closeModal(true)
  }
}

function onModalBackdropClick(e: MouseEvent) {
  if (e.target === modalRef.value) {
    closeModal(modalState.value?.mode === 'confirm' ? false : null)
  }
}

const settingsStore = new SettingsStore(
  typeof localStorage !== 'undefined' ? localStorage : null
)
const settings = ref<AppSettings>(settingsStore.getSnapshot())
const theme = computed<'dark' | 'light'>(() => settings.value.theme)
const wysiwyg = computed<boolean>(() => settings.value.defaultMode === 'live')

function t(key: MessageKey, params?: Record<string, string | number>): string {
  return translate(settings.value.language, key, params)
}

function tp(baseKey: PluralBaseKey, count: number, extra?: Record<string, string | number>): string {
  return translatePlural(settings.value.language, baseKey, count, extra)
}

function formatError(err: unknown): string {
  return translateBackendError(settings.value.language, err)
}

function applyLanguage(lang: AppSettings['language']) {
  document.documentElement.lang = lang
  void Workspace.SetLocale(lang).catch(() => {})
}

const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1180)
const sidebarWidth = ref(parseStoredSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)))
const isResizingSidebar = ref(false)
const maxSidebarWidth = computed(() => getMaxSidebarWidth(viewportWidth.value))
const effectiveSidebarWidth = computed(() =>
  clampSidebarWidth(sidebarWidth.value, viewportWidth.value)
)

let resizePointerId: number | null = null
let resizeStartX = 0
let resizeStartWidth = DEFAULT_SIDEBAR_WIDTH
let resizeDidMove = false

function persistSidebarWidth(width: number) {
  localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width))
}

function onWindowResize() {
  viewportWidth.value = window.innerWidth
}

function onSidebarResizeStart(e: PointerEvent) {
  if (e.button !== 0) return
  e.preventDefault()
  const handle = e.currentTarget as HTMLElement | null
  resizePointerId = e.pointerId
  resizeStartX = e.clientX
  resizeStartWidth = effectiveSidebarWidth.value
  resizeDidMove = false
  isResizingSidebar.value = true
  handle?.setPointerCapture(e.pointerId)
}

function onSidebarResizeMove(e: PointerEvent) {
  if (!isResizingSidebar.value || e.pointerId !== resizePointerId) return
  const deltaX = e.clientX - resizeStartX
  if (!resizeDidMove && Math.round(deltaX) === 0) return
  resizeDidMove = true
  sidebarWidth.value = clampSidebarWidth(resizeStartWidth + deltaX, viewportWidth.value)
}

function finishSidebarResize(e: PointerEvent) {
  if (!isResizingSidebar.value || e.pointerId !== resizePointerId) return
  const handle = e.currentTarget as HTMLElement | null
  if (handle?.hasPointerCapture(e.pointerId)) {
    handle.releasePointerCapture(e.pointerId)
  }
  const didMove = resizeDidMove
  resizePointerId = null
  resizeDidMove = false
  isResizingSidebar.value = false
  if (didMove) {
    sidebarWidth.value = effectiveSidebarWidth.value
    persistSidebarWidth(sidebarWidth.value)
  }
}

function resetSidebarWidth() {
  sidebarWidth.value = DEFAULT_SIDEBAR_WIDTH
  persistSidebarWidth(sidebarWidth.value)
}

function onSidebarResizerKeydown(e: KeyboardEvent) {
  const step = e.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP : KEYBOARD_RESIZE_STEP
  let nextWidth: number | null = null
  if (e.key === 'ArrowLeft') {
    nextWidth = clampSidebarWidth(effectiveSidebarWidth.value - step, viewportWidth.value)
  } else if (e.key === 'ArrowRight') {
    nextWidth = clampSidebarWidth(effectiveSidebarWidth.value + step, viewportWidth.value)
  } else if (e.key === 'Home') {
    nextWidth = MIN_SIDEBAR_WIDTH
  } else if (e.key === 'End') {
    nextWidth = maxSidebarWidth.value
  } else if (e.key === 'Enter' || e.key === '0') {
    nextWidth = DEFAULT_SIDEBAR_WIDTH
  }
  if (nextWidth === null) return
  e.preventDefault()
  sidebarWidth.value = nextWidth
  persistSidebarWidth(nextWidth)
}

let searchTimer: ReturnType<typeof setTimeout> | null = null
let unsubWorkspace: (() => void) | null = null
let unsubWatcherError: (() => void) | null = null
let unsubCloseRequested: (() => void) | null = null
let unsubCloseCancelled: (() => void) | null = null
let unsubDiscardClose: (() => void) | null = null
let unsubSettings: (() => void) | null = null
let activeCloseRequestId = ''

const tabManager = new TabManager({
  readFile: (targetPath) => Workspace.ReadFile(targetPath),
  saveFile: (targetPath, content, options) =>
    Workspace.SaveFileChecked(
      targetPath,
      content,
      options?.expectedHash ?? '',
      options?.force === true,
      options?.createOnly === true
    ),
  renameFile: (oldPath, newName) => Workspace.RenameFile(oldPath, newName),
  deleteFile: (targetPath) => Workspace.DeleteFile(targetPath),
  onAfterSave: async () => {
    tags.value = (await Workspace.GetTags()) ?? []
  },
  onAfterMutate: () => refreshWorkspaceData(),
  onExternalReload: (_tabId, _note, isActive) => {
    if (isActive) {
      showStatusNotice(t('notice.reloadedFromDisk'))
    }
  },
  onStateChange: (next) => {
    tabs.value = next.tabs
    activeTabId.value = next.activeTabId
    retainedTabIds.value = next.retainedTabIds
    const active = next.activeTab
    activeNote.value = active ? active.note : null
    editorContent.value = active ? active.editorContent : ''
    saveState.value = active ? active.saveState : 'saved'
    externalConflict.value = active ? active.externalConflict : false
    externalDeleted.value = active ? active.externalDeleted : false
  },
  onError: (msg) => {
    statusError.value = formatError(msg)
  },
  onClearError: () => {
    statusError.value = ''
  },
  autosaveEnabled: settings.value.autosave,
  autosaveDelayMs: settings.value.autosaveDelayMs,
  storage: typeof localStorage !== 'undefined' ? localStorage : null,
})

const hasAnySource = computed(() => workspaces.value.length > 0 || openFiles.value.length > 0)
const isFiltering = computed(() => searchQuery.value.trim().length > 0 || activeTag.value.length > 0)

function relativeNotePath(note: NoteDocument): string {
  if (note.workspacePath) {
    return relativeFromWorkspace(note.workspacePath, note.path)
  }
  return note.relPath || note.name
}

const activeDisplayPath = computed(() => {
  const note = activeNote.value
  if (!note) return 'Bergamot'
  if (note.isStandalone) return note.name
  const rel = relativeNotePath(note)
  if (workspaces.value.length > 1 && note.workspaceName) {
    return `${note.workspaceName} / ${rel}`
  }
  return rel
})

const statusBarLeft = computed(() => {
  if (activeNote.value) return activeNote.value.path
  if (workspaces.value.length === 1) return workspaces.value[0].path
  if (workspaces.value.length > 1) return tp('statusbar.workspacesOpen', workspaces.value.length)
  if (openFiles.value.length > 0) {
    return tp('statusbar.openFiles', openFiles.value.length)
  }
  return t('statusbar.noSource')
})

const wordCount = computed(() => {
  const trimmed = editorContent.value.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
})

const charCount = computed(() => editorContent.value.length)

function formatSearchPath(res: SearchResult): string {
  if (res.isStandalone) return res.path
  if (workspaces.value.length > 1 && res.workspaceName && res.relPath) {
    return `${res.workspaceName} / ${res.relPath}`
  }
  return res.relPath || res.path
}

function isWorkspaceCollapsed(wsPath: string): boolean {
  return treeStateSnapshot.value.collapsedWorkspaces.has(pathKey(wsPath))
}

function toggleWorkspaceCollapse(wsPath: string) {
  treeState.toggleWorkspace(wsPath)
}

function getCollapsedFolders(wsPath: string): ReadonlySet<string> {
  return treeStateSnapshot.value.collapsedFoldersByWorkspace.get(pathKey(wsPath)) ?? EMPTY_COLLAPSED_FOLDERS
}

function toggleDirCollapse(wsPath: string, dirPath: string) {
  treeState.toggleFolder(wsPath, dirPath)
}

function applyTheme(mode: 'dark' | 'light') {
  document.documentElement.dataset.theme = mode
}

function updateSettings(patch: Partial<AppSettings>) {
  settingsStore.update(patch)
}

function resetSettings() {
  settingsStore.reset()
}

function toggleWysiwyg() {
  settingsStore.update({
    defaultMode: settings.value.defaultMode === 'live' ? 'source' : 'live',
  })
}

function toggleTheme() {
  settingsStore.update({
    theme: settings.value.theme === 'dark' ? 'light' : 'dark',
  })
}

function findNodeInTree(nodes: FileNode[] | null | undefined, targetPath: string): FileNode | null {
  if (!nodes) return null
  for (const node of nodes) {
    if (!node.isDir && samePath(node.path, targetPath)) {
      return node
    }
    if (node.isDir && node.children?.length) {
      const found = findNodeInTree(node.children, targetPath)
      if (found) return found
    }
  }
  return null
}

function syncOpenNotesOwnership() {
  tabManager.syncNotesMetadata((note) => {
    if (openFiles.value.some((f) => samePath(f.path, note.path))) {
      if (note.isStandalone && !note.workspacePath && !note.workspaceName && !note.relPath) {
        return null
      }
      return {
        isStandalone: true,
        workspacePath: '',
        workspaceName: '',
        relPath: '',
      }
    }

    for (const ws of workspaces.value) {
      const node = findNodeInTree(ws.children, note.path)
      if (node) {
        const nextRel = node.relPath || relativeFromWorkspace(ws.path, note.path)
        if (
          !note.isStandalone &&
          samePath(note.workspacePath || '', ws.path) &&
          note.workspaceName === ws.name &&
          note.relPath === nextRel
        ) {
          return null
        }
        return {
          isStandalone: false,
          workspacePath: ws.path,
          workspaceName: ws.name,
          relPath: nextRel,
        }
      }
    }

    return null
  })
}

const refreshCoordinator = new RefreshCoordinator(async () => {
  try {
    const [nextWorkspaces, nextOpenFiles, nextTags, nextWatcherError] = await Promise.all([
      Workspace.GetWorkspaces(),
      Workspace.GetOpenFiles(),
      Workspace.GetTags(),
      Workspace.GetWatcherError(),
    ])
    workspaces.value = nextWorkspaces ?? []
    openFiles.value = nextOpenFiles ?? []
    tags.value = nextTags ?? []
    watcherError.value = nextWatcherError ?? ''
    treeState.prune(workspaces.value)
    syncOpenNotesOwnership()
    if (!hasAnySource.value) {
      searchResults.value = []
    } else if (isFiltering.value) {
      await runSearch()
    }
  } catch (err) {
    statusError.value = String(err)
  }
})

async function refreshWorkspaceData() {
  await refreshCoordinator.request()
}

async function refreshWorkspaceWatches() {
  statusError.value = ''
  try {
    await Workspace.RefreshWorkspace()
    await refreshWorkspaceData()
    await tabManager.reloadAllFromDisk()
    showStatusNotice(t('notice.workspaceRefreshed'))
  } catch (err) {
    statusError.value = formatError(err)
  }
}

async function pickWorkspace() {
  statusError.value = ''
  try {
    const dir = await Workspace.PickWorkspace()
    if (dir) {
      treeState.setWorkspaceCollapsed(dir, false)
      await refreshWorkspaceData()
    }
  } catch (err) {
    statusError.value = String(err)
  }
}

async function closeScopeWithPrompt(
  matches: (notePath: string) => boolean,
  performClose: () => Promise<void>
): Promise<boolean> {
  if (!settings.value.autosave) {
    const dirtyTabs = tabManager.getDirtyTabs(matches)
    if (dirtyTabs.length > 0) {
      const choice = await promptUnsavedChanges(dirtyTabs)
      if (choice === 'cancel') return false
      if (choice === 'discard') {
        return tabManager.closeScope(matches, performClose, { discard: true })
      }
    }
  }
  return tabManager.closeScope(matches, performClose)
}

async function removeWorkspace(wsPath: string) {
  const matchesClosingWorkspace = (notePath: string) => {
    if (!isPathInsideWorkspace(wsPath, notePath)) return false
    if (openFiles.value.some((f) => samePath(f.path, notePath))) return false
    const remainingWorkspaces = workspaces.value.filter((ws) => !samePath(ws.path, wsPath))
    if (remainingWorkspaces.some((ws) => isPathInsideWorkspace(ws.path, notePath))) return false
    return true
  }

  statusError.value = ''
  await closeScopeWithPrompt(matchesClosingWorkspace, async () => {
    await Workspace.RemoveWorkspace(wsPath)
    workspaces.value = workspaces.value.filter((ws) => !samePath(ws.path, wsPath))
    treeState.removeWorkspace(wsPath)
  })
}

async function pickFiles() {
  statusError.value = ''
  try {
    const opened = await Workspace.PickFiles()
    if (opened && opened.length > 0) {
      await refreshWorkspaceData()
      await tabManager.openTabs(opened)
    }
  } catch (err) {
    statusError.value = String(err)
  }
}

async function closeStandaloneFile(filePath: string) {
  statusError.value = ''
  await closeScopeWithPrompt(
    (notePath) => samePath(notePath, filePath),
    async () => {
      await Workspace.CloseStandaloneFile(filePath)
      openFiles.value = openFiles.value.filter((f) => !samePath(f.path, filePath))
    }
  )
}

async function openNote(targetPath: string) {
  await tabManager.openTab(targetPath)
}

function activateTab(tabId: string) {
  tabManager.activateTab(tabId)
}

async function closeTab(tabId: string) {
  if (!settings.value.autosave) {
    const target = tabs.value.find((t) => t.id === tabId)
    if (target && (target.isDirty || target.externalConflict || tabManager.hasPendingSave(tabId))) {
      tabManager.activateTab(tabId)
      const choice = await promptUnsavedChanges([target])
      if (choice === 'cancel') return
      if (choice === 'discard') {
        await tabManager.closeTab(tabId, { discard: true })
        return
      }
    }
  }
  await tabManager.closeTab(tabId)
}

async function flushSave(): Promise<boolean> {
  return tabManager.flushSave()
}

function onEditorChange(next: string, docKey?: string) {
  tabManager.onEditorChange(next, docKey)
}

function onEditorCopied(outcome: ClipboardCopyOutcome) {
  if (outcome === 'failed') {
    statusError.value = t('error.clipboardFailed')
    return
  }
  showStatusNotice(t(outcome === 'plain-fallback' ? 'notice.copiedPlainFallback' : 'notice.copied'))
}

async function reloadActiveNoteFromDisk() {
  await tabManager.reloadFromDisk(undefined, { force: true })
}

async function keepLocalNoteChanges() {
  await tabManager.keepLocalChanges()
}

async function recreateDeletedNote() {
  await tabManager.recreateDeletedFile()
}

async function acceptExternalNoteDeletion() {
  await tabManager.acceptExternalDeletion()
}

function onWindowFocus() {
  void tabManager.reloadAllFromDisk()
}

function defaultNewNoteDir(): string {
  if (activeNote.value && !activeNote.value.isStandalone && activeNote.value.workspacePath) {
    return activeNote.value.workspacePath
  }
  return workspaces.value[0]?.path ?? ''
}

async function createNote(dirPath = '') {
  let targetDir = dirPath || defaultNewNoteDir()
  if (!targetDir) {
    await pickWorkspace()
    targetDir = defaultNewNoteDir()
    if (!targetDir) return
  }
  const name = await openPrompt({
    title: t('modal.newNoteTitle'),
    message: t('modal.newNoteMessage'),
    placeholder: t('modal.newNotePlaceholder'),
    confirmLabel: t('modal.create'),
  })
  if (!name?.trim()) return
  try {
    const createdPath = await Workspace.CreateFile(targetDir, name.trim())
    await refreshWorkspaceData()
    await openNote(createdPath)
  } catch (err) {
    statusError.value = formatError(err)
  }
}

async function renameNote(targetPath: string, currentName: string) {
  const next = await openPrompt({
    title: t('modal.renameNoteTitle'),
    initialValue: currentName,
    confirmLabel: t('modal.rename'),
    selectStem: true,
  })
  if (!next?.trim() || next.trim() === currentName) return
  await tabManager.renameNote(targetPath, next.trim())
}

async function deleteNote(targetPath: string) {
  const label = targetPath.split('/').pop() || targetPath
  const confirmed = await openConfirm({
    title: t('modal.deleteNoteTitle'),
    message: t('modal.deleteNoteMessage', { name: label }),
    confirmLabel: t('modal.delete'),
    danger: true,
  })
  if (!confirmed) return
  await tabManager.deleteNote(targetPath)
}

async function runSearch() {
  if (!hasAnySource.value) {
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

function showStatusNotice(message: string) {
  statusNotice.value = message
  if (statusNoticeTimer) clearTimeout(statusNoticeTimer)
  statusNoticeTimer = setTimeout(() => {
    statusNotice.value = ''
    statusNoticeTimer = null
  }, 4500)
}

function openExportDialog() {
  const note = activeNote.value
  if (!note || isExporting.value) return
  exportError.value = ''
  exportTarget.value = {
    path: note.path,
    name: note.name,
    content: editorContent.value,
  }
  exportDialogOpen.value = true
}

function closeExportDialog() {
  if (isExporting.value) return
  exportError.value = ''
  exportDialogOpen.value = false
  exportTarget.value = null
}

async function handleExport(payload: {
  format: ExportFormat
  destination: ExportDestination
  openAfter: boolean
}) {
  const target = exportTarget.value
  if (!target || isExporting.value) return
  exportError.value = ''
  isExporting.value = true
  try {
    const sourcePath = target.path
    let snapshotContent = target.content
    const openTab = tabManager.findTabByPath(sourcePath)
    if (openTab) {
      snapshotContent = openTab.editorContent
      if (settings.value.autosave && tabManager.hasPendingSave(openTab.id)) {
        await tabManager.flushSave(openTab.id)
      }
      const updatedTab = tabManager.findTabByPath(sourcePath)
      if (updatedTab) {
        snapshotContent = updatedTab.editorContent
      }
    }

    let res = await Workspace.ExportNote({
      sourcePath,
      content: snapshotContent,
      hasContent: true,
      format: payload.format,
      destination: payload.destination,
      openAfter: payload.openAfter,
    })
    while (res.needsOverwriteConfirm && res.confirmToken) {
      const targetName = res.outputPath.split(/[\\/]/).pop() || res.outputPath
      const confirmed = await openConfirm({
        title: t('modal.replaceTitle'),
        message: t('modal.replaceMessage', { name: targetName }),
        confirmLabel: t('modal.replace'),
        danger: true,
      })
      if (!confirmed) {
        return
      }
      res = await Workspace.ExportNote({
        sourcePath,
        content: snapshotContent,
        hasContent: true,
        format: payload.format,
        destination: payload.destination,
        openAfter: payload.openAfter,
        confirmToken: res.confirmToken,
      })
    }
    if (!res.cancelled) {
      exportDialogOpen.value = false
      exportTarget.value = null
      const outName = res.outputPath.split(/[\\/]/).pop() || res.outputPath
      showStatusNotice(t('notice.exported', { name: outName }))
    }
  } catch (err) {
    exportError.value = formatError(err)
  } finally {
    isExporting.value = false
  }
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.defaultPrevented) return
  if (modalState.value || exportDialogOpen.value || settingsDialogOpen.value || unsavedDialogState.value) {
    return
  }
  const key = e.key.toLowerCase()
  const mod = e.ctrlKey || e.metaKey

  if (mod && !e.altKey && !e.shiftKey && e.key === ',') {
    e.preventDefault()
    settingsDialogOpen.value = true
    return
  }

  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
    if (tabs.value.length > 1) {
      e.preventDefault()
      if (e.shiftKey) {
        tabManager.activatePrevTab()
      } else {
        tabManager.activateNextTab()
      }
    }
    return
  }

  if (mod && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
    const idx = Number(e.key)
    if (idx <= tabs.value.length) {
      e.preventDefault()
      tabManager.activateTabByIndex(idx)
    }
    return
  }

  if (mod && !e.altKey && !e.shiftKey && key === 'w') {
    if (activeTabId.value) {
      e.preventDefault()
      void closeTab(activeTabId.value)
    }
    return
  }

  if (mod && !e.altKey && !e.shiftKey && key === 's') {
    if (activeTabId.value) {
      e.preventDefault()
      void flushSave()
    }
    return
  }

  if (mod && !e.altKey && !e.shiftKey && (key === 'k' || key === 'p')) {
    e.preventDefault()
    searchInputRef.value?.focus()
    searchInputRef.value?.select()
  }
  if (mod && !e.altKey && !e.shiftKey && key === 'n') {
    e.preventDefault()
    void createNote('')
  }
  if (mod && !e.altKey && !e.shiftKey && key === 'o') {
    e.preventDefault()
    void pickFiles()
  }
  if (mod && !e.altKey && !e.shiftKey && key === 'e' && activeNote.value) {
    e.preventDefault()
    openExportDialog()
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
  if (settings.value.autosave && tabManager.hasPendingSave()) {
    void tabManager.flushAllSaves()
  }
}

onMounted(async () => {
  applyTheme(theme.value)
  applyLanguage(settings.value.language)
  unsubSettings = settingsStore.subscribe((next) => {
    const prevLang = settings.value.language
    settings.value = next
    applyTheme(next.theme)
    if (next.language !== prevLang) {
      applyLanguage(next.language)
    }
    tabManager.setAutosaveConfig({
      enabled: next.autosave,
      delayMs: next.autosaveDelayMs,
    })
  })
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('beforeunload', onBeforeUnload)
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('focus', onWindowFocus)
  unsubWorkspace = Events.On('workspace:changed', (ev) => {
    const reason = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '')
    void refreshWorkspaceData()
    if (reason === 'fs' || reason === 'refresh') {
      void tabManager.reloadAllFromDisk()
    }
  })
  unsubWatcherError = Events.On('workspace:watcher-error', (ev) => {
    watcherError.value = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '')
  })
  unsubCloseRequested = Events.On('app:close-requested', async (ev) => {
    const id = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '')
    activeCloseRequestId = id

    if (!settings.value.autosave) {
      const dirtyTabs = tabManager.getDirtyTabs()
      if (dirtyTabs.length === 0) {
        await Events.Emit('app:close-response', { id, ok: true })
        return
      }
      isShuttingDown.value = true
      await Events.Emit('app:close-response', { id, ok: false, waiting: true })
      const choice = await promptUnsavedChanges(dirtyTabs)
      if (choice === 'cancel') {
        if (activeCloseRequestId === id) {
          activeCloseRequestId = ''
          isShuttingDown.value = false
        }
        await Events.Emit('app:close-response', { id, ok: false, cancelled: true })
        return
      }
      if (choice === 'discard') {
        tabManager.setDiscardOnClose(true)
        await Events.Emit('app:close-response', { id, ok: true })
        return
      }
      // choice === 'save': resume Go's close timeout before flushing saves
      await Events.Emit('app:close-response', { id, ok: false, resuming: true })
      let ok = false
      try {
        ok = await tabManager.flushAllSaves()
      } catch {
        ok = false
      }
      if (activeCloseRequestId === id && !ok) {
        activeCloseRequestId = ''
        isShuttingDown.value = false
      }
      await Events.Emit('app:close-response', { id, ok })
      return
    }

    isShuttingDown.value = true
    let ok = false
    try {
      ok = await tabManager.flushAllSaves()
    } catch {
      ok = false
    }
    if (activeCloseRequestId === id && !ok) {
      activeCloseRequestId = ''
      isShuttingDown.value = false
    }
    await Events.Emit('app:close-response', { id, ok })
  })
  unsubCloseCancelled = Events.On('app:close-cancelled', (ev) => {
    const id = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '')
    if (!id || activeCloseRequestId === id) {
      activeCloseRequestId = ''
      isShuttingDown.value = false
    }
  })
  unsubDiscardClose = Events.On('app:discard-and-close', () => {
    tabManager.setDiscardOnClose(true)
  })
  await refreshWorkspaceData()
  const initialNotes = (await Workspace.GetInitialNotes()) ?? []
  await tabManager.restoreSession(initialNotes)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('focus', onWindowFocus)
  tabManager.dispose()
  if (searchTimer) clearTimeout(searchTimer)
  if (statusNoticeTimer) clearTimeout(statusNoticeTimer)
  unsubWorkspace?.()
  unsubWatcherError?.()
  unsubCloseRequested?.()
  unsubCloseCancelled?.()
  unsubDiscardClose?.()
  unsubSettings?.()
})
</script>

<template>
  <div class="layout" :class="{ resizing: isResizingSidebar }">
    <aside class="sidebar" :style="{ width: `${effectiveSidebarWidth}px` }">
      <header class="sidebar-header">
        <div class="brand-title">
          <img class="brand-icon" src="/favicon.png" alt="" aria-hidden="true" />
          <span class="workspace-name">Bergamot</span>
        </div>
        <div class="header-actions">
          <button class="icon-btn" :title="t('sidebar.openFileTitle')" @click="pickFiles">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" />
              <path d="M9.5 2v3.5H13" />
            </svg>
          </button>
          <button class="icon-btn" :title="t('sidebar.addWorkspaceTitle')" @click="pickWorkspace">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
              <path d="M8 7v3.5M6.25 8.75h3.5" />
            </svg>
          </button>
          <button class="icon-btn" :title="t('sidebar.newNoteTitle')" @click="createNote('')">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 3.5v9M3.5 8h9" />
            </svg>
          </button>
        </div>
      </header>

      <div class="search-box">
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          type="search"
          :placeholder="t('sidebar.searchPlaceholder')"
          class="search-input"
        />
        <button v-if="isFiltering" class="clear-btn" :title="t('sidebar.clearFiltersTitle')" @click="clearFilters">
          {{ t('sidebar.clearFilters') }}
        </button>
      </div>

      <section v-if="tags.length" class="tags-section">
        <div class="section-label">{{ t('sidebar.tags') }}</div>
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
        <template v-if="!hasAnySource">
          <div class="empty-sidebar">
            <p>{{ t('sidebar.emptyHint') }}</p>
            <div class="empty-actions">
              <button class="primary-btn" @click="pickWorkspace">{{ t('sidebar.addWorkspace') }}</button>
              <button class="secondary-btn" @click="pickFiles">{{ t('sidebar.openFile') }}</button>
            </div>
          </div>
        </template>

        <template v-else-if="isFiltering">
          <div class="section-label">
            {{ t('sidebar.matches', { count: searchResults.length }) }}
            <span v-if="activeTag" class="filter-chip">#{{ activeTag }}</span>
          </div>
          <div v-if="!searchResults.length" class="empty-hint">{{ t('sidebar.noMatchingNotes') }}</div>
          <button
            v-for="res in searchResults"
            :key="res.path"
            class="search-item"
            :class="{ active: activeNote && samePath(activeNote.path, res.path) }"
            @click="openNote(res.path)"
          >
            <div class="search-title">{{ res.title || res.name }}</div>
            <div class="search-path">{{ formatSearchPath(res) }}</div>
            <div v-if="res.snippet" class="search-snippet">{{ res.snippet }}</div>
          </button>
        </template>

        <template v-else>
          <section v-if="openFiles.length" class="sidebar-group">
            <div class="section-label">
              <span>{{ t('sidebar.openFiles') }}</span>
              <button
                class="section-mini-btn"
                :title="t('sidebar.openFileTitle')"
                @click="pickFiles"
              >
                +
              </button>
            </div>
            <div
              v-for="file in openFiles"
              :key="file.path"
              class="standalone-row"
              :class="{ active: activeNote && samePath(activeNote.path, file.path) }"
              @click="openNote(file.path)"
            >
              <span class="standalone-icon">•</span>
              <span class="standalone-label" :title="getWorktreeItemTooltip(file, settings.worktreeLabel)">
                {{ getWorktreeItemLabel(file, settings.worktreeLabel) }}
              </span>
              <div class="row-actions" @click.stop>
                <button
                  class="mini-btn"
                  :title="t('sidebar.renameFileTitle')"
                  @click="renameNote(file.path, file.name)"
                >
                  ✎
                </button>
                <button
                  class="mini-btn"
                  :title="t('sidebar.closeFileTitle')"
                  @click="closeStandaloneFile(file.path)"
                >
                  ×
                </button>
              </div>
            </div>
          </section>

          <section v-if="workspaces.length" class="sidebar-group">
            <div class="section-label">
              <span>{{ t('sidebar.workspaces') }}</span>
              <div class="section-label-actions">
                <button
                  class="section-mini-btn"
                  :title="t('sidebar.refreshWorkspace')"
                  :aria-label="t('sidebar.refreshWorkspace')"
                  @click="refreshWorkspaceWatches"
                >
                  ↻
                </button>
                <button
                  class="section-mini-btn"
                  :title="t('sidebar.addWorkspaceTitle')"
                  @click="pickWorkspace"
                >
                  +
                </button>
              </div>
            </div>
            <div v-for="ws in workspaces" :key="ws.path" class="workspace-group">
              <div
                class="workspace-row"
                :title="ws.path"
                @click="toggleWorkspaceCollapse(ws.path)"
              >
                <span class="ws-chevron">{{ isWorkspaceCollapsed(ws.path) ? '▸' : '▾' }}</span>
                <span class="ws-dot">◈</span>
                <span class="ws-label">{{ ws.name }}</span>
                <div class="row-actions" @click.stop>
                  <button
                    class="mini-btn"
                    :title="t('sidebar.newNoteInWorkspaceTitle')"
                    @click="createNote(ws.path)"
                  >
                    +
                  </button>
                  <button
                    class="mini-btn"
                    :title="t('sidebar.removeWorkspaceTitle')"
                    @click="removeWorkspace(ws.path)"
                  >
                    ×
                  </button>
                </div>
              </div>

              <div v-if="!isWorkspaceCollapsed(ws.path)" class="workspace-children">
                <div v-if="!ws.children?.length" class="empty-hint ws-empty">
                  {{ t('sidebar.noMarkdownFiles') }}
                  <button class="link-btn" @click="createNote(ws.path)">{{ t('sidebar.createOne') }}</button>
                </div>
                <FileTreeItem
                  v-for="node in ws.children ?? []"
                  :key="node.path"
                  :node="node"
                  :active-path="activeNote?.path ?? ''"
                  :collapsed-folders="getCollapsedFolders(ws.path)"
                  :worktree-label="settings.worktreeLabel"
                  :language="settings.language"
                  :depth="1"
                  @select="openNote"
                  @toggle-dir="toggleDirCollapse(ws.path, $event)"
                  @create-in="createNote"
                  @rename="renameNote"
                  @delete="deleteNote"
                />
              </div>
            </div>
          </section>
        </template>
      </div>
    </aside>

    <div
      class="sidebar-resizer"
      :class="{ active: isResizingSidebar }"
      role="separator"
      aria-orientation="vertical"
      :aria-label="t('sidebar.resizeLabel')"
      :aria-valuemin="MIN_SIDEBAR_WIDTH"
      :aria-valuemax="maxSidebarWidth"
      :aria-valuenow="effectiveSidebarWidth"
      tabindex="0"
      :title="t('sidebar.resizeTitle')"
      @pointerdown="onSidebarResizeStart"
      @pointermove="onSidebarResizeMove"
      @pointerup="finishSidebarResize"
      @pointercancel="finishSidebarResize"
      @lostpointercapture="finishSidebarResize"
      @dblclick="resetSidebarWidth"
      @keydown="onSidebarResizerKeydown"
    />

    <main class="main">
      <header class="topbar">
        <div class="topbar-left">
          <span
            class="active-path"
            :class="{ muted: !activeNote }"
            :title="activeNote?.path || ''"
          >
            {{ activeDisplayPath }}
          </span>
          <span v-if="activeNote?.isStandalone" class="standalone-badge">{{ t('topbar.standaloneBadge') }}</span>
          <div v-if="activeNote?.tags?.length" class="note-tags">
            <button
              v-for="tTag in activeNote.tags"
              :key="tTag"
              class="tag-pill small"
              @click="toggleTag(tTag)"
            >
              #{{ tTag }}
            </button>
          </div>
        </div>
        <div class="topbar-right">
          <span v-if="activeNote" class="save-badge" :class="saveState">
            {{ saveState === 'saved' ? t('topbar.saved') : saveState === 'saving' ? t('topbar.saving') : t('topbar.unsaved') }}
          </span>
          <button
            v-if="activeNote && saveState === 'dirty'"
            class="save-btn"
            :title="t('topbar.saveTitle')"
            @click="flushSave"
          >
            {{ t('topbar.save') }}
          </button>
          <button
            v-if="activeNote"
            class="icon-btn"
            :title="t('topbar.exportTitle')"
            :aria-label="t('topbar.exportAria')"
            @click="openExportDialog"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 2.5v7.5" />
              <path d="M5 5.5 8 2.5l3 3" />
              <path d="M3 10.5v2A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5v-2" />
            </svg>
          </button>
          <button
            class="mode-btn"
            :class="{ active: wysiwyg }"
            :title="t('topbar.toggleModeTitle')"
            @click="toggleWysiwyg"
          >
            {{ wysiwyg ? t('topbar.modeLive') : t('topbar.modeSource') }}
          </button>
          <button class="icon-btn" :title="t('topbar.toggleThemeTitle')" @click="toggleTheme">
            {{ theme === 'dark' ? '☀' : '☾' }}
          </button>
          <button
            class="icon-btn"
            :title="t('topbar.settingsTitle')"
            :aria-label="t('topbar.settingsAria')"
            @click="settingsDialogOpen = true"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="2.25" />
              <path d="M13.2 9.8a1.1 1.1 0 0 0 .22 1.21l.04.04a1.33 1.33 0 1 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.21-.22 1.1 1.1 0 0 0-.67 1.01v.12a1.33 1.33 0 1 1-2.66 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.21.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.21 1.1 1.1 0 0 0-1.01-.67h-.12a1.33 1.33 0 1 1 0-2.66h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.21l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.21.22h.05a1.1 1.1 0 0 0 .67-1.01v-.12a1.33 1.33 0 1 1 2.66 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.21-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.21v.05a1.1 1.1 0 0 0 1.01.67h.12a1.33 1.33 0 1 1 0 2.66h-.06a1.1 1.1 0 0 0-1.01.67Z" />
            </svg>
          </button>
        </div>
      </header>

      <DocumentTabs
        :tabs="tabs"
        :active-tab-id="activeTabId"
        :language="settings.language"
        @activate="activateTab"
        @close="closeTab"
      />

      <div v-if="watcherError" class="conflict-banner" role="alert">
        <span>{{ t('banner.watcherError', { error: watcherError }) }}</span>
        <div class="conflict-actions">
          <button class="banner-btn primary" @click="refreshWorkspaceWatches">
            {{ t('sidebar.refreshWorkspace') }}
          </button>
          <button class="banner-btn" @click="watcherError = ''">{{ t('banner.dismiss') }}</button>
        </div>
      </div>

      <div v-if="statusError" class="error-banner">
        <span>{{ statusError }}</span>
        <button @click="statusError = ''">×</button>
      </div>

      <div v-if="externalConflict && activeNote" class="conflict-banner" role="alert">
        <span>
          {{
            externalDeleted
              ? t('banner.externalDeleted')
              : t('banner.externalChanged')
          }}
        </span>
        <div class="conflict-actions">
          <button
            v-if="externalDeleted"
            class="banner-btn primary"
            @click="acceptExternalNoteDeletion"
          >
            {{ t('banner.closeNote') }}
          </button>
          <button
            v-else
            class="banner-btn primary"
            @click="reloadActiveNoteFromDisk"
          >
            {{ t('banner.reloadFromDisk') }}
          </button>
          <button
            v-if="externalDeleted"
            class="banner-btn"
            @click="recreateDeletedNote"
          >
            {{ t('banner.recreateFile') }}
          </button>
          <button
            v-else
            class="banner-btn"
            @click="keepLocalNoteChanges"
          >
            {{ t('banner.keepMyChanges') }}
          </button>
        </div>
      </div>

      <MarkdownEditor
        v-if="retainedTabIds.length > 0"
        v-show="Boolean(activeNote && activeTabId)"
        :model-value="editorContent"
        :doc-key="activeTabId ?? ''"
        :open-doc-keys="retainedTabIds"
        :theme="theme"
        :wysiwyg="wysiwyg"
        :font-size="settings.fontSize"
        :line-wrapping="settings.lineWrapping"
        :show-line-numbers-in-source="settings.showLineNumbersInSource"
        :read-only="isShuttingDown"
        :language="settings.language"
        @update:model-value="onEditorChange"
        @save="flushSave"
        @copied="onEditorCopied"
      />

      <div v-if="!activeNote" class="welcome">
        <h1>{{ t('app.name') }}</h1>
        <p>{{ t('app.tagline') }}</p>
        <div class="welcome-actions">
          <button class="primary-btn" @click="pickWorkspace">
            {{ workspaces.length ? t('sidebar.addWorkspace') : t('sidebar.openWorkspaceFolder') }}
          </button>
          <button class="secondary-btn" @click="pickFiles">
            {{ t('sidebar.openFile') }}
          </button>
          <button v-if="workspaces.length" class="secondary-btn" @click="createNote('')">
            {{ t('sidebar.newNote') }}
          </button>
        </div>
      </div>

      <footer class="statusbar">
        <span v-if="statusNotice" class="status-notice">{{ statusNotice }}</span>
        <span v-else class="status-path" :title="statusBarLeft">{{ statusBarLeft }}</span>
        <span v-if="activeNote">{{ tp('statusbar.words', wordCount) }} · {{ tp('statusbar.chars', charCount) }}</span>
      </footer>
    </main>

    <dialog
      ref="modalRef"
      class="app-modal"
      @cancel.prevent="closeModal(modalState?.mode === 'confirm' ? false : null)"
      @click="onModalBackdropClick"
    >
      <form v-if="modalState" class="modal-card" @submit.prevent="onModalSubmit">
        <h2 class="modal-title">{{ modalState.title }}</h2>
        <p v-if="modalState.message" class="modal-message">{{ modalState.message }}</p>
        <input
          v-if="modalState.mode === 'prompt'"
          ref="modalInputRef"
          v-model="modalState.value"
          type="text"
          class="modal-input"
          :placeholder="modalState.placeholder"
        />
        <div class="modal-actions">
          <button
            type="button"
            class="secondary-btn"
            @click="closeModal(modalState.mode === 'confirm' ? false : null)"
          >
            {{ t('modal.cancel') }}
          </button>
          <button
            type="submit"
            :class="modalState.danger ? 'danger-btn' : 'primary-btn'"
          >
            {{ modalState.confirmLabel }}
          </button>
        </div>
      </form>
    </dialog>

    <ExportDialog
      :open="exportDialogOpen"
      :note-name="exportTarget?.name ?? activeNote?.name ?? ''"
      :exporting="isExporting"
      :language="settings.language"
      :error="exportError"
      @close="closeExportDialog"
      @clear-error="exportError = ''"
      @export="handleExport"
    />

    <SettingsDialog
      :open="settingsDialogOpen"
      :settings="settings"
      @close="settingsDialogOpen = false"
      @update="updateSettings"
      @reset="resetSettings"
    />

    <dialog
      ref="unsavedDialogRef"
      class="app-modal unsaved-modal"
      @cancel.prevent="closeUnsavedDialog('cancel')"
      @click="onUnsavedBackdropClick"
    >
      <div v-if="unsavedDialogState" class="modal-card">
        <h2 class="modal-title">{{ t('unsaved.title') }}</h2>
        <p v-if="unsavedDialogState.fileNames.length === 1" class="modal-message">
          {{ t('unsaved.singleMessage', { name: unsavedDialogState.fileNames[0] }) }}
        </p>
        <template v-else>
          <p class="modal-message">
            {{ tp('unsaved.multiMessage', unsavedDialogState.fileNames.length) }}
          </p>
          <ul class="unsaved-list">
            <li v-for="name in unsavedDialogState.fileNames.slice(0, 5)" :key="name">
              {{ name }}
            </li>
            <li v-if="unsavedDialogState.fileNames.length > 5" class="unsaved-more">
              {{ t('unsaved.more', { count: unsavedDialogState.fileNames.length - 5 }) }}
            </li>
          </ul>
        </template>
        <div class="modal-actions unsaved-actions">
          <button
            type="button"
            class="secondary-btn"
            @click="closeUnsavedDialog('discard')"
          >
            {{ t('unsaved.discard') }}
          </button>
          <div class="unsaved-actions-right">
            <button
              type="button"
              class="secondary-btn"
              @click="closeUnsavedDialog('cancel')"
            >
              {{ t('modal.cancel') }}
            </button>
            <button
              ref="unsavedSaveBtnRef"
              type="button"
              class="primary-btn"
              autofocus
              @click="closeUnsavedDialog('save')"
            >
              {{ t('unsaved.save') }}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.layout.resizing {
  user-select: none;
  cursor: col-resize;
}

.layout.resizing * {
  cursor: col-resize !important;
}

.sidebar {
  width: 270px;
  flex-shrink: 0;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 0 10px 10px;
  gap: 10px;
}

.sidebar-resizer {
  width: 7px;
  margin-left: -4px;
  margin-right: -3px;
  flex-shrink: 0;
  position: relative;
  z-index: 10;
  cursor: col-resize;
  touch-action: none;
}

.sidebar-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 2px;
  background: transparent;
  transition: background-color 0.14s ease;
}

.sidebar-resizer:hover::after,
.sidebar-resizer:focus-visible::after,
.sidebar-resizer.active::after {
  background: var(--accent);
}

.sidebar-resizer:focus-visible {
  outline: none;
}

.sidebar-header {
  height: 44px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.brand-title {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 2px;
  font-weight: 600;
  line-height: 1;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.brand-icon {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  object-fit: contain;
  display: block;
}

.workspace-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.2;
}

.icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 16px;
  line-height: 1;
}

.icon-btn svg {
  display: block;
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
  justify-content: space-between;
  gap: 6px;
}

.section-label-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.section-mini-btn {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--text-faint);
}

.section-mini-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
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
  gap: 10px;
}

.sidebar-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.workspace-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-bottom: 4px;
}

.workspace-row,
.standalone-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 6px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  color: var(--text-muted);
  transition: background-color 0.1s ease, color 0.1s ease;
}

.workspace-row {
  font-weight: 600;
  color: var(--text);
}

.workspace-row:hover,
.standalone-row:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.standalone-row.active {
  background: var(--bg-active);
  color: var(--text);
  font-weight: 500;
}

.ws-chevron,
.standalone-icon {
  width: 12px;
  text-align: center;
  font-size: 11px;
  color: var(--text-faint);
  flex-shrink: 0;
}

.ws-dot {
  font-size: 11px;
  color: var(--accent);
  flex-shrink: 0;
}

.ws-label,
.standalone-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.row-actions {
  display: none;
  align-items: center;
  gap: 2px;
}

.workspace-row:hover .row-actions,
.standalone-row:hover .row-actions {
  display: flex;
}

.mini-btn {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--text-muted);
}

.mini-btn:hover {
  background: var(--bg-elevated);
  color: var(--text);
}

.ws-empty {
  padding: 4px 6px 6px 24px;
  font-size: 12px;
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
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

.standalone-badge {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-faint);
  border: 1px solid var(--border);
  flex-shrink: 0;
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

.save-btn {
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  background: var(--accent);
  color: #09090b;
}

.save-btn:hover {
  filter: brightness(1.08);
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

.conflict-banner {
  background: var(--accent-soft);
  color: var(--text);
  border-bottom: 1px solid var(--border);
  padding: 7px 14px;
  font-size: 12px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}

.conflict-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.banner-btn {
  padding: 4px 10px;
  border-radius: 5px;
  font-size: 12px;
  font-weight: 500;
  background: var(--bg-elevated);
  color: var(--text);
  border: 1px solid var(--border);
}

.banner-btn:hover {
  background: var(--bg-hover);
}

.banner-btn.primary {
  background: var(--accent);
  color: #09090b;
  border-color: transparent;
  font-weight: 600;
}

.banner-btn.primary:hover {
  filter: brightness(1.08);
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
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 10px;
}

.empty-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  gap: 12px;
}

.status-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.status-notice {
  color: var(--accent);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.app-modal {
  margin: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-sidebar);
  color: var(--text);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  width: min(380px, calc(100vw - 32px));
}

.app-modal::backdrop {
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(2px);
}

.modal-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px;
}

.modal-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.modal-message {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.45;
}

.modal-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
}

.modal-input:focus {
  outline: none;
  border-color: var(--accent);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.danger-btn {
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--danger);
  color: #ffffff;
  font-weight: 600;
  font-size: 13px;
}

.danger-btn:hover {
  filter: brightness(1.08);
}

.unsaved-modal {
  width: min(420px, calc(100vw - 32px));
}

.unsaved-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.unsaved-more {
  list-style: none;
  margin-left: -18px;
  color: var(--text-faint);
}

.unsaved-actions {
  justify-content: space-between;
}

.unsaved-actions-right {
  display: flex;
  gap: 8px;
}
</style>
