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
  contentHash?: string
}

export type SaveState = 'saved' | 'dirty' | 'saving'

export interface SaveFileOptions {
  expectedHash?: string
  force?: boolean
  createOnly?: boolean
}

export interface SaveFileOutcome {
  saved: boolean
  conflict?: boolean
  missing?: boolean
  contentHash?: string
  modTime?: number
}

export interface NoteLifecycleState {
  activeNote: NoteDoc | null
  editorContent: string
  saveState: SaveState
  externalConflict: boolean
  externalDeleted: boolean
}

export interface NoteLifecycleApi {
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
  onExternalReload?: (note: NoteDoc) => void
  onStateChange?: (state: NoteLifecycleState) => void
  onError?: (message: string) => void
  onClearError?: () => void
  autosaveEnabled?: boolean
  autosaveDelayMs?: number
}

export type ExternalReloadResult = 'reloaded' | 'conflict' | 'unchanged' | 'skipped'

function isMissingFileError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes('no such file') ||
    msg.includes('cannot find the file') ||
    msg.includes('cannot find the path') ||
    msg.includes('does not exist') ||
    msg.includes('enoent')
  )
}

export class NoteLifecycleController {
  private readonly api: NoteLifecycleApi
  private readonly autosaveDelayMs: number

  private activeNote: NoteDoc | null = null
  private editorContent = ''
  private lastDiskContent = ''
  private lastDiskHash = ''
  private saveState: SaveState = 'saved'
  private externalConflict = false
  private externalDeleted = false

