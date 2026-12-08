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
