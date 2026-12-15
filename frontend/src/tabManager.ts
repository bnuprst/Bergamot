import {
  MultiNoteLifecycleController,
  type DocumentSessionState,
  type ExternalReloadResult,
  type NoteDoc,
  type SaveFileOptions,
  type SaveFileOutcome,
  type SaveState,
} from './noteLifecycle.ts'
import { pathKey, samePath } from './pathUtils.ts'
import type { StorageLike } from './treeState.ts'

export const TAB_SESSION_STORAGE_KEY = 'bergamot-tab-session'

export interface TabItem {
  id: string
  note: NoteDoc
  editorContent: string
  saveState: SaveState
  externalConflict: boolean
  externalDeleted: boolean
  isDirty: boolean
}

export interface TabManagerState {
  tabs: TabItem[]
  activeTabId: string | null
  activeTab: TabItem | null
  retainedTabIds: string[]
}

interface PersistedTabSession {
  version: 1
  paths: string[]
  activePath: string | null
}

export interface TabManagerApi {
  readFile: (relPath: string) => Promise<NoteDoc>
  saveFile: (
    relPath: string,
    content: string,
    options?: SaveFileOptions
  ) => Promise<SaveFileOutcome | void>
  renameFile: (oldRelPath: string, newName: string) => Promise<string>
  deleteFile: (relPath: string) => Promise<void>
  onAfterSave?: () => Promise<void>
  onAfterMutate?: () => Promise<void>
  onExternalReload?: (tabId: string, note: NoteDoc, isActive: boolean) => void
  onTabClosed?: (tabId: string) => void
  onStateChange?: (state: TabManagerState) => void
  onError?: (message: string) => void
  onClearError?: () => void
  autosaveEnabled?: boolean
  autosaveDelayMs?: number
  storage?: StorageLike | null
}

interface DetachedSnapshot {
  prevOrder: string[]
  prevActiveId: string | null
  detachedIds: string[]
  activationSeqAtDetach: number
}

export class TabManager {
  private readonly lifecycle: MultiNoteLifecycleController
  private readonly storage: StorageLike | null
  private readonly api: TabManagerApi

  private tabOrder: string[] = []
  private activeTabId: string | null = null
  private activationSeq = 0
  private sessions = new Map<string, DocumentSessionState>()
  private readonly pendingDetachedSnapshots = new Map<number, DetachedSnapshot>()
  private suppressPersist = false

  constructor(api: TabManagerApi) {
    this.api = api
    this.storage = api.storage ?? null
    this.lifecycle = new MultiNoteLifecycleController({
      readFile: api.readFile,
      saveFile: api.saveFile,
      renameFile: api.renameFile,
      deleteFile: api.deleteFile,
      onAfterSave: api.onAfterSave,
      onAfterMutate: api.onAfterMutate,
      onExternalReload: (id, note) => {
        api.onExternalReload?.(id, note, this.activeTabId === id)
      },
      onSessionsChange: (nextSessions) => {
        this.sessions = new Map(nextSessions)
        this.emitState()
      },
      onSessionClosed: (id) => {
        this.removeTabFromOrder(id)
        this.api.onTabClosed?.(id)
        this.persistSession()
        this.emitState()
      },
      onSessionsDetached: (ids, opId) => {
        this.pendingDetachedSnapshots.set(opId, {
          prevOrder: [...this.tabOrder],
          prevActiveId: this.activeTabId,
          detachedIds: [...ids],
          activationSeqAtDetach: this.activationSeq,
        })
        this.removeTabsFromOrder(ids)
        this.emitState()
      },
      onSessionsCloseCommitted: (ids, opId) => {
        this.pendingDetachedSnapshots.delete(opId)
        for (const id of ids) {
          this.api.onTabClosed?.(id)
        }
        this.persistSession()
        this.emitState()
      },
      onSessionsRestored: (ids, opId) => {
        const snapshot = this.pendingDetachedSnapshots.get(opId)
        this.pendingDetachedSnapshots.delete(opId)
        if (snapshot) {
          const restoredSet = new Set(ids)
          const existingSet = new Set(this.tabOrder)
          this.tabOrder = snapshot.prevOrder.filter(
            (id) => existingSet.has(id) || restoredSet.has(id)
          )
          // Append any newly opened tabs that weren't in prevOrder
          for (const id of existingSet) {
            if (!this.tabOrder.includes(id)) {
              this.tabOrder.push(id)
            }
          }
          // Append any restored IDs that weren't in prevOrder
          for (const id of ids) {
            if (!this.tabOrder.includes(id)) {
              this.tabOrder.push(id)
            }
          }
          if (
            (this.activationSeq === snapshot.activationSeqAtDetach ||
              this.activeTabId === null) &&
            snapshot.prevActiveId &&
            this.tabOrder.includes(snapshot.prevActiveId)
          ) {
            this.activeTabId = snapshot.prevActiveId
          }
        } else {
          for (const id of ids) {
            if (!this.tabOrder.includes(id)) {
              this.tabOrder.push(id)
            }
          }
        }
        if (this.activeTabId === null && this.tabOrder.length > 0) {
          this.activeTabId = this.tabOrder[0]
        }
        this.persistSession()
        this.emitState()
      },
      onError: api.onError,
      onClearError: api.onClearError,
      autosaveEnabled: api.autosaveEnabled,
      autosaveDelayMs: api.autosaveDelayMs,
    })
  }

