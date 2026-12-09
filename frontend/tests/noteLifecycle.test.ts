import test from 'node:test'
import assert from 'node:assert/strict'
import { NoteLifecycleController, type NoteDoc } from '../src/noteLifecycle.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeDoc(path: string, content: string): NoteDoc {
  return {
    path,
    name: path.split('/').pop() ?? path,
    title: path,
    content,
    tags: [],
    wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
    modTime: 0,
  }
}

test('failed deletion preserves edits typed while deletion is pending and writes them on recovery', async () => {
  const saved: Array<{ path: string; content: string }> = []
  const deleteGate = deferred<void>()
  const errors: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 20,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: () => deleteGate.promise,
    onError: (msg) => errors.push(msg),
  })

  await controller.openNote('a.md')
  assert.equal(controller.getState().activeNote?.path, 'a.md')

  // Start deletion (in flight)
  const deletePromise = controller.deleteNote('a.md')

  // User types while deletion is pending: edits must be tracked, but NOT written to disk yet
  controller.onEditorChange('important edit during failed delete')
  assert.equal(controller.getState().editorContent, 'important edit during failed delete')
  assert.equal(controller.getState().saveState, 'dirty')
  assert.equal(saved.length, 0)

  // Wait past autosaveDelayMs to ensure disk writes remain suppressed while deleting
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(saved.length, 0)

  // Deletion fails
  deleteGate.reject(new Error('EACCES: file locked'))
  const deleted = await deletePromise
  assert.equal(deleted, false)
  assert.equal(errors.length, 1)

  // Explicit flushSave must wait for / perform the write and persist the edit
  const flushed = await controller.flushSave()
  assert.equal(flushed, true)
  assert.deepEqual(saved, [{ path: 'a.md', content: 'important edit during failed delete' }])
  assert.equal(controller.getState().saveState, 'saved')
})

test('flushSave invoked while a failing deletion is pending still writes edits made during deletion', async () => {
  const saved: Array<{ path: string; content: string }> = []
  const deleteGate = deferred<void>()

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: () => deleteGate.promise,
  })

  await controller.openNote('a.md')
  const deletePromise = controller.deleteNote('a.md')
  controller.onEditorChange('edit before close')

  // Start flushSave concurrently while deletion is still pending
  const flushPromise = controller.flushSave()

  // Deletion fails -> flushSave must resume and persist the edit (not falsely return true without saving)
  deleteGate.reject(new Error('permission denied'))
  await deletePromise
  const ok = await flushPromise

  assert.equal(ok, true)
  assert.deepEqual(saved, [{ path: 'a.md', content: 'edit before close' }])
  assert.equal(controller.getState().saveState, 'saved')
})

test('deleting an inactive note invalidates an in-flight read so the deleted note cannot reopen', async () => {
  const readBGate = deferred<NoteDoc>()
  const saved: Array<{ path: string; content: string }> = []
  let readBCount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === 'b.md') {
        readBCount++
        if (readBCount === 1) return readBGate.promise
        return makeDoc('b.md', 'brand new b')
      }
      return makeDoc(p, 'content of a')
    },
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  // Open a.md as the active note
  await controller.openNote('a.md')
  assert.equal(controller.getState().activeNote?.path, 'a.md')

  // Begin opening b.md (read is delayed)
  const openBPromise = controller.openNote('b.md')

  // Delete b.md while a.md is still active and b.md's read is in flight
  const deleted = await controller.deleteNote('b.md')
  assert.equal(deleted, true)

  // Now the stale read for b.md resolves -> must NOT reopen deleted b.md
  readBGate.resolve(makeDoc('b.md', 'stale deleted b'))
  await openBPromise

  assert.equal(controller.getState().activeNote?.path, 'a.md')
  assert.equal(controller.getState().editorContent, 'content of a')

  // Editing now saves to a.md, never recreating b.md
  controller.onEditorChange('updated a')
  await controller.flushSave()
  assert.deepEqual(saved, [{ path: 'a.md', content: 'updated a' }])

  // If a new b.md is created later, a fresh openNote('b.md') still works
  await controller.openNote('b.md')
  assert.equal(controller.getState().activeNote?.path, 'b.md')
  assert.equal(controller.getState().editorContent, 'brand new b')
})

