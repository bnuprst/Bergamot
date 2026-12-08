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