  getState(): TabManagerState {
    const tabs: TabItem[] = []
    for (const id of this.tabOrder) {
      const session = this.sessions.get(id)
      if (!session) continue
      tabs.push({
        id: session.id,
        note: session.note,
        editorContent: session.editorContent,
        saveState: session.saveState,
        externalConflict: session.externalConflict,
        externalDeleted: session.externalDeleted,
        isDirty: session.isDirty,
      })
    }
    const activeTab =
      this.activeTabId !== null
        ? tabs.find((t) => t.id === this.activeTabId) ?? null
        : null
    const retainedTabIds = tabs.map((t) => t.id)
    for (const snapshot of this.pendingDetachedSnapshots.values()) {
      for (const id of snapshot.detachedIds) {
        if (!retainedTabIds.includes(id)) {
          retainedTabIds.push(id)
        }
      }
    }
    return {
      tabs,
      activeTabId: activeTab ? activeTab.id : null,
      activeTab,
      retainedTabIds,
    }
  }

  private emitState() {
    this.api.onStateChange?.(this.getState())
  }

  private removeTabFromOrder(id: string) {
    const idx = this.tabOrder.indexOf(id)
    if (idx === -1) return
    this.tabOrder.splice(idx, 1)
    if (this.activeTabId === id) {
      if (this.tabOrder.length === 0) {
        this.activeTabId = null
      } else {
        const nextIdx = Math.min(idx, this.tabOrder.length - 1)
        this.activeTabId = this.tabOrder[nextIdx]
      }
    }
  }

  private removeTabsFromOrder(ids: string[]) {
    const removeSet = new Set(ids)
    const prevActiveIdx =
      this.activeTabId !== null ? this.tabOrder.indexOf(this.activeTabId) : -1
    const activeWasRemoved =
      this.activeTabId !== null && removeSet.has(this.activeTabId)

    this.tabOrder = this.tabOrder.filter((id) => !removeSet.has(id))
    if (activeWasRemoved) {
      if (this.tabOrder.length === 0) {
        this.activeTabId = null
      } else {
        const nextIdx = Math.min(Math.max(prevActiveIdx, 0), this.tabOrder.length - 1)
        this.activeTabId = this.tabOrder[nextIdx]
      }
    }
  }