test('deleteNote waits for in-flight save, cancels pending autosave, and never recreates the deleted note', async () => {
  const saveGate = deferred<void>()
  const ops: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 20,
    readFile: async (p) => makeDoc(p, 'v0'),
    saveFile: async (path, content) => {
      ops.push(`save:start:${path}:${content}`)
      await saveGate.promise
      ops.push(`save:end:${path}:${content}`)
    },
    renameFile: async (_old, next) => next,
    deleteFile: async (path) => {
      ops.push(`delete:${path}`)
    },
  })

  await controller.openNote('a.md')
  controller.onEditorChange('v1')
  const flushPromise = controller.flushSave()

  // Another edit happens while v1 save is in flight
  controller.onEditorChange('v2')

  // Delete while v1 save is in flight and v2 is dirty
  const deletePromise = controller.deleteNote('a.md')
  assert.deepEqual(ops, ['save:start:a.md:v1'])

  // Finish the in-flight save -> runSerializedSave must NOT start a v2 save, then delete runs
  saveGate.resolve()
  await Promise.all([flushPromise, deletePromise])

  // Wait past autosaveDelayMs to ensure no delayed autosave recreates a.md
  await new Promise((r) => setTimeout(r, 40))

  assert.deepEqual(ops, ['save:start:a.md:v1', 'save:end:a.md:v1', 'delete:a.md'])
  assert.equal(controller.getState().activeNote, null)
})

test('renaming an inactive note invalidates an in-flight read of its old path', async () => {
  const readBGate = deferred<NoteDoc>()

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === 'b.md') return readBGate.promise
      return makeDoc(p, 'content of a')
    },
    saveFile: async () => {},
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('a.md')
  const openBPromise = controller.openNote('b.md')

  const renamed = await controller.renameNote('b.md', 'c.md')
  assert.equal(renamed, true)

  readBGate.resolve(makeDoc('b.md', 'old path content'))
  await openBPromise

  assert.equal(controller.getState().activeNote?.path, 'a.md')
})

test('renaming the active note during navigation preserves edits and prevents stale read from overwriting them', async () => {
  const readBGate = deferred<NoteDoc>()
  const saved: Array<{ path: string; content: string }> = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === 'b.md') return readBGate.promise
      return makeDoc(p, 'initial a')
    },
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('a.md')
  // 1. Start opening note B (delayed)
  const openBPromise = controller.openNote('b.md')

  // 2. Rename active note A -> a-renamed.md while B is loading
  const renamed = await controller.renameNote('a.md', 'a-renamed.md')
  assert.equal(renamed, true)
  assert.equal(controller.getState().activeNote?.path, 'a-renamed.md')

  // 3. Edit the renamed note
  controller.onEditorChange('unsaved edit on renamed note')

  // 4. Note B finishes loading -> must NOT overwrite the renamed note or drop unsaved edits
  readBGate.resolve(makeDoc('b.md', 'content of b'))
  await openBPromise

  assert.equal(controller.getState().activeNote?.path, 'a-renamed.md')
  assert.equal(controller.getState().editorContent, 'unsaved edit on renamed note')

  const ok = await controller.flushSave()
  assert.equal(ok, true)
  assert.deepEqual(saved, [{ path: 'a-renamed.md', content: 'unsaved edit on renamed note' }])
  assert.equal(controller.getState().saveState, 'saved')
})

test('tag refresh failure after a successful SaveFile keeps save state saved and returns success', async () => {
  const saved: Array<{ path: string; content: string }> = []
  const errors: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onAfterSave: async () => {
      throw new Error('tag index busy')
    },
    onError: (msg) => errors.push(msg),
  })

  await controller.openNote('a.md')
  controller.onEditorChange('updated content')

  const ok = await controller.flushSave()
  assert.equal(ok, true)
  assert.deepEqual(saved, [{ path: 'a.md', content: 'updated content' }])
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.hasPendingSave(), false)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /tag index busy/)
})

test('renaming an inactive note blocks opening it while pending so edits never recreate the old filename', async () => {
  const renameGate = deferred<string>()
  const saved: Array<{ path: string; content: string }> = []
  let readBCount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 20,
    readFile: async (p) => {
      if (p === 'b.md') readBCount++
      return makeDoc(p, `content of ${p}`)
    },
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: () => renameGate.promise,
    deleteFile: async () => {},
  })

  await controller.openNote('a.md')
  assert.equal(controller.getState().activeNote?.path, 'a.md')

  // Start renaming inactive note b.md -> c.md (pending)
  const renamePromise = controller.renameNote('b.md', 'c.md')

  // Attempting to open b.md while its rename is pending must be ignored
  await controller.openNote('b.md')
  assert.equal(readBCount, 0)
  assert.equal(controller.getState().activeNote?.path, 'a.md')

  // Editing while b.md's rename is pending applies to active note a.md, never b.md
  controller.onEditorChange('edit on a')
  renameGate.resolve('c.md')
  const renamed = await renamePromise
  assert.equal(renamed, true)

  const flushed = await controller.flushSave()
  assert.equal(flushed, true)
  assert.deepEqual(saved, [{ path: 'a.md', content: 'edit on a' }])
  assert.equal(saved.some((s) => s.path === 'b.md'), false)
})

