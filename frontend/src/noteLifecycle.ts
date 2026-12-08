import { pathKey, samePath } from './pathUtils.ts'

export interface NoteDoc {
  path: string
  relPath?: string
  workspacePath?: string
  workspaceName?: string
  isStandalone?: boolean
  name: string
  title: string
  content: string
  tags: string[] | null
  wordCount: number
  modTime: number
}

export type SaveState = 'saved' | 'dirty' | 'saving'

export interface NoteLifecycleState {
  activeNote: NoteDoc | null
  editorContent: string
  saveState: SaveState
}

export interface NoteLifecycleApi {
  readFile: (relPath: string) => Promise<NoteDoc>
  saveFile: (relPath: string, content: string) => Promise<void>
  renameFile: (oldRelPath: string, newName: string) => Promise<string>
  deleteFile: (relPath: string) => Promise<void>
  onAfterSave?: () => Promise<void>
  onAfterMutate?: () => Promise<void>
  onStateChange?: (state: NoteLifecycleState) => void
  onError?: (message: string) => void
  onClearError?: () => void
  autosaveDelayMs?: number
}

export class NoteLifecycleController {
  private readonly api: NoteLifecycleApi
  private readonly autosaveDelayMs: number

  private activeNote: NoteDoc | null = null
  private editorContent = ''
  private saveState: SaveState = 'saved'

  private docRevision = 0
  private savedRevision = 0
  private activeDocSession = 0
  private openRequestSeq = 0
  private discardOnClose = false

  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightSave: Promise<boolean> | null = null
  private inFlightRename: Promise<void> | null = null
  private inFlightDelete: Promise<void> | null = null
  private inFlightClose: Promise<void> | null = null

  private readonly deletingPaths = new Set<string>()
  private readonly renamingPaths = new Set<string>()
  private readonly closingMatchers = new Set<(path: string) => boolean>()
  private readonly openRequests = new Map<number, string>()
  private readonly pathVersions = new Map<string, number>()

  constructor(api: NoteLifecycleApi) {
    this.api = api
    this.autosaveDelayMs = api.autosaveDelayMs ?? 500
  }

  getState(): NoteLifecycleState {
    return {
      activeNote: this.activeNote,
      editorContent: this.editorContent,
      saveState: this.saveState,
    }
  }

  private emitState() {
    this.api.onStateChange?.(this.getState())
  }

  private getPathVersion(relPath: string): number {
    return this.pathVersions.get(pathKey(relPath)) ?? 0
  }

  private bumpPathVersion(relPath: string) {
    const key = pathKey(relPath)
    this.pathVersions.set(key, (this.pathVersions.get(key) ?? 0) + 1)
  }

  private isDeleting(relPath: string): boolean {
    return this.deletingPaths.has(pathKey(relPath))
  }

  private isRenaming(relPath: string): boolean {
    return this.renamingPaths.has(pathKey(relPath))
  }

  private isPathClosing(relPath: string): boolean {
    for (const matcher of this.closingMatchers) {
      if (matcher(relPath)) return true
    }
    return false
  }