  private persistSession() {
    if (!this.storage || this.suppressPersist) return
    const paths: string[] = []
    let activePath: string | null = null
    for (const id of this.tabOrder) {
      const session = this.sessions.get(id)
      if (!session) continue
      paths.push(session.note.path)
      if (id === this.activeTabId) {
        activePath = session.note.path
      }
    }
    const payload: PersistedTabSession = {
      version: 1,
      paths,
      activePath,
    }
    try {
      this.storage.setItem(TAB_SESSION_STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore storage write errors
    }
  }

  private loadPersistedSession(): PersistedTabSession | null {
    if (!this.storage) return null
    let raw: string | null = null
    try {
      raw = this.storage.getItem(TAB_SESSION_STORAGE_KEY)
    } catch {
      return null
    }
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedTabSession>
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.paths)) {
        return null
      }
      const seen = new Set<string>()
      const paths: string[] = []
      for (const p of parsed.paths) {
        if (typeof p !== 'string' || !p.trim()) continue
        const key = pathKey(p)
        if (seen.has(key)) continue
        seen.add(key)
        paths.push(p)
      }
      const activePath =
        typeof parsed.activePath === 'string' && parsed.activePath.trim()
          ? parsed.activePath
          : null
      return { version: 1, paths, activePath }
    } catch {
      return null
    }
  }

  findTabByPath(relPath: string): TabItem | null {
    const state = this.getState()
    return state.tabs.find((t) => samePath(t.note.path, relPath)) ?? null
  }

  async openTab(
    relPath: string,
    options?: { activate?: boolean; silent?: boolean }
  ): Promise<string | null> {
    const shouldActivate = options?.activate !== false
    const targetActivationSeq = shouldActivate ? ++this.activationSeq : 0

    const existing = this.findTabByPath(relPath)
    if (existing) {
      if (shouldActivate && this.activeTabId !== existing.id) {
        this.activeTabId = existing.id
        this.persistSession()
        this.emitState()
      }
      return existing.id
    }

    const id = await this.lifecycle.openDocument(relPath, {
      silent: options?.silent,
    })
    if (!id) return null

    if (!this.tabOrder.includes(id)) {
      this.tabOrder.push(id)
    }
    if (
      (shouldActivate && targetActivationSeq === this.activationSeq) ||
      this.activeTabId === null
    ) {
      this.activeTabId = id
    }
    this.persistSession()
    this.emitState()
    return id
  }

  private async openTabsWithActivationSeq(
    paths: readonly string[],
    targetActivationSeq: number
  ): Promise<string[]> {
    const openedIds: string[] = []
    let firstId: string | null = null
    for (const p of paths) {
      const id = await this.openTab(p, { activate: false })
      if (id) {
        openedIds.push(id)
        if (firstId === null) firstId = id
      }
    }
    if (
      firstId !== null &&
      (targetActivationSeq === this.activationSeq || this.activeTabId === null)
    ) {
      if (this.tabOrder.includes(firstId) && this.sessions.has(firstId)) {
        this.activeTabId = firstId
        this.persistSession()
        this.emitState()
      }
    }
    return openedIds
  }

  async openTabs(paths: string[]): Promise<string[]> {
    const targetActivationSeq = ++this.activationSeq
    return this.openTabsWithActivationSeq(paths, targetActivationSeq)
  }

  activateTab(tabId: string): boolean {
    if (!this.tabOrder.includes(tabId) || !this.sessions.has(tabId)) {
      return false
    }
    this.activationSeq++
    if (this.activeTabId === tabId) return true
    this.activeTabId = tabId
    this.persistSession()
    this.emitState()
    return true
  }

  activateNextTab(): boolean {
    if (this.tabOrder.length <= 1) return false
    const idx = this.activeTabId ? this.tabOrder.indexOf(this.activeTabId) : -1
    const nextIdx = idx === -1 ? 0 : (idx + 1) % this.tabOrder.length
    return this.activateTab(this.tabOrder[nextIdx])
  }

  activatePrevTab(): boolean {
    if (this.tabOrder.length <= 1) return false
    const idx = this.activeTabId ? this.tabOrder.indexOf(this.activeTabId) : 0
    const prevIdx =
      idx <= 0 ? this.tabOrder.length - 1 : (idx - 1) % this.tabOrder.length
    return this.activateTab(this.tabOrder[prevIdx])
  }

  activateTabByIndex(oneBasedIndex: number): boolean {
    const idx = oneBasedIndex - 1
    if (idx < 0 || idx >= this.tabOrder.length) return false
    return this.activateTab(this.tabOrder[idx])
  }

  getAutosaveConfig(): { enabled: boolean; delayMs: number } {
    return this.lifecycle.getAutosaveConfig()
  }

  setAutosaveConfig(config: { enabled?: boolean; delayMs?: number }) {
    this.lifecycle.setAutosaveConfig(config)
  }

  getDirtyTabs(matches?: (path: string) => boolean): TabItem[] {
    return this.getState().tabs.filter((tab) => {
      if (matches && !matches(tab.note.path)) return false
      return tab.isDirty || tab.externalConflict || this.lifecycle.hasPendingSave(tab.id)
    })
  }

  async closeTab(tabId: string, options?: { discard?: boolean }): Promise<boolean> {
    if (!this.sessions.has(tabId)) return true
    const closed = await this.lifecycle.closeDocument(tabId, options)
    if (!closed) {
      // Bring the tab to front so the user can see the save error or conflict banner
      this.activateTab(tabId)
      return false
    }
    return true
  }

  async closeActiveTab(options?: { discard?: boolean }): Promise<boolean> {
    if (!this.activeTabId) return true
    return this.closeTab(this.activeTabId, options)
  }

  onEditorChange(next: string, tabId?: string) {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return
    this.activationSeq++
    this.lifecycle.onEditorChange(targetId, next)
  }

  async flushSave(
    tabId?: string,
    options?: { forceOverwrite?: boolean; createOnly?: boolean }
  ): Promise<boolean> {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return true
    return this.lifecycle.flushSave(targetId, options)
  }

  async flushAllSaves(): Promise<boolean> {
    const ok = await this.lifecycle.flushAllSaves()
    if (!ok) {
      // Activate the first tab that still has a pending save or conflict
      for (const id of this.tabOrder) {
        const session = this.sessions.get(id)
        if (session && (session.externalConflict || this.lifecycle.hasPendingSave(id))) {
          this.activateTab(id)
          break
        }
      }
    }
    return ok
  }

  hasPendingSave(tabId?: string): boolean {
    return this.lifecycle.hasPendingSave(tabId)
  }

  async reloadFromDisk(
    tabId?: string,
    options?: { force?: boolean }
  ): Promise<ExternalReloadResult> {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return 'skipped'
    return this.lifecycle.reloadFromDisk(targetId, options)
  }

  async reloadAllFromDisk(): Promise<void> {
    await this.lifecycle.reloadAllFromDisk()
  }

  async keepLocalChanges(tabId?: string): Promise<boolean> {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return false
    return this.lifecycle.keepLocalChanges(targetId)
  }

  async recreateDeletedFile(tabId?: string): Promise<boolean> {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return false
    return this.lifecycle.recreateDeletedFile(targetId)
  }

  async acceptExternalDeletion(tabId?: string): Promise<void> {
    const targetId = tabId ?? this.activeTabId
    if (!targetId) return
    await this.lifecycle.acceptExternalDeletion(targetId)
  }

  async renameNote(relPath: string, nextName: string): Promise<boolean> {
    const ok = await this.lifecycle.renameNote(relPath, nextName)
    if (ok) {
      this.persistSession()
    }
    return ok
  }

  async deleteNote(relPath: string): Promise<boolean> {
    return this.lifecycle.deleteNote(relPath)
  }

  async closeScope(
    matches: (path: string) => boolean,
    performClose: () => Promise<void>,
    options?: { discard?: boolean }
  ): Promise<boolean> {
    const ok = await this.lifecycle.closeScope(matches, performClose, options)
    if (ok) {
      this.persistSession()
    } else {
      // Activate first matching tab that blocked closing (e.g. save failure or conflict)
      for (const id of this.tabOrder) {
        const s = this.sessions.get(id)
        if (s && matches(s.note.path) && (s.externalConflict || this.lifecycle.hasPendingSave(id))) {
          this.activateTab(id)
          break
        }
      }
    }
    return ok
  }

  syncNotesMetadata(updater: (note: NoteDoc) => Partial<NoteDoc> | null) {
    this.lifecycle.syncNotesMetadata(updater)
  }

  async restoreSession(
    initialNotePaths?: string | readonly string[] | null
  ): Promise<void> {
    const targetActivationSeq = ++this.activationSeq
    const saved = this.loadPersistedSession()
    this.suppressPersist = true
    try {
      if (saved && saved.paths.length > 0) {
        for (const p of saved.paths) {
          await this.openTab(p, { activate: false, silent: true })
        }
        if (targetActivationSeq === this.activationSeq || this.activeTabId === null) {
          if (saved.activePath) {
            const active = this.findTabByPath(saved.activePath)
            if (active) {
              this.activeTabId = active.id
            }
          }
          if (this.activeTabId === null && this.tabOrder.length > 0) {
            this.activeTabId = this.tabOrder[0]
          }
        }
      }
    } finally {
      this.suppressPersist = false
    }

    if (saved && saved.paths.length > 0) {
      this.emitState()
    }

    const startupPaths =
      typeof initialNotePaths === 'string'
        ? initialNotePaths
          ? [initialNotePaths]
          : []
        : Array.isArray(initialNotePaths)
          ? initialNotePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
          : []

    if (startupPaths.length > 0) {
      await this.openTabsWithActivationSeq(startupPaths, targetActivationSeq)
    }
    this.persistSession()
    this.emitState()
  }

  setDiscardOnClose(discard: boolean) {
    this.lifecycle.setDiscardOnClose(discard)
  }

  dispose() {
    this.lifecycle.dispose()
  }
}