test('closeScope flushes pending edits, detaches active note before close RPC, and blocks reopening', async () => {
  const closeStarted = deferred<void>()
  const closeGate = deferred<void>()
  const saved: Array<{ path: string; content: string }> = []
  let readCount = 0
  let activeAtCloseStart: string | null = 'not-called'

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      readCount++
      return makeDoc(p, 'initial')
    },
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('D:/ws/note.md')
  controller.onEditorChange('unsaved edit before close')

  const closePromise = controller.closeScope(
    (p) => p.startsWith('D:/ws/'),
    async () => {
      activeAtCloseStart = controller.getState().activeNote?.path ?? null
      closeStarted.resolve()
      await closeGate.promise
    }
  )

  await closeStarted.promise

  // Active note must already be detached before performClose finishes so edits cannot race with close.
  assert.equal(activeAtCloseStart, null)
  assert.equal(controller.getState().activeNote, null)
  assert.deepEqual(saved, [{ path: 'D:/ws/note.md', content: 'unsaved edit before close' }])

  // Attempting to open another note in the closing scope while close is in flight must be ignored.
  const readsBefore = readCount
  await controller.openNote('D:/ws/other.md')
  assert.equal(readCount, readsBefore)

  closeGate.resolve()
  const ok = await closePromise
  assert.equal(ok, true)
  assert.equal(controller.getState().activeNote, null)
})

test('closeScope aborts without detaching when flushing pending edits fails', async () => {
  let closeCalled = false
  const errors: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async () => {
      throw new Error('disk full')
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onError: (msg) => errors.push(msg),
  })

  await controller.openNote('D:/ws/note.md')
  controller.onEditorChange('important unsaved edit')

  const ok = await controller.closeScope(
    (p) => p === 'D:/ws/note.md',
    async () => {
      closeCalled = true
    }
  )

  assert.equal(ok, false)
  assert.equal(closeCalled, false)
  assert.equal(controller.getState().activeNote?.path, 'D:/ws/note.md')
  assert.equal(controller.getState().editorContent, 'important unsaved edit')
  assert.equal(controller.getState().saveState, 'dirty')
  assert.match(errors[0] ?? '', /disk full/)
})

test('closeScope restores detached note if close RPC fails', async () => {
  const errors: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'saved body'),
    saveFile: async () => {},
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onError: (msg) => errors.push(msg),
  })

  await controller.openNote('D:/ws/note.md')

  const ok = await controller.closeScope(
    (p) => p === 'D:/ws/note.md',
    async () => {
      throw new Error('backend close failed')
    }
  )

  assert.equal(ok, false)
  assert.equal(controller.getState().activeNote?.path, 'D:/ws/note.md')
  assert.equal(controller.getState().editorContent, 'saved body')
  assert.match(errors[0] ?? '', /backend close failed/)
})

test('closeScope invalidates an in-flight openNote targeting the closing scope', async () => {
  const readBGate = deferred<NoteDoc>()

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: (p) => {
      if (p === 'D:/ws2/b.md') return readBGate.promise
      return Promise.resolve(makeDoc(p, `content of ${p}`))
    },
    saveFile: async () => {},
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('D:/ws1/a.md')
  const openBPromise = controller.openNote('D:/ws2/b.md')

  const closed = await controller.closeScope(
    (p) => p.startsWith('D:/ws2/'),
    async () => {}
  )
  assert.equal(closed, true)

  // Resolving the stale read after closeScope completes must NOT open D:/ws2/b.md.
  readBGate.resolve(makeDoc('D:/ws2/b.md', 'stale content'))
  await openBPromise

  assert.equal(controller.getState().activeNote?.path, 'D:/ws1/a.md')
})