  private docRevision = 0
  private savedRevision = 0
  private activeDocSession = 0
  private openRequestSeq = 0
  private reloadRequestSeq = 0
  private saveSeq = 0
  private inFlightForcedReloadCount = 0
  private discardOnClose = false
  private pendingExternalCheckAfterSave = false
  private pendingExternalCheckAfterForcedReload = false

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
      externalConflict: this.externalConflict,
      externalDeleted: this.externalDeleted,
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
        this.externalConflict ||
        this.inFlightSave !== null ||
        this.inFlightRename !== null)
    )
  }

  clearActiveNote() {
    this.clearSaveTimer()
    this.openRequestSeq++
    this.reloadRequestSeq++
    this.activeDocSession++
    this.activeNote = null
    this.editorContent = ''
    this.lastDiskContent = ''
    this.lastDiskHash = ''
    this.docRevision = 0
    this.savedRevision = 0
    this.saveState = 'saved'
    this.externalConflict = false
    this.externalDeleted = false
    this.pendingExternalCheckAfterSave = false
    this.pendingExternalCheckAfterForcedReload = false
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
        this.reloadRequestSeq++
        this.activeNote = doc
        this.editorContent = doc.content
        this.lastDiskContent = doc.content
        this.lastDiskHash = doc.contentHash ?? ''
        this.docRevision = 0
        this.savedRevision = 0
        this.saveState = 'saved'
        this.externalConflict = false
        this.pendingExternalCheckAfterSave = false
        this.emitState()
      } catch (err) {
        if (isStale()) return
        this.api.onError?.(`Failed to open ${relPath}: ${err}`)
      }
    } finally {
      this.openRequests.delete(reqId)
    }
  }

  private async runSerializedSave(
    forceOverwrite: boolean,
    createOnly: boolean
  ): Promise<boolean> {
    let allowForceOverwrite = forceOverwrite
    let useCreateOnly = createOnly
    while (
      this.activeNote &&
      (this.docRevision !== this.savedRevision ||
        ((allowForceOverwrite || useCreateOnly) && this.externalConflict))
    ) {
      if (this.discardOnClose) return true
      if (this.isDeleting(this.activeNote.path)) return true
      if (this.externalConflict && !allowForceOverwrite && !useCreateOnly) return false
      if (this.inFlightRename) {
        await this.inFlightRename
        continue
      }
      const targetPath = this.activeNote.path
      const targetRev = this.docRevision
      const content = this.editorContent
      const useForce = allowForceOverwrite
      const createExclusive = useCreateOnly
      const expectedHash =
        useForce || createExclusive ? undefined : this.lastDiskHash || undefined
      // Invalidate any in-flight reloadFromDisk read that started before this save.
      this.saveSeq++
      this.reloadRequestSeq++
      this.saveState = 'saving'
      this.emitState()
      let outcome: SaveFileOutcome | void
      try {
        outcome = await this.api.saveFile(targetPath, content, {
          expectedHash,
          force: useForce,
          createOnly: createExclusive,
        })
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

      if (outcome && outcome.conflict) {
        if (
          this.activeNote &&
          samePath(this.activeNote.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          this.clearSaveTimer()
          this.externalConflict = true
          this.externalDeleted = outcome.missing === true
          this.saveState = 'dirty'
          this.emitState()
        }
        return false
      }

      if (outcome && outcome.saved === false) {
        if (
          this.activeNote &&
          samePath(this.activeNote.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          this.saveState = this.docRevision === this.savedRevision ? 'saved' : 'dirty'
          this.emitState()
        }
        return false
      }

      // Consume any explicit conflict override after the first successful write so
      // edits typed while this write was in flight are validated against its returned hash.
      allowForceOverwrite = false
      useCreateOnly = false

      if (
        this.activeNote &&
        samePath(this.activeNote.path, targetPath) &&
        !this.isDeleting(targetPath)
      ) {
        this.saveSeq++
        this.reloadRequestSeq++
        this.lastDiskContent = content
        this.lastDiskHash = outcome?.contentHash ?? ''
        this.externalConflict = false
        this.externalDeleted = false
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

  async flushSave(options?: {
    forceOverwrite?: boolean
    createOnly?: boolean
  }): Promise<boolean> {
    const forceOverwrite = options?.forceOverwrite === true
    const createOnly = options?.createOnly === true
    const allowConflictResolution = forceOverwrite || createOnly
    this.clearSaveTimer()
    if (this.discardOnClose) return true
    if (this.externalConflict && !allowConflictResolution) return false
    if (this.inFlightDelete) {
      await this.inFlightDelete
    }
    if (this.inFlightRename) {
      await this.inFlightRename
    }
    if (!this.activeNote || this.isDeleting(this.activeNote.path)) return true
    if (this.externalConflict && !allowConflictResolution) return false
    if (this.inFlightSave) {
      const prevOk = await this.inFlightSave
      if (!prevOk && !allowConflictResolution) return false
      if (this.externalConflict && !allowConflictResolution) return false
      if (
        !this.activeNote ||
        this.isDeleting(this.activeNote.path) ||
        (this.docRevision === this.savedRevision && !this.externalConflict)
      ) {
        return true
      }
    }
    const run = this.runSerializedSave(forceOverwrite, createOnly)
    this.inFlightSave = run
    try {
      return await run
    } finally {
      if (this.inFlightSave === run) {
        this.inFlightSave = null
        if (this.pendingExternalCheckAfterSave) {
          this.pendingExternalCheckAfterSave = false
          void this.reloadFromDisk()
        }
      }
    }
  }

  private noteMetadataChanged(prev: NoteDoc, next: NoteDoc): boolean {
    if (
      prev.title !== next.title ||
      prev.modTime !== next.modTime ||
      prev.wordCount !== next.wordCount ||
      prev.name !== next.name
    ) {
      return true
    }
    const prevTags = prev.tags ?? []
    const nextTags = next.tags ?? []
    if (prevTags.length !== nextTags.length) return true
    for (let i = 0; i < prevTags.length; i++) {
      if (prevTags[i] !== nextTags[i]) return true
    }
    return false
  }

  async reloadFromDisk(options?: { force?: boolean }): Promise<ExternalReloadResult> {
    const force = options?.force === true
    if (!force && this.inFlightForcedReloadCount > 0) {
      this.pendingExternalCheckAfterForcedReload = true
      return 'skipped'
    }
    const note = this.activeNote
    if (!note) return 'skipped'
    const targetPath = note.path
    if (
      this.isDeleting(targetPath) ||
      this.isRenaming(targetPath) ||
      this.isPathClosing(targetPath)
    ) {
      return 'skipped'
    }

    const startSession = this.activeDocSession
    const startDocRevision = this.docRevision

    if (force) {
      this.inFlightForcedReloadCount++
    }
    try {
      if (force && this.inFlightSave !== null) {
        await this.inFlightSave.catch(() => false)
        if (
          this.activeDocSession !== startSession ||
          this.docRevision !== startDocRevision ||
          !this.activeNote ||
          !samePath(this.activeNote.path, targetPath)
        ) {
          return 'skipped'
        }
      }

      if (
        !force &&
        (this.inFlightSave !== null ||
          this.inFlightRename !== null ||
          this.inFlightDelete !== null ||
          this.inFlightClose !== null)
      ) {
        if (this.inFlightSave !== null) {
          this.pendingExternalCheckAfterSave = true
        }
        return 'skipped'
      }

      const reqId = ++this.reloadRequestSeq
      const session = this.activeDocSession
      const startSaveSeq = this.saveSeq
      const pathVer = this.getPathVersion(targetPath)
      const isStale = () =>
        reqId !== this.reloadRequestSeq ||
        session !== this.activeDocSession ||
        startSaveSeq !== this.saveSeq ||
        (force && this.docRevision !== startDocRevision) ||
        !this.activeNote ||
        !samePath(this.activeNote.path, targetPath) ||
        this.isDeleting(targetPath) ||
        this.isRenaming(targetPath) ||
        this.isPathClosing(targetPath) ||
        this.getPathVersion(targetPath) !== pathVer

      let doc: NoteDoc
      try {
        doc = await this.api.readFile(targetPath)
      } catch (err) {
        if (isStale()) return 'skipped'
        if (isMissingFileError(err)) {
          this.clearSaveTimer()
          const changed = !this.externalConflict || !this.externalDeleted
          this.externalConflict = true
          this.externalDeleted = true
          if (changed) {
            this.emitState()
          }
          return 'conflict'
        }
        if (force) {
          this.api.onError?.(`Failed to reload ${targetPath}: ${err}`)
        }
        return 'skipped'
      }

      if (isStale()) return 'skipped'
      if (!force && this.inFlightSave !== null) {
        this.pendingExternalCheckAfterSave = true
        return 'skipped'
      }

      const currentNote = this.activeNote!
      const isDirty = this.docRevision !== this.savedRevision

      if (doc.content === this.editorContent) {
        this.lastDiskContent = doc.content
        this.lastDiskHash = doc.contentHash ?? this.lastDiskHash
        const wasConflict = this.externalConflict || this.externalDeleted
        this.externalConflict = false
        this.externalDeleted = false
        if (isDirty) {
          this.clearSaveTimer()
          this.savedRevision = this.docRevision
          this.saveState = 'saved'
        }
        this.activeNote = doc
        if (wasConflict || isDirty || this.noteMetadataChanged(currentNote, doc)) {
          this.emitState()
        }
        return 'unchanged'
      }

      if (!force && isDirty) {
        const diskMatchesLastKnown =
          doc.contentHash && this.lastDiskHash
            ? doc.contentHash === this.lastDiskHash
            : doc.content === this.lastDiskContent
        if (diskMatchesLastKnown) {
          if (this.externalConflict || this.externalDeleted) {
            this.externalConflict = false
            this.externalDeleted = false
            this.emitState()
            if (
              !this.discardOnClose &&
              this.activeNote &&
              !this.isDeleting(this.activeNote.path) &&
              !this.isRenaming(this.activeNote.path)
            ) {
              this.clearSaveTimer()
              this.saveTimer = setTimeout(() => {
                this.saveTimer = null
                void this.flushSave()
              }, this.autosaveDelayMs)
            }
          }
          return 'unchanged'
        }
        this.clearSaveTimer()
        if (!this.externalConflict || this.externalDeleted) {
          this.externalConflict = true
          this.externalDeleted = false
          this.emitState()
        }
        return 'conflict'
      }

      this.clearSaveTimer()
      this.activeNote = doc
      this.editorContent = doc.content
      this.lastDiskContent = doc.content
      this.lastDiskHash = doc.contentHash ?? ''
      this.docRevision = 0
      this.savedRevision = 0
      this.saveState = 'saved'
      this.externalConflict = false
      this.externalDeleted = false
      this.emitState()
      this.api.onExternalReload?.(doc)
      return 'reloaded'
    } finally {
      if (force) {
        this.inFlightForcedReloadCount--
        if (this.inFlightForcedReloadCount === 0 && this.pendingExternalCheckAfterForcedReload) {
          this.pendingExternalCheckAfterForcedReload = false
          void this.reloadFromDisk()
        }
      }
    }
  }

  async keepLocalChanges(): Promise<boolean> {
    if (!this.activeNote) return false
    return this.flushSave({ forceOverwrite: true })
  }

  async recreateDeletedFile(): Promise<boolean> {
    if (!this.activeNote) return false
    return this.flushSave({ createOnly: true })
  }

  async acceptExternalDeletion(): Promise<void> {
    if (!this.activeNote) return
    this.clearActiveNote()
    await this.api.onAfterMutate?.()
  }

  onEditorChange(next: string) {
    this.editorContent = next
    this.docRevision++
    this.saveState = 'dirty'
    this.emitState()
    this.clearSaveTimer()
    // Continue tracking edits while deletion/rename/conflict is pending, but suppress disk writes until it settles.
    if (
      this.discardOnClose ||
      this.externalConflict ||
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
          this.reloadRequestSeq++
          this.activeNote = null
          this.editorContent = ''
          this.lastDiskContent = ''
          this.lastDiskHash = ''
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.externalConflict = false
          this.pendingExternalCheckAfterSave = false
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
    performClose: () => Promise<void>,
    options?: { discard?: boolean }
  ): Promise<boolean> {
    const discard = options?.discard === true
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
          this.reloadRequestSeq++
          this.activeDocSession++
          this.activeNote = null
          this.editorContent = ''
          this.lastDiskContent = ''
          this.lastDiskHash = ''
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.externalConflict = false
          this.externalDeleted = false
          this.pendingExternalCheckAfterSave = false
          this.pendingExternalCheckAfterForcedReload = false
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
          this.lastDiskContent = detachedContent
          this.lastDiskHash = detachedNote.contentHash ?? ''
          this.docRevision = 0
          this.savedRevision = 0
          this.saveState = 'saved'
          this.externalConflict = false
          this.externalDeleted = false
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

export interface DocumentSessionState {
  id: string
  note: NoteDoc
  editorContent: string
  saveState: SaveState
  externalConflict: boolean
  externalDeleted: boolean
  isDirty: boolean
}

export interface MultiNoteLifecycleApi {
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
  onExternalReload?: (id: string, note: NoteDoc) => void
  onSessionsChange?: (sessions: ReadonlyMap<string, DocumentSessionState>) => void
  onSessionClosed?: (id: string) => void
  onSessionsDetached?: (ids: string[], opId: number) => void
  onSessionsCloseCommitted?: (ids: string[], opId: number) => void
  onSessionsRestored?: (ids: string[], opId: number) => void
  onError?: (message: string) => void
  onClearError?: () => void
  autosaveEnabled?: boolean
  autosaveDelayMs?: number
}

interface DocumentSessionInternal {
  id: string
  note: NoteDoc
  editorContent: string
  lastDiskContent: string
  lastDiskHash: string
  saveState: SaveState
  externalConflict: boolean
  externalDeleted: boolean
  docRevision: number
  savedRevision: number
  reloadRequestSeq: number
  saveSeq: number
  inFlightForcedReloadCount: number
  pendingExternalCheckAfterSave: boolean
  pendingExternalCheckAfterForcedReload: boolean
  saveTimer: ReturnType<typeof setTimeout> | null
  inFlightSave: Promise<boolean> | null
}

function toSessionState(s: DocumentSessionInternal): DocumentSessionState {
  return {
    id: s.id,
    note: s.note,
    editorContent: s.editorContent,
    saveState: s.saveState,
    externalConflict: s.externalConflict,
    externalDeleted: s.externalDeleted,
    isDirty: s.docRevision !== s.savedRevision || s.saveState !== 'saved',
  }
}

export class MultiNoteLifecycleController {
  private readonly api: MultiNoteLifecycleApi
  private autosaveEnabled: boolean
  private autosaveDelayMs: number

  private readonly sessions = new Map<string, DocumentSessionInternal>()
  private nextSessionSeq = 0
  private discardOnClose = false

  private inFlightRename: Promise<void> | null = null
  private inFlightDelete: Promise<void> | null = null
  private inFlightClose: Promise<void> | null = null

  private readonly deletingPaths = new Set<string>()
  private readonly renamingPaths = new Set<string>()
  private readonly closingMatchers = new Set<(path: string) => boolean>()
  private readonly inFlightOpenByPath = new Map<string, Promise<string | null>>()
  private readonly openRequestPaths = new Map<number, string>()
  private readonly pathVersions = new Map<string, number>()
  private openRequestSeq = 0
  private closeOpSeq = 0

  constructor(api: MultiNoteLifecycleApi) {
    this.api = api
    this.autosaveEnabled = api.autosaveEnabled !== false
    this.autosaveDelayMs = api.autosaveDelayMs ?? 500
  }

  getAutosaveConfig(): { enabled: boolean; delayMs: number } {
    return {
      enabled: this.autosaveEnabled,
      delayMs: this.autosaveDelayMs,
    }
  }

  setAutosaveConfig(config: { enabled?: boolean; delayMs?: number }) {
    const prevEnabled = this.autosaveEnabled
    const prevDelay = this.autosaveDelayMs
    if (typeof config.enabled === 'boolean') {
      this.autosaveEnabled = config.enabled
    }
    if (typeof config.delayMs === 'number' && Number.isFinite(config.delayMs) && config.delayMs >= 0) {
      this.autosaveDelayMs = config.delayMs
    }

    if (!this.autosaveEnabled) {
      // Cancel pending timers while letting already-running saves finish safely
      for (const session of this.sessions.values()) {
        this.clearSaveTimer(session)
      }
      return
    }

    if (!prevEnabled) {
      // Enabling autosave: schedule saves for any currently dirty sessions
      for (const session of this.sessions.values()) {
        if (session.docRevision !== session.savedRevision && session.inFlightSave === null) {
          this.scheduleAutosave(session)
        }
      }
    } else if (prevDelay !== this.autosaveDelayMs) {
      // Delay changed while enabled: reschedule active timers
      for (const session of this.sessions.values()) {
        if (session.saveTimer !== null) {
          this.scheduleAutosave(session)
        }
      }
    }
  }

  private scheduleAutosave(session: DocumentSessionInternal) {
    this.clearSaveTimer(session)
    if (
      !this.autosaveEnabled ||
      this.discardOnClose ||
      session.externalConflict ||
      this.isDeleting(session.note.path) ||
      this.isRenaming(session.note.path)
    ) {
      return
    }
    const id = session.id
    session.saveTimer = setTimeout(() => {
      session.saveTimer = null
      if (!this.autosaveEnabled) return
      void this.flushSave(id, { automatic: true })
    }, this.autosaveDelayMs)
  }

  private emitSessions() {
    if (!this.api.onSessionsChange) return
    const snapshot = new Map<string, DocumentSessionState>()
    for (const [id, session] of this.sessions.entries()) {
      snapshot.set(id, toSessionState(session))
    }
    this.api.onSessionsChange(snapshot)
  }

  getSession(id: string): DocumentSessionState | null {
    const s = this.sessions.get(id)
    return s ? toSessionState(s) : null
  }

  getSessionByPath(relPath: string): DocumentSessionState | null {
    const s = this.findInternalByPath(relPath)
    return s ? toSessionState(s) : null
  }

  getAllSessions(): DocumentSessionState[] {
    return Array.from(this.sessions.values(), toSessionState)
  }

  private findInternalByPath(relPath: string): DocumentSessionInternal | null {
    for (const session of this.sessions.values()) {
      if (samePath(session.note.path, relPath)) {
        return session
      }
    }
    return null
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

  private clearSaveTimer(session: DocumentSessionInternal) {
    if (session.saveTimer) {
      clearTimeout(session.saveTimer)
      session.saveTimer = null
    }
  }

  setDiscardOnClose(discard: boolean) {
    this.discardOnClose = discard
    if (discard) {
      for (const session of this.sessions.values()) {
        this.clearSaveTimer(session)
      }
    }
  }

  hasPendingSave(id?: string): boolean {
    if (this.inFlightDelete !== null) return true
    if (id !== undefined) {
      const session = this.sessions.get(id)
      if (!session || this.isDeleting(session.note.path)) return false
      return (
        session.docRevision !== session.savedRevision ||
        session.externalConflict ||
        session.inFlightSave !== null ||
        this.inFlightRename !== null
      )
    }
    if (this.inFlightRename !== null) return true
    for (const session of this.sessions.values()) {
      if (this.isDeleting(session.note.path)) continue
      if (
        session.docRevision !== session.savedRevision ||
        session.externalConflict ||
        session.inFlightSave !== null
      ) {
        return true
      }
    }
    return false
  }

  syncNotesMetadata(updater: (note: NoteDoc) => Partial<NoteDoc> | null) {
    let changed = false
    for (const session of this.sessions.values()) {
      const patch = updater(session.note)
      if (!patch) continue
      session.note = {
        ...session.note,
        ...patch,
      }
      changed = true
    }
    if (changed) {
      this.emitSessions()
    }
  }

  async openDocument(
    relPath: string,
    options?: { silent?: boolean }
  ): Promise<string | null> {
    if (
      this.isDeleting(relPath) ||
      this.isRenaming(relPath) ||
      this.isPathClosing(relPath)
    ) {
      return null
    }

    const existing = this.findInternalByPath(relPath)
    if (existing) {
      return existing.id
    }

    const key = pathKey(relPath)
    const existingInFlight = this.inFlightOpenByPath.get(key)
    if (existingInFlight) {
      return existingInFlight
    }

    const reqId = ++this.openRequestSeq
    const pathVer = this.getPathVersion(relPath)
    this.openRequestPaths.set(reqId, relPath)

    const isStale = () =>
      this.isDeleting(relPath) ||
      this.isRenaming(relPath) ||
      this.isPathClosing(relPath) ||
      this.getPathVersion(relPath) !== pathVer

    let op!: Promise<string | null>
    op = (async (): Promise<string | null> => {
      try {
        if (!options?.silent) {
          this.api.onClearError?.()
        }
        const doc = await this.api.readFile(relPath)
        if (isStale()) {
          return null
        }
        // Re-check in case another path casing or concurrent call already opened it
        const already = this.findInternalByPath(doc.path) ?? this.findInternalByPath(relPath)
        if (already) {
          return already.id
        }
        const id = `doc-${++this.nextSessionSeq}`
        const session: DocumentSessionInternal = {
          id,
          note: doc,
          editorContent: doc.content,
          lastDiskContent: doc.content,
          lastDiskHash: doc.contentHash ?? '',
          saveState: 'saved',
          externalConflict: false,
          externalDeleted: false,
          docRevision: 0,
          savedRevision: 0,
          reloadRequestSeq: 0,
          saveSeq: 0,
          inFlightForcedReloadCount: 0,
          pendingExternalCheckAfterSave: false,
          pendingExternalCheckAfterForcedReload: false,
          saveTimer: null,
          inFlightSave: null,
        }
        this.sessions.set(id, session)
        this.emitSessions()
        return id
      } catch (err) {
        if (!isStale() && !options?.silent) {
          this.api.onError?.(`Failed to open ${relPath}: ${err}`)
        }
        return null
      } finally {
        this.openRequestPaths.delete(reqId)
        if (this.inFlightOpenByPath.get(key) === op) {
          this.inFlightOpenByPath.delete(key)
        }
      }
    })()

    this.inFlightOpenByPath.set(key, op)
    return op
  }

  async closeDocument(
    id: string,
    options?: { discard?: boolean }
  ): Promise<boolean> {
    const session = this.sessions.get(id)
    if (!session) return true

    if (!options?.discard && this.hasPendingSave(id)) {
      const saved = await this.flushSave(id, { flushUntilClean: true })
      if (!saved) {
        return false
      }
    }

    const current = this.sessions.get(id)
    if (!current) return true
    if (!options?.discard && this.hasPendingSave(id)) {
      // User edited again while flush was in flight; flush once more before closing
      const savedAgain = await this.flushSave(id, { flushUntilClean: true })
      if (!savedAgain) {
        return false
      }
    }

    const finalSession = this.sessions.get(id)
    if (!finalSession) return true
    this.clearSaveTimer(finalSession)
    finalSession.reloadRequestSeq++
    this.sessions.delete(id)
    this.emitSessions()
    this.api.onSessionClosed?.(id)
    return true
  }

  private async runSerializedSave(
    session: DocumentSessionInternal,
    forceOverwrite: boolean,
    createOnly: boolean,
    isAutomatic = false,
    manualSnapshot: { revision: number; content: string } | null = null
  ): Promise<boolean> {
    let allowForceOverwrite = forceOverwrite
    let useCreateOnly = createOnly

    while (
      this.sessions.get(session.id) === session &&
      ((manualSnapshot !== null
        ? session.savedRevision < manualSnapshot.revision
        : session.docRevision !== session.savedRevision) ||
        ((allowForceOverwrite || useCreateOnly) && session.externalConflict))
    ) {
      if (isAutomatic && !this.autosaveEnabled) {
        return true
      }
      if (this.discardOnClose) return true
      if (this.isDeleting(session.note.path)) return true
      if (session.externalConflict && !allowForceOverwrite && !useCreateOnly) return false
      if (this.inFlightRename) {
        await this.inFlightRename
        continue
      }

      const targetPath = session.note.path
      const targetRev = manualSnapshot !== null ? manualSnapshot.revision : session.docRevision
      const content = manualSnapshot !== null ? manualSnapshot.content : session.editorContent
      const useForce = allowForceOverwrite
      const createExclusive = useCreateOnly
      const expectedHash =
        useForce || createExclusive ? undefined : session.lastDiskHash || undefined

      session.saveSeq++
      session.reloadRequestSeq++
      session.saveState = 'saving'
      this.emitSessions()

      let outcome: SaveFileOutcome | void
      try {
        outcome = await this.api.saveFile(targetPath, content, {
          expectedHash,
          force: useForce,
          createOnly: createExclusive,
        })
      } catch (err) {
        if (
          this.sessions.get(session.id) === session &&
          samePath(session.note.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          session.saveState = 'dirty'
          this.emitSessions()
          this.api.onError?.(`Save failed: ${err}`)
        }
        return false
      }

      if (outcome && outcome.conflict) {
        if (
          this.sessions.get(session.id) === session &&
          samePath(session.note.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          this.clearSaveTimer(session)
          session.externalConflict = true
          session.externalDeleted = outcome.missing === true
          session.saveState = 'dirty'
          this.emitSessions()
        }
        return false
      }

      if (outcome && outcome.saved === false) {
        if (
          this.sessions.get(session.id) === session &&
          samePath(session.note.path, targetPath) &&
          !this.isDeleting(targetPath)
        ) {
          session.saveState =
            session.docRevision === session.savedRevision ? 'saved' : 'dirty'
          this.emitSessions()
        }
        return false
      }

      allowForceOverwrite = false
      useCreateOnly = false

      if (
        this.sessions.get(session.id) === session &&
        samePath(session.note.path, targetPath) &&
        !this.isDeleting(targetPath)
      ) {
        session.saveSeq++
        session.reloadRequestSeq++
        session.lastDiskContent = content
        session.lastDiskHash = outcome?.contentHash ?? ''
        session.externalConflict = false
        session.externalDeleted = false
        if (targetRev > session.savedRevision) {
          session.savedRevision = targetRev
        }
        session.saveState =
          session.docRevision === session.savedRevision ? 'saved' : 'dirty'
        this.emitSessions()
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

  async flushSave(
    id: string,
    options?: {
      forceOverwrite?: boolean
      createOnly?: boolean
      automatic?: boolean
      flushUntilClean?: boolean
    }
  ): Promise<boolean> {
    const session = this.sessions.get(id)
    if (!session) return true

    const forceOverwrite = options?.forceOverwrite === true
    const createOnly = options?.createOnly === true
    const isAutomatic = options?.automatic === true
    const flushUntilClean = options?.flushUntilClean === true
    const allowConflictResolution = forceOverwrite || createOnly
    // In manual-save mode, explicit saves (e.g. Ctrl+S) capture the exact
    // revision and content at request time so later edits typed while awaiting
    // pending operations or during the write are never implicitly saved.
    const manualSnapshot =
      !isAutomatic && !flushUntilClean && !this.autosaveEnabled
        ? { revision: session.docRevision, content: session.editorContent }
        : null
    this.clearSaveTimer(session)
    if (this.discardOnClose) return true
    if (isAutomatic && !this.autosaveEnabled) return true
    if (session.externalConflict && !allowConflictResolution) return false

    if (this.inFlightDelete) {
      await this.inFlightDelete
    }
    if (this.inFlightRename) {
      await this.inFlightRename
    }

    const current = this.sessions.get(id)
    if (!current || this.isDeleting(current.note.path)) return true
    if (isAutomatic && !this.autosaveEnabled) return true
    if (current.externalConflict && !allowConflictResolution) return false

    while (current.inFlightSave) {
      const prevOk = await current.inFlightSave
      if (isAutomatic && !this.autosaveEnabled) return true
      if (!prevOk && !allowConflictResolution) return false
      if (current.externalConflict && !allowConflictResolution) return false
      if (
        this.sessions.get(id) !== current ||
        this.isDeleting(current.note.path) ||
        ((manualSnapshot !== null
          ? current.savedRevision >= manualSnapshot.revision
          : current.docRevision === current.savedRevision) &&
          !current.externalConflict)
      ) {
        return true
      }
    }

    if (isAutomatic && !this.autosaveEnabled) return true
    const run = this.runSerializedSave(
      current,
      forceOverwrite,
      createOnly,
      isAutomatic,
      manualSnapshot
    )
    current.inFlightSave = run
    let saveOk = false
    try {
      saveOk = await run
      return saveOk
    } finally {
      if (current.inFlightSave === run) {
        current.inFlightSave = null
        if (
          saveOk &&
          this.autosaveEnabled &&
          this.sessions.get(id) === current &&
          current.docRevision !== current.savedRevision &&
          !current.saveTimer
        ) {
          this.scheduleAutosave(current)
        }
        if (current.pendingExternalCheckAfterSave) {
          current.pendingExternalCheckAfterSave = false
          void this.reloadFromDisk(id)
        }
      }
    }
  }

  async flushAllSaves(): Promise<boolean> {
    if (this.discardOnClose) return true
    const failedIds = new Set<string>()
    let anyFailed = false
    while (true) {
      if (this.discardOnClose) return true
      if (this.inFlightDelete) {
        await this.inFlightDelete
      }
      if (this.inFlightRename) {
        await this.inFlightRename
      }
      const pendingIds = Array.from(this.sessions.keys()).filter(
        (id) => !failedIds.has(id) && this.hasPendingSave(id)
      )
      if (pendingIds.length === 0) {
        return !anyFailed
      }
      for (const id of pendingIds) {
        const ok = await this.flushSave(id, { flushUntilClean: true })
        if (!ok) {
          anyFailed = true
          failedIds.add(id)
        }
      }
    }
  }

  private noteMetadataChanged(prev: NoteDoc, next: NoteDoc): boolean {
    if (
      prev.title !== next.title ||
      prev.modTime !== next.modTime ||
      prev.wordCount !== next.wordCount ||
      prev.name !== next.name
    ) {
      return true
    }
    const prevTags = prev.tags ?? []
    const nextTags = next.tags ?? []
    if (prevTags.length !== nextTags.length) return true
    for (let i = 0; i < prevTags.length; i++) {
      if (prevTags[i] !== nextTags[i]) return true
    }
    return false
  }

  async reloadFromDisk(
    id: string,
    options?: { force?: boolean }
  ): Promise<ExternalReloadResult> {
    const force = options?.force === true
    const session = this.sessions.get(id)
    if (!session) return 'skipped'

    if (!force && session.inFlightForcedReloadCount > 0) {
      session.pendingExternalCheckAfterForcedReload = true
      return 'skipped'
    }

    const targetPath = session.note.path
    if (
      this.isDeleting(targetPath) ||
      this.isRenaming(targetPath) ||
      this.isPathClosing(targetPath)
    ) {
      return 'skipped'
    }

    const startDocRevision = session.docRevision

    if (force) {
      session.inFlightForcedReloadCount++
    }

    try {
      if (force && session.inFlightSave !== null) {
        await session.inFlightSave.catch(() => false)
        if (
          this.sessions.get(id) !== session ||
          session.docRevision !== startDocRevision ||
          !samePath(session.note.path, targetPath)
        ) {
          return 'skipped'
        }
      }

      if (
        !force &&
        (session.inFlightSave !== null ||
          this.inFlightRename !== null ||
          this.inFlightDelete !== null ||
          this.inFlightClose !== null)
      ) {
        if (session.inFlightSave !== null) {
          session.pendingExternalCheckAfterSave = true
        }
        return 'skipped'
      }

      const reqId = ++session.reloadRequestSeq
      const startSaveSeq = session.saveSeq
      const pathVer = this.getPathVersion(targetPath)
      const isStale = () =>
        this.sessions.get(id) !== session ||
        reqId !== session.reloadRequestSeq ||
        startSaveSeq !== session.saveSeq ||
        (force && session.docRevision !== startDocRevision) ||
        !samePath(session.note.path, targetPath) ||
        this.isDeleting(targetPath) ||
        this.isRenaming(targetPath) ||
        this.isPathClosing(targetPath) ||
        this.getPathVersion(targetPath) !== pathVer

      let doc: NoteDoc
      try {
        doc = await this.api.readFile(targetPath)
      } catch (err) {
        if (isStale()) return 'skipped'
        if (isMissingFileError(err)) {
          this.clearSaveTimer(session)
          const changed = !session.externalConflict || !session.externalDeleted
          session.externalConflict = true
          session.externalDeleted = true
          if (changed) {
            this.emitSessions()
          }
          return 'conflict'
        }
        if (force) {
          this.api.onError?.(`Failed to reload ${targetPath}: ${err}`)
        }
        return 'skipped'
      }

      if (isStale()) return 'skipped'
      if (!force && session.inFlightSave !== null) {
        session.pendingExternalCheckAfterSave = true
        return 'skipped'
      }

      const currentNote = session.note
      const isDirty = session.docRevision !== session.savedRevision

      if (doc.content === session.editorContent) {
        session.lastDiskContent = doc.content
        session.lastDiskHash = doc.contentHash ?? session.lastDiskHash
        const wasConflict = session.externalConflict || session.externalDeleted
        session.externalConflict = false
        session.externalDeleted = false
        if (isDirty) {
          this.clearSaveTimer(session)
          session.savedRevision = session.docRevision
          session.saveState = 'saved'
        }
        session.note = doc
        if (wasConflict || isDirty || this.noteMetadataChanged(currentNote, doc)) {
          this.emitSessions()
        }
        return 'unchanged'
      }

      if (!force && isDirty) {
        const diskMatchesLastKnown =
          doc.contentHash && session.lastDiskHash
            ? doc.contentHash === session.lastDiskHash
            : doc.content === session.lastDiskContent
        if (diskMatchesLastKnown) {
          if (session.externalConflict || session.externalDeleted) {
            session.externalConflict = false
            session.externalDeleted = false
            this.emitSessions()
            this.scheduleAutosave(session)
          }
          return 'unchanged'
        }
        this.clearSaveTimer(session)
        if (!session.externalConflict || session.externalDeleted) {
          session.externalConflict = true
          session.externalDeleted = false
          this.emitSessions()
        }
        return 'conflict'
      }

      this.clearSaveTimer(session)
      session.note = doc
      session.editorContent = doc.content
      session.lastDiskContent = doc.content
      session.lastDiskHash = doc.contentHash ?? ''
      session.docRevision = 0
      session.savedRevision = 0
      session.saveState = 'saved'
      session.externalConflict = false
      session.externalDeleted = false
      this.emitSessions()
      this.api.onExternalReload?.(id, doc)
      return 'reloaded'
    } finally {
      if (force) {
        session.inFlightForcedReloadCount--
        if (
          session.inFlightForcedReloadCount === 0 &&
          session.pendingExternalCheckAfterForcedReload
        ) {
          session.pendingExternalCheckAfterForcedReload = false
          void this.reloadFromDisk(id)
        }
      }
    }
  }

  async reloadAllFromDisk(): Promise<void> {
    const ids = Array.from(this.sessions.keys())
    await Promise.all(ids.map((id) => this.reloadFromDisk(id)))
  }

  async keepLocalChanges(id: string): Promise<boolean> {
    if (!this.sessions.has(id)) return false
    return this.flushSave(id, { forceOverwrite: true })
  }

  async recreateDeletedFile(id: string): Promise<boolean> {
    if (!this.sessions.has(id)) return false
    return this.flushSave(id, { createOnly: true })
  }

  async acceptExternalDeletion(id: string): Promise<void> {
    if (!this.sessions.has(id)) return
    await this.closeDocument(id, { discard: true })
    await this.api.onAfterMutate?.()
  }

  onEditorChange(id: string, next: string) {
    const session = this.sessions.get(id)
    if (!session) return
    session.editorContent = next
    session.docRevision++
    session.saveState = 'dirty'
    this.emitSessions()
    this.scheduleAutosave(session)
  }

  async renameNote(relPath: string, nextName: string): Promise<boolean> {
    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false
    const trimmed = nextName.trim()
    if (!trimmed) return false

    const targetSession = this.findInternalByPath(relPath)
    if (targetSession) {
      if (this.autosaveEnabled && this.hasPendingSave(targetSession.id)) {
        const saved = await this.flushSave(targetSession.id)
        if (!saved) return false
      } else if (targetSession.inFlightSave) {
        await targetSession.inFlightSave.catch(() => false)
      }
    }

    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false
    const currentSession = this.findInternalByPath(relPath)
    if (currentSession) {
      this.clearSaveTimer(currentSession)
    }

    const key = pathKey(relPath)
    this.renamingPaths.add(key)

    const prevRename = this.inFlightRename
    let renameFailed = false
    let renameError: unknown = null
    let renamedSessionId: string | null = null

    const performRename = async () => {
      try {
        if (prevRename) {
          await prevRename
        }
        if (this.inFlightDelete) {
          await this.inFlightDelete
        }
        const activeSession = this.findInternalByPath(relPath)
        if (activeSession) {
          this.clearSaveTimer(activeSession)
        }
        const newPath = await this.api.renameFile(relPath, trimmed)
        this.bumpPathVersion(relPath)
        const sessionToUpdate = this.findInternalByPath(relPath)
        if (sessionToUpdate) {
          renamedSessionId = sessionToUpdate.id
          sessionToUpdate.note = {
            ...sessionToUpdate.note,
            path: newPath,
            name: newPath.split('/').pop() ?? trimmed,
          }
          this.emitSessions()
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
      const failedSession = this.findInternalByPath(relPath)
      if (
        this.autosaveEnabled &&
        failedSession &&
        failedSession.docRevision !== failedSession.savedRevision
      ) {
        void this.flushSave(failedSession.id, { automatic: true })
      }
      this.api.onError?.(String(renameError))
      return false
    }

    if (renamedSessionId) {
      const s = this.sessions.get(renamedSessionId)
      if (this.autosaveEnabled && s && s.docRevision !== s.savedRevision) {
        void this.flushSave(s.id, { automatic: true })
      }
    }
    await this.api.onAfterMutate?.()
    return true
  }

  async deleteNote(relPath: string): Promise<boolean> {
    if (this.isDeleting(relPath) || this.isRenaming(relPath)) return false

    const initialSession = this.findInternalByPath(relPath)
    if (initialSession) {
      this.clearSaveTimer(initialSession)
    }

    const key = pathKey(relPath)
    this.deletingPaths.add(key)

    const prevDelete = this.inFlightDelete
    let deleteFailed = false
    let deleteError: unknown = null
    let closedId: string | null = null

    const performDelete = async () => {
      try {
        if (prevDelete) {
          await prevDelete
        }
        if (this.inFlightRename) {
          await this.inFlightRename
        }
        const target = this.findInternalByPath(relPath)
        if (target) {
          this.clearSaveTimer(target)
          if (target.inFlightSave) {
            await target.inFlightSave.catch(() => false)
          }
          this.clearSaveTimer(target)
        }
        await this.api.deleteFile(relPath)
        this.bumpPathVersion(relPath)
        const sessionToRemove = this.findInternalByPath(relPath)
        if (sessionToRemove) {
          this.clearSaveTimer(sessionToRemove)
          sessionToRemove.reloadRequestSeq++
          closedId = sessionToRemove.id
          this.sessions.delete(sessionToRemove.id)
          this.emitSessions()
          this.api.onSessionClosed?.(sessionToRemove.id)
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
      const surviving = this.findInternalByPath(relPath)
      if (
        this.autosaveEnabled &&
        surviving &&
        surviving.docRevision !== surviving.savedRevision
      ) {
        void this.flushSave(surviving.id, { automatic: true })
      }
      return false
    }

    void closedId
    await this.api.onAfterMutate?.()
    return true
  }

  async closeScope(
    matches: (path: string) => boolean,
    performClose: () => Promise<void>,
    options?: { discard?: boolean }
  ): Promise<boolean> {
    const discard = options?.discard === true
    this.closingMatchers.add(matches)
    for (const p of this.openRequestPaths.values()) {
      if (matches(p)) {
        this.bumpPathVersion(p)
      }
    }

    const prevClose = this.inFlightClose
    const opId = ++this.closeOpSeq
    let closed = false
    let closeError: unknown = null
    const detached: DocumentSessionInternal[] = []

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

        if (!discard) {
          // Flush all matching sessions; abort if any fails
          while (true) {
            const pendingMatching = Array.from(this.sessions.values()).filter(
              (s) => matches(s.note.path) && this.hasPendingSave(s.id)
            )
            if (pendingMatching.length === 0) break
            for (const s of pendingMatching) {
              const saved = await this.flushSave(s.id, { flushUntilClean: true })
              if (!saved) {
                return
              }
            }
          }
        }

        const toDetach = Array.from(this.sessions.values()).filter((s) =>
          matches(s.note.path)
        )
        if (toDetach.length > 0) {
          for (const s of toDetach) {
            this.clearSaveTimer(s)
            this.bumpPathVersion(s.note.path)
            s.reloadRequestSeq++
            detached.push(s)
            this.sessions.delete(s.id)
          }
          this.emitSessions()
          this.api.onSessionsDetached?.(
            toDetach.map((s) => s.id),
            opId
          )
        }

        await performClose()
        closed = true
        if (detached.length > 0) {
          this.api.onSessionsCloseCommitted?.(
            detached.map((s) => s.id),
            opId
          )
        }
      } catch (err) {
        closeError = err
        if (detached.length > 0) {
          const restoredIds: string[] = []
          for (const s of detached) {
            if (!this.sessions.has(s.id)) {
              if (!discard) {
                s.docRevision = 0
                s.savedRevision = 0
                s.saveState = 'saved'
                s.externalConflict = false
                s.externalDeleted = false
              }
              this.sessions.set(s.id, s)
              restoredIds.push(s.id)
            }
          }
          if (restoredIds.length > 0) {
            this.emitSessions()
            this.api.onSessionsRestored?.(restoredIds, opId)
          }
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
    if (!this.discardOnClose && this.autosaveEnabled && this.hasPendingSave()) {
      void this.flushAllSaves()
    } else {
      for (const session of this.sessions.values()) {
        this.clearSaveTimer(session)
      }
    }
  }
}