  private clearSaveTimer() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
  }

  setDiscardOnClose(discard: boolean) {
    this.discardOnClose = discard
    if (discard) {
      this.clearSaveTimer()
    }
  }

  hasPendingSave(): boolean {
    if (this.inFlightDelete !== null) return true
    if (this.activeNote && this.isDeleting(this.activeNote.path)) return false
    return (
      Boolean(this.activeNote) &&
      (this.docRevision !== this.savedRevision ||
        this.inFlightSave !== null ||
        this.inFlightRename !== null)
    )
  }

  clearActiveNote() {
    this.clearSaveTimer()
    this.openRequestSeq++
    this.activeDocSession++
    this.activeNote = null
    this.editorContent = ''
    this.docRevision = 0
    this.savedRevision = 0
    this.saveState = 'saved'
    this.emitState()
  }

  syncActiveNoteMetadata(updater: (note: NoteDoc) => Partial<NoteDoc> | null) {
    if (!this.activeNote) return
    const patch = updater(this.activeNote)
    if (!patch) return
    this.activeNote = {
      ...this.activeNote,
      ...patch,
    }
    this.emitState()
  }

  async openNote(relPath: string): Promise<void> {
    if (
      this.isDeleting(relPath) ||
      this.isRenaming(relPath) ||
      this.isPathClosing(relPath)
    ) {
      return
    }
    const reqId = ++this.openRequestSeq
    const pathVer = this.getPathVersion(relPath)
    this.openRequests.set(reqId, relPath)

    const isStale = () =>
      reqId !== this.openRequestSeq ||
      this.isDeleting(relPath) ||
      this.isRenaming(relPath) ||
      this.isPathClosing(relPath) ||
      this.getPathVersion(relPath) !== pathVer

    try {
      if (this.hasPendingSave()) {
        const saved = await this.flushSave()
        if (!saved || isStale()) return
      }

      const prevSession = this.activeDocSession
      const prevRev = this.docRevision
      this.api.onClearError?.()

      try {
        const doc = await this.api.readFile(relPath)
        if (
          isStale() ||
          (this.activeNote !== null && this.isRenaming(this.activeNote.path))
        ) {
          return
        }
        if (
          (this.activeDocSession === prevSession && this.docRevision !== prevRev) ||
          (this.activeNote !== null && this.docRevision !== this.savedRevision)
        ) {
          // User edited the current note (including after renaming it) while readFile was in flight;
          // preserve active edits rather than overwriting them.
          return
        }
        this.activeDocSession++
        this.activeNote = doc
        this.editorContent = doc.content
        this.docRevision = 0
        this.savedRevision = 0
        this.saveState = 'saved'
        this.emitState()
      } catch (err) {
        if (isStale()) return
        this.api.onError?.(`Failed to open ${relPath}: ${err}`)
      }
    } finally {
      this.openRequests.delete(reqId)
    }
  }

  private async runSerializedSave(): Promise<boolean> {
    while (this.activeNote && this.docRevision !== this.savedRevision) {
      if (this.discardOnClose) return true
      if (this.isDeleting(this.activeNote.path)) return true
      if (this.inFlightRename) {
        await this.inFlightRename
        continue
      }
      const targetPath = this.activeNote.path
      const targetRev = this.docRevision
      const content = this.editorContent
      this.saveState = 'saving'
      this.emitState()
      try {
        await this.api.saveFile(targetPath, content)
      } catch (err) {
        if (
          this.activeNote &&
          samePath(this.activeNote.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          this.saveState = 'dirty'
          this.emitState()
          this.api.onError?.(`Save failed: ${err}`)
        }
        return false
      }

      if (
        this.activeNote &&
        samePath(this.activeNote.path, targetPath) &&
        !this.isDeleting(targetPath)
      ) {
        if (targetRev > this.savedRevision) {
          this.savedRevision = targetRev
        }
        this.saveState = this.docRevision === this.savedRevision ? 'saved' : 'dirty'
        this.emitState()
      }

      if (this.api.onAfterSave) {
        try {
          await this.api.onAfterSave()
        } catch (err) {
          this.api.onError?.(`Failed to refresh tags: ${err}`)
        }
      }
    }
    return true
  }

  async flushSave(): Promise<boolean> {
    this.clearSaveTimer()
    if (this.discardOnClose) return true
    if (this.inFlightDelete) {
      await this.inFlightDelete
    }
    if (this.inFlightRename) {
      await this.inFlightRename
    }
    if (!this.activeNote || this.isDeleting(this.activeNote.path)) return true
    if (this.inFlightSave) {
      const prevOk = await this.inFlightSave
      if (!prevOk) return false
      if (
        !this.activeNote ||
        this.isDeleting(this.activeNote.path) ||
        this.docRevision === this.savedRevision
      ) {
        return true
      }
    }
    const run = this.runSerializedSave()
    this.inFlightSave = run
    try {
      return await run
    } finally {
      if (this.inFlightSave === run) {
        this.inFlightSave = null
      }
    }
  }

  onEditorChange(next: string) {
    this.editorContent = next
    this.docRevision++
    this.saveState = 'dirty'
    this.emitState()
    this.clearSaveTimer()
    // Continue tracking edits while deletion/rename is pending, but suppress disk writes until it settles.
    if (
      this.discardOnClose ||
      (this.activeNote &&
        (this.isDeleting(this.activeNote.path) ||
          this.isRenaming(this.activeNote.path)))
    ) {
      return
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flushSave()
    }, this.autosaveDelayMs)
  }

  async renameNote(relPath: string, nextName: string): Promise<boolean> {
    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false
    const trimmed = nextName.trim()
    if (!trimmed) return false

    const isRenamingActive = Boolean(this.activeNote && samePath(this.activeNote.path, relPath))
    if (isRenamingActive && this.hasPendingSave()) {
      const saved = await this.flushSave()
      if (!saved) return false
    }

    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false
    if (this.activeNote && samePath(this.activeNote.path, relPath)) {
      this.clearSaveTimer()
    }

    const key = pathKey(relPath)
    this.renamingPaths.add(key)

    const prevRename = this.inFlightRename
    let renameFailed = false
    let renameError: unknown = null

    const performRename = async () => {
      try {
        if (prevRename) {
          await prevRename
        }
        if (this.inFlightDelete) {
          await this.inFlightDelete
        }
        if (this.activeNote && samePath(this.activeNote.path, relPath)) {
          this.clearSaveTimer()
        }
        const newPath = await this.api.renameFile(relPath, trimmed)
        this.bumpPathVersion(relPath)
        if (this.activeNote && samePath(this.activeNote.path, relPath)) {
          this.openRequestSeq++
          this.activeNote = {
            ...this.activeNote,
            path: newPath,
            name: newPath.split('/').pop() ?? trimmed,
          }
          this.emitState()
        }
      } catch (err) {
        renameFailed = true
        renameError = err
      } finally {
        this.renamingPaths.delete(key)
      }
    }

    const op = performRename()
    this.inFlightRename = op
    await op
    if (this.inFlightRename === op) {
      this.inFlightRename = null
    }

    if (renameFailed) {
      if (this.activeNote && this.docRevision !== this.savedRevision) {
        void this.flushSave()
      }
      this.api.onError?.(String(renameError))
      return false
    }

    if (this.activeNote && this.docRevision !== this.savedRevision) {
      void this.flushSave()
    }
    await this.api.onAfterMutate?.()
    return true
  }

  async deleteNote(relPath: string): Promise<boolean> {
    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false

    if (this.activeNote && samePath(this.activeNote.path, relPath)) {
      this.clearSaveTimer()
    }

    const key = pathKey(relPath)
    this.deletingPaths.add(key)

    const prevDelete = this.inFlightDelete
    let deleteFailed = false
    let deleteError: unknown = null

    const performDelete = async () => {
      try {
        if (prevDelete) {
          await prevDelete
        }
        if (this.inFlightRename) {
          await this.inFlightRename
        }
        if (this.inFlightSave) {
          await this.inFlightSave.catch(() => false)
        }
        if (this.activeNote && samePath(this.activeNote.path, relPath)) {
          this.clearSaveTimer()
        }
        await this.api.deleteFile(relPath)
        // Invalidate any outstanding reads targeting this path, even when another note is active.
        this.bumpPathVersion(relPath)
        if (this.activeNote && samePath(this.activeNote.path, relPath)) {
          this.activeDocSession++
          this.activeNote = null
          this.editorContent = ''
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.emitState()
        }
      } catch (err) {
        deleteFailed = true
        deleteError = err
      } finally {
        this.deletingPaths.delete(key)
      }
    }

    const op = performDelete()
    this.inFlightDelete = op
    await op
    if (this.inFlightDelete === op) {
      this.inFlightDelete = null
    }

    if (deleteFailed) {
      this.api.onError?.(String(deleteError))
      if (
        this.activeNote &&
        samePath(this.activeNote.path, relPath) &&
        this.docRevision !== this.savedRevision
      ) {
        void this.flushSave()
      }
      return false
    }

    await this.api.onAfterMutate?.()
    return true
  }

  async closeScope(
    matches: (path: string) => boolean,
    performClose: () => Promise<void>
  ): Promise<boolean> {
    this.closingMatchers.add(matches)
    for (const p of this.openRequests.values()) {
      if (matches(p)) {
        this.bumpPathVersion(p)
      }
    }

    const prevClose = this.inFlightClose
    let closed = false
    let closeError: unknown = null
    let detachedNote: NoteDoc | null = null
    let detachedContent = ''

    const run = async () => {
      try {
        if (prevClose) {
          await prevClose
        }
        if (this.inFlightDelete) {
          await this.inFlightDelete
        }
        if (this.inFlightRename) {
          await this.inFlightRename
        }

        while (this.activeNote && matches(this.activeNote.path)) {
          if (this.hasPendingSave()) {
            const saved = await this.flushSave()
            if (!saved) {
              return
            }
          } else {
            break
          }
        }

        if (this.activeNote && matches(this.activeNote.path)) {
          this.clearSaveTimer()
          detachedNote = this.activeNote
          detachedContent = this.editorContent
          this.bumpPathVersion(this.activeNote.path)
          this.openRequestSeq++
          this.activeDocSession++
          this.activeNote = null
          this.editorContent = ''
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.emitState()
        }

        await performClose()
        closed = true
      } catch (err) {
        closeError = err
        if (detachedNote && this.activeNote === null) {
          this.activeDocSession++
          this.activeNote = detachedNote
          this.editorContent = detachedContent
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.emitState()
        }
      } finally {
        this.closingMatchers.delete(matches)
      }
    }

    const op = run()
    this.inFlightClose = op
    await op
    if (this.inFlightClose === op) {
      this.inFlightClose = null
    }

    if (closeError !== null) {
      this.api.onError?.(String(closeError))
      return false
    }
    if (!closed) {
      return false
    }

    await this.api.onAfterMutate?.()
    return true
  }

  dispose() {
    if (!this.discardOnClose && this.hasPendingSave()) {
      void this.flushSave()
    } else {
      this.clearSaveTimer()
    }
  }
}