test('syncActiveNoteMetadata updates ownership without losing unsaved edits', async () => {
  const saved: Array<{ path: string; content: string }> = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => ({
      ...makeDoc(p, 'initial'),
      isStandalone: true,
      workspacePath: '',
      workspaceName: '',
    }),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('D:/ws/foo.md')
  controller.onEditorChange('unsaved text')

  controller.syncActiveNoteMetadata(() => ({
    isStandalone: false,
    workspacePath: 'D:/ws',
    workspaceName: 'ws',
    relPath: 'foo.md',
  }))

  const state = controller.getState()
  assert.equal(state.activeNote?.isStandalone, false)
  assert.equal(state.activeNote?.workspacePath, 'D:/ws')
  assert.equal(state.activeNote?.relPath, 'foo.md')
  assert.equal(state.editorContent, 'unsaved text')
  assert.equal(state.saveState, 'dirty')
  assert.equal(controller.hasPendingSave(), true)

  const ok = await controller.flushSave()
  assert.equal(ok, true)
  assert.deepEqual(saved, [{ path: 'D:/ws/foo.md', content: 'unsaved text' }])
})

test('Windows path casing differences still match active note during rename and delete', async () => {
  const saved: Array<{ path: string; content: string }> = []
  let deletedPath = ''

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 25,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => `D:/Notes/Work/${next}`,
    deleteFile: async (p) => {
      deletedPath = p
    },
  })

  // Opened via CLI with lowercase drive/folder casing
  await controller.openNote('d:/notes/work/idea.md')
  assert.equal(controller.getState().activeNote?.path, 'd:/notes/work/idea.md')

  // Renamed from sidebar using canonical uppercase casing
  const renamed = await controller.renameNote('D:/Notes/Work/Idea.md', 'renamed.md')
  assert.equal(renamed, true)
  assert.equal(controller.getState().activeNote?.path, 'D:/Notes/Work/renamed.md')

  // Edit active note, then delete using different casing -> autosave must be cancelled and activeNote cleared
  controller.onEditorChange('unsaved edit before delete')
  const deleted = await controller.deleteNote('d:/notes/work/RENAMED.MD')
  assert.equal(deleted, true)
  assert.equal(deletedPath, 'd:/notes/work/RENAMED.MD')
  assert.equal(controller.getState().activeNote, null)

  await new Promise((r) => setTimeout(r, 50))
  assert.equal(saved.length, 0)
})

test('rapidly closing nested parent and child workspaces reevaluates ownership and flushes/detaches active note', async () => {
  const parentGate = deferred<void>()
  const saved: Array<{ path: string; content: string }> = []
  let openWorkspaces = ['/notes', '/notes/child']

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('/notes/child/doc.md')
  controller.onEditorChange('unsaved child edit')

  const makeMatcher = (wsPath: string) => (notePath: string) => {
    if (!notePath.startsWith(`${wsPath}/`)) return false
    const remaining = openWorkspaces.filter((w) => w !== wsPath)
    return !remaining.some((w) => notePath.startsWith(`${w}/`))
  }

  // Queue parent close and immediately queue child close before parent close finishes.
  const closeParent = controller.closeScope(makeMatcher('/notes'), async () => {
    await parentGate.promise
    openWorkspaces = openWorkspaces.filter((w) => w !== '/notes')
  })
  const closeChild = controller.closeScope(makeMatcher('/notes/child'), async () => {
    openWorkspaces = openWorkspaces.filter((w) => w !== '/notes/child')
  })

  parentGate.resolve()
  const [okParent, okChild] = await Promise.all([closeParent, closeChild])

  assert.equal(okParent, true)
  assert.equal(okChild, true)
  assert.deepEqual(saved, [{ path: '/notes/child/doc.md', content: 'unsaved child edit' }])
  assert.equal(controller.getState().activeNote, null)
})

test('Unix paths containing backslashes remain distinct from slash-separated paths on delete', async () => {
  const saved: Array<{ path: string; content: string }> = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, 'initial'),
    saveFile: async (path, content) => {
      saved.push({ path, content })
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('/notes/a\\b.md')
  controller.onEditorChange('unsaved edits on backslash file')

  // Deleting /notes/a/b.md must NOT affect active /notes/a\b.md or its unsaved edits.
  const deleted = await controller.deleteNote('/notes/a/b.md')
  assert.equal(deleted, true)
  assert.equal(controller.getState().activeNote?.path, '/notes/a\\b.md')
  assert.equal(controller.getState().editorContent, 'unsaved edits on backslash file')
  assert.equal(controller.getState().saveState, 'dirty')

  const ok = await controller.flushSave()
  assert.equal(ok, true)
  assert.deepEqual(saved, [{ path: '/notes/a\\b.md', content: 'unsaved edits on backslash file' }])
})

