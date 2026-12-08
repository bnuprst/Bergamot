export interface NoteDoc {
  path: string
  name: string
  title: string
  content: string
  tags: string[]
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

  private readonly deletingPaths = new Set<string>()
  private readonly renamingPaths = new Set<string>()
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
    return this.pathVersions.get(relPath) ?? 0
  }

  private bumpPathVersion(relPath: string) {
    this.pathVersions.set(relPath, this.getPathVersion(relPath) + 1)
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
    if (this.activeNote && this.deletingPaths.has(this.activeNote.path)) return false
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

  async openNote(relPath: string): Promise<void> {
    if (this.deletingPaths.has(relPath) || this.renamingPaths.has(relPath)) return
    const reqId = ++this.openRequestSeq
    const pathVer = this.getPathVersion(relPath)

    const isStale = () =>
      reqId !== this.openRequestSeq ||
      this.deletingPaths.has(relPath) ||
      this.renamingPaths.has(relPath) ||
      this.getPathVersion(relPath) !== pathVer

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
        (this.activeNote !== null && this.renamingPaths.has(this.activeNote.path))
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
  }

  private async runSerializedSave(): Promise<boolean> {
    while (this.activeNote && this.docRevision !== this.savedRevision) {
      if (this.discardOnClose) return true
      if (this.deletingPaths.has(this.activeNote.path)) return true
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
        if (this.activeNote?.path === targetPath && !this.deletingPaths.has(targetPath)) {
          this.saveState = 'dirty'
          this.emitState()
          this.api.onError?.(`Save failed: ${err}`)
        }
        return false
      }

      if (this.activeNote?.path === targetPath && !this.deletingPaths.has(targetPath)) {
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
    if (!this.activeNote || this.deletingPaths.has(this.activeNote.path)) return true
    if (this.inFlightSave) {
      const prevOk = await this.inFlightSave
      if (!prevOk) return false
      if (
        !this.activeNote ||
        this.deletingPaths.has(this.activeNote.path) ||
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
        (this.deletingPaths.has(this.activeNote.path) ||
          this.renamingPaths.has(this.activeNote.path)))
    ) {
      return
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flushSave()
    }, this.autosaveDelayMs)
  }

  async renameNote(relPath: string, nextName: string): Promise<boolean> {
    if (this.deletingPaths.has(relPath) || this.renamingPaths.has(relPath)) return false
    const trimmed = nextName.trim()
    if (!trimmed) return false

    const isRenamingActive = this.activeNote?.path === relPath
    if (isRenamingActive && this.hasPendingSave()) {
      const saved = await this.flushSave()
      if (!saved) return false
    }

    if (this.deletingPaths.has(relPath) || this.renamingPaths.has(relPath)) return false
    if (this.activeNote?.path === relPath) {
      this.clearSaveTimer()
    }

    this.renamingPaths.add(relPath)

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
        if (this.activeNote?.path === relPath) {
          this.clearSaveTimer()
        }
        const newPath = await this.api.renameFile(relPath, trimmed)
        this.bumpPathVersion(relPath)
        if (this.activeNote?.path === relPath) {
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
        this.renamingPaths.delete(relPath)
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
    if (this.deletingPaths.has(relPath) || this.renamingPaths.has(relPath)) return false

    if (this.activeNote?.path === relPath) {
      this.clearSaveTimer()
    }

    this.deletingPaths.add(relPath)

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
        if (this.activeNote?.path === relPath) {
          this.clearSaveTimer()
        }
        await this.api.deleteFile(relPath)
        // Invalidate any outstanding reads targeting this path, even when another note is active.
        this.bumpPathVersion(relPath)
        if (this.activeNote?.path === relPath) {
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
        this.deletingPaths.delete(relPath)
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
      if (this.activeNote?.path === relPath && this.docRevision !== this.savedRevision) {
        void this.flushSave()
      }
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