test('reloadFromDisk automatically reloads clean active note when modified externally', async () => {
  let diskContent = '# Initial\nHello'
  let diskTags = ['v1']
  let diskModTime = 100
  const reloadedDocs: NoteDoc[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => ({
      ...makeDoc(p, diskContent),
      tags: diskTags,
      modTime: diskModTime,
    }),
    saveFile: async () => {},
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onExternalReload: (doc) => reloadedDocs.push(doc),
  })

  await controller.openNote('note.md')
  assert.equal(controller.getState().editorContent, '# Initial\nHello')
  assert.equal(controller.getState().saveState, 'saved')

  // External app updates file on disk
  diskContent = '# Updated\nFrom another editor #v2'
  diskTags = ['v2']
  diskModTime = 200

  const result = await controller.reloadFromDisk()
  assert.equal(result, 'reloaded')
  assert.equal(controller.getState().editorContent, '# Updated\nFrom another editor #v2')
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.getState().externalConflict, false)
  assert.deepEqual(controller.getState().activeNote?.tags, ['v2'])
  assert.equal(reloadedDocs.length, 1)
})

test('reloadFromDisk ignores delayed fs event from own save while user keeps typing', async () => {
  let diskContent = 'v0'
  const saved: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, diskContent),
    saveFile: async (_path, content) => {
      diskContent = content
      saved.push(content)
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('v1')
  assert.equal(await controller.flushSave(), true)
  assert.equal(diskContent, 'v1')

  // User continues typing before fsnotify's debounced event for v1 arrives
  controller.onEditorChange('v2')
  assert.equal(controller.getState().saveState, 'dirty')

  // Delayed fs event sees diskContent === 'v1' (our own last save), NOT an external edit
  const result = await controller.reloadFromDisk()
  assert.equal(result, 'unchanged')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().editorContent, 'v2')
  assert.equal(controller.getState().saveState, 'dirty')

  assert.equal(await controller.flushSave(), true)
  assert.deepEqual(saved, ['v1', 'v2'])
})

test('reloadFromDisk detects conflict when dirty and supports reload or keepLocalChanges', async () => {
  let diskContent = 'initial'
  const saved: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 25,
    readFile: async (p) => makeDoc(p, diskContent),
    saveFile: async (_path, content) => {
      diskContent = content
      saved.push(content)
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local unsaved edit')
  assert.equal(controller.getState().saveState, 'dirty')

  // External app changes disk before autosave fires
  diskContent = 'external edit from other app'
  const res = await controller.reloadFromDisk()
  assert.equal(res, 'conflict')
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().editorContent, 'local unsaved edit')

  // Autosave must stay suppressed while conflict is unresolved (even if user types more)
  controller.onEditorChange('local unsaved edit + more')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(saved.length, 0)
  assert.equal(diskContent, 'external edit from other app')

  // Option A: Keep local changes writes to disk and clears conflict
  assert.equal(await controller.keepLocalChanges(), true)
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(diskContent, 'local unsaved edit + more')

  // Trigger another conflict and resolve via Option B: force reload from disk
  controller.onEditorChange('discardable local edit')
  diskContent = 'authoritative disk version'
  assert.equal(await controller.reloadFromDisk(), 'conflict')
  assert.equal(controller.getState().externalConflict, true)

  assert.equal(await controller.reloadFromDisk({ force: true }), 'reloaded')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.getState().editorContent, 'authoritative disk version')
})

test('reloadFromDisk defers check while save is in flight and reloads external change right after', async () => {
  let diskContent = 'v0'
  const saveGate = deferred<void>()
  const reloaded: string[] = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, diskContent),
    saveFile: async (_path, content) => {
      diskContent = content
      await saveGate.promise
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onExternalReload: (doc) => reloaded.push(doc.content),
  })

  await controller.openNote('note.md')
  controller.onEditorChange('v1')
  const savePromise = controller.flushSave()

  // External change arrives while save RPC is still in flight
  diskContent = 'external v2'
  assert.equal(await controller.reloadFromDisk(), 'skipped')

  // Finish save -> deferred reload runs automatically and picks up 'external v2'
  saveGate.resolve()
  await savePromise
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(controller.getState().editorContent, 'external v2')
  assert.equal(controller.getState().saveState, 'saved')
  assert.deepEqual(reloaded, ['external v2'])
})

test('reloadFromDisk discards stale read if active note switched while readFile was in flight', async () => {
  const readAGate = deferred<NoteDoc>()
  let readACount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === 'a.md') {
        readACount++
        if (readACount === 2) return readAGate.promise
        return makeDoc('a.md', 'a initial')
      }
      return makeDoc('b.md', 'b initial')
    },
    saveFile: async () => {},
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('a.md')
  const reloadPromise = controller.reloadFromDisk()

  // Switch to b.md while reload of a.md is still in flight
  await controller.openNote('b.md')
  readAGate.resolve(makeDoc('a.md', 'a external update'))

  assert.equal(await reloadPromise, 'skipped')
  assert.equal(controller.getState().activeNote?.path, 'b.md')
  assert.equal(controller.getState().editorContent, 'b initial')
})

test('ordinary flushSave and note switching are blocked while external conflict is unresolved', async () => {
  let diskA = 'initial a'
  const saved: Array<{ path: string; content: string; force?: boolean }> = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, p === 'a.md' ? diskA : 'initial b'),
    saveFile: async (path, content, options) => {
      saved.push({ path, content, force: options?.force })
      if (path === 'a.md') diskA = content
      return { saved: true }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('a.md')
  controller.onEditorChange('local edit a')

  diskA = 'external edit a'
  assert.equal(await controller.reloadFromDisk(), 'conflict')
  assert.equal(controller.getState().externalConflict, true)

  // Ordinary flushSave must return false without writing to disk or clearing conflict.
  assert.equal(await controller.flushSave(), false)
  assert.equal(saved.length, 0)
  assert.equal(diskA, 'external edit a')
  assert.equal(controller.getState().externalConflict, true)

  // Switching to another note must also be blocked without overwriting external disk changes.
  await controller.openNote('b.md')
  assert.equal(saved.length, 0)
  assert.equal(diskA, 'external edit a')
  assert.equal(controller.getState().activeNote?.path, 'a.md')
  assert.equal(controller.getState().externalConflict, true)

  // Explicit Keep My Changes overwrites disk with force: true and clears conflict.
  assert.equal(await controller.keepLocalChanges(), true)
  assert.deepEqual(saved, [{ path: 'a.md', content: 'local edit a', force: true }])
  assert.equal(diskA, 'local edit a')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().saveState, 'saved')
})

test('write-boundary conflict during autosave surfaces conflict without overwriting external edits', async () => {
  let diskContent = 'v0'
  let diskHash = 'hash-v0'

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 20,
    readFile: async (p) => ({
      ...makeDoc(p, diskContent),
      contentHash: diskHash,
    }),
    saveFile: async (_path, content, options) => {
      if (!options?.force && options?.expectedHash && options.expectedHash !== diskHash) {
        return { saved: false, conflict: true, contentHash: diskHash }
      }
      diskContent = content
      diskHash = `hash-${content}`
      return { saved: true, contentHash: diskHash }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local autosave draft')

  // External app writes before autosave fires and before watcher notifies frontend.
  diskContent = 'external update before watcher'
  diskHash = 'hash-external'

  // Wait for autosave to fire.
  await new Promise((r) => setTimeout(r, 45))

  assert.equal(diskContent, 'external update before watcher')
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().saveState, 'dirty')
  assert.equal(controller.getState().editorContent, 'local autosave draft')

  // Explicit reload discards local draft and loads external version cleanly.
  assert.equal(await controller.reloadFromDisk({ force: true }), 'reloaded')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.getState().editorContent, 'external update before watcher')
})

test('late pre-save reloadFromDisk snapshot cannot replace newer saved editor content', async () => {
  let diskContent = 'v0'
  const lateReadGate = deferred<NoteDoc>()
  let readCount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      readCount++
      if (readCount === 2) return lateReadGate.promise
      return makeDoc(p, diskContent)
    },
    saveFile: async (_path, content) => {
      diskContent = content
      return { saved: true }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  assert.equal(controller.getState().editorContent, 'v0')

  // Start a disk reload read that hangs before a local save.
  const lateReload = controller.reloadFromDisk()

  // User edits and completes a local save while the pre-save read is still in flight.
  controller.onEditorChange('v1 newer saved text')
  assert.equal(await controller.flushSave(), true)
  assert.equal(diskContent, 'v1 newer saved text')
  assert.equal(controller.getState().saveState, 'saved')

  // Pre-save disk snapshot resolves late -> must be discarded.
  lateReadGate.resolve(makeDoc('note.md', 'v0'))
  assert.equal(await lateReload, 'skipped')
  assert.equal(controller.getState().editorContent, 'v1 newer saved text')
  assert.equal(controller.getState().saveState, 'saved')
})

test('keepLocalChanges consumes force override after first write so follow-up edits check returned hash', async () => {
  let diskContent = 'v0'
  let diskHash = 'hash-v0'
  const firstSaveGate = deferred<void>()
  const calls: Array<{ content: string; expectedHash?: string; force?: boolean }> = []

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => ({ ...makeDoc(p, diskContent), contentHash: diskHash }),
    saveFile: async (_path, content, options) => {
      calls.push({ content, expectedHash: options?.expectedHash, force: options?.force })
      if (calls.length === 1) {
        diskContent = content
        diskHash = 'hash-first'
        await firstSaveGate.promise
        return { saved: true, contentHash: 'hash-first' }
      }
      if (!options?.force && options?.expectedHash && options.expectedHash !== diskHash) {
        return { saved: false, conflict: true, contentHash: diskHash }
      }
      diskContent = content
      diskHash = `hash-${content}`
      return { saved: true, contentHash: diskHash }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local 1')

  // External change creates conflict
  diskContent = 'external 1'
  diskHash = 'hash-ext-1'
  assert.equal(await controller.reloadFromDisk(), 'conflict')
  assert.equal(controller.getState().externalConflict, true)

  // User clicks Keep My Changes (first write starts with force: true)
  const keepPromise = controller.keepLocalChanges()

  // While first write is in flight, user types another edit AND another app writes after first write
  controller.onEditorChange('local 2')
  diskContent = 'external 2 intervening'
  diskHash = 'hash-ext-2'

  firstSaveGate.resolve()
  const ok = await keepPromise

  // First write was forced; second write must NOT be forced and must check 'hash-first' -> conflict!
  assert.equal(ok, false)
  assert.deepEqual(calls, [
    { content: 'local 1', expectedHash: undefined, force: true },
    { content: 'local 2', expectedHash: 'hash-first', force: false },
  ])
  assert.equal(diskContent, 'external 2 intervening')
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().editorContent, 'local 2')
})

test('background reloadFromDisk cannot cancel an in-flight explicit forced reload', async () => {
  let diskContent = 'initial'
  const forcedReadGate = deferred<NoteDoc>()
  let readCount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      readCount++
      if (readCount === 3) return forcedReadGate.promise
      return makeDoc(p, diskContent)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local unsaved')

  // Trigger conflict (readCount === 2)
  diskContent = 'external update'
  assert.equal(await controller.reloadFromDisk(), 'conflict')
  assert.equal(controller.getState().externalConflict, true)

  // User clicks Reload from Disk (readCount === 3, deferred)
  const forcedReload = controller.reloadFromDisk({ force: true })

  // Background fs/focus check arrives while forced reload is still in flight -> must be skipped
  assert.equal(await controller.reloadFromDisk(), 'skipped')
  assert.equal(readCount, 3)

  // Forced reload completes cleanly and clears the conflict banner
  forcedReadGate.resolve(makeDoc('note.md', 'external update'))
  assert.equal(await forcedReload, 'reloaded')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.getState().editorContent, 'external update')
})

test('background reload queued during forced reload runs immediately after and picks up newer disk write', async () => {
  let diskContent = 'initial'
  const forcedReadGate = deferred<NoteDoc>()
  let readCount = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      readCount++
      if (readCount === 3) return forcedReadGate.promise
      return makeDoc(p, diskContent)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local unsaved')

  // Trigger conflict (readCount === 2)
  diskContent = 'external v1'
  assert.equal(await controller.reloadFromDisk(), 'conflict')

  // User clicks Reload from Disk (readCount === 3, captures snapshot 'external v1')
  const forcedReload = controller.reloadFromDisk({ force: true })

  // Another app writes 'external v2' while forced reload is still in flight and triggers watcher
  diskContent = 'external v2'
  assert.equal(await controller.reloadFromDisk(), 'skipped')

  // Forced reload finishes with 'external v1' -> queued background check runs and loads 'external v2'
  forcedReadGate.resolve(makeDoc('note.md', 'external v1'))
  assert.equal(await forcedReload, 'reloaded')
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(controller.getState().editorContent, 'external v2')
  assert.equal(controller.getState().saveState, 'saved')
  assert.equal(controller.getState().externalConflict, false)
})

test('external deletion sets externalDeleted and acceptExternalDeletion closes the note and unblocks navigation', async () => {
  let exists = true
  let mutateCalls = 0

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === 'deleted.md' && !exists) {
        throw new Error('open deleted.md: The system cannot find the file specified.')
      }
      return makeDoc(p, `content of ${p}`)
    },
    saveFile: async (path, _content, options) => {
      if (path === 'deleted.md' && !exists && !options?.force) {
        return { saved: false, conflict: true, missing: true }
      }
      exists = true
      return { saved: true }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onAfterMutate: async () => {
      mutateCalls++
    },
  })

  await controller.openNote('deleted.md')
  controller.onEditorChange('unsaved edit')

  // File is deleted externally and checked save detects it
  exists = false
  assert.equal(await controller.flushSave(), false)
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().externalDeleted, true)

  // Switching notes is blocked while unresolved
  await controller.openNote('other.md')
  assert.equal(controller.getState().activeNote?.path, 'deleted.md')

  // Accepting deletion closes the note, clears conflict flags, refreshes sidebar, and allows opening another note
  await controller.acceptExternalDeletion()
  assert.equal(controller.getState().activeNote, null)
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().externalDeleted, false)
  assert.equal(mutateCalls, 1)

  await controller.openNote('other.md')
  assert.equal(controller.getState().activeNote?.path, 'other.md')
})

test('recreateDeletedFile uses createOnly and switches to modified-file conflict if file reappeared', async () => {
  let exists = true
  let diskContent = 'initial'
  let diskHash = 'hash-initial'

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (!exists) throw new Error('ENOENT: no such file')
      return { ...makeDoc(p, diskContent), contentHash: diskHash }
    },
    saveFile: async (_path, content, options) => {
      if (options?.createOnly) {
        if (exists) {
          return { saved: false, conflict: true, missing: false, contentHash: diskHash }
        }
        exists = true
        diskContent = content
        diskHash = `hash-${content}`
        return { saved: true, contentHash: diskHash }
      }
      if (!options?.force && (!exists || (options?.expectedHash && options.expectedHash !== diskHash))) {
        return { saved: false, conflict: true, missing: !exists, contentHash: exists ? diskHash : '' }
      }
      exists = true
      diskContent = content
      diskHash = `hash-${content}`
      return { saved: true, contentHash: diskHash }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local draft')

  // File is deleted externally
  exists = false
  assert.equal(await controller.flushSave(), false)
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().externalDeleted, true)

  // File reappears with different content before user clicks Recreate File
  exists = true
  diskContent = 'restored different content'
  diskHash = 'hash-restored'

  // Recreate File must NOT overwrite the restored file; it transitions to modified-file conflict
  assert.equal(await controller.recreateDeletedFile(), false)
  assert.equal(diskContent, 'restored different content')
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().externalDeleted, false)
})

test('restoring original file bytes clears deletion conflict and resumes checked autosave', async () => {
  let exists = true
  let diskContent = 'initial'
  let diskHash = 'hash-initial'

  const controller = new NoteLifecycleController({
    autosaveDelayMs: 25,
    readFile: async (p) => {
      if (!exists) throw new Error('ENOENT: no such file')
      return { ...makeDoc(p, diskContent), contentHash: diskHash }
    },
    saveFile: async (_path, content, options) => {
      if (!options?.force && (!exists || (options?.expectedHash && options.expectedHash !== diskHash))) {
        return { saved: false, conflict: true, missing: !exists, contentHash: exists ? diskHash : '' }
      }
      exists = true
      diskContent = content
      diskHash = `hash-${content}`
      return { saved: true, contentHash: diskHash }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await controller.openNote('note.md')
  controller.onEditorChange('local unsaved draft')

  // File is deleted externally -> deletion conflict
  exists = false
  assert.equal(await controller.flushSave(), false)
  assert.equal(controller.getState().externalConflict, true)
  assert.equal(controller.getState().externalDeleted, true)

  // Original file bytes are restored on disk
  exists = true
  diskContent = 'initial'
  diskHash = 'hash-initial'

  // Reload detects original bytes returned -> clears conflict and resumes checked autosave
  assert.equal(await controller.reloadFromDisk(), 'unchanged')
  assert.equal(controller.getState().externalConflict, false)
  assert.equal(controller.getState().externalDeleted, false)

  await new Promise((r) => setTimeout(r, 50))
  assert.equal(diskContent, 'local unsaved draft')
  assert.equal(controller.getState().saveState, 'saved')
})
