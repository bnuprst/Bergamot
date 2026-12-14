import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TAB_SESSION_STORAGE_KEY,
  TabManager,
} from '../src/tabManager.ts'
import type { NoteDoc } from '../src/noteLifecycle.ts'
import type { StorageLike } from '../src/treeState.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
  }
}

function makeDoc(path: string, content: string, hash?: string): NoteDoc {
  return {
    path,
    name: path.split('/').pop() ?? path,
    title: path.split('/').pop() ?? path,
    content,
    tags: [],
    wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
    modTime: 0,
    contentHash: hash ?? `hash:${content}`,
  }
}

test('opening the same document twice activates existing tab without duplicates', async () => {
  const manager = new TabManager({
    readFile: async (p) => makeDoc(p, `content of ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = await manager.openTab('/ws/a.md')
  const idB = await manager.openTab('/ws/b.md')
  assert.equal(manager.getState().tabs.length, 2)
  assert.equal(manager.getState().activeTabId, idB)

  // Re-opening a.md activates existing tab instead of creating a third tab
  const idA2 = await manager.openTab('/ws/a.md')
  assert.equal(idA2, idA)
  assert.equal(manager.getState().tabs.length, 2)
  assert.equal(manager.getState().activeTabId, idA)
})

test('concurrent openTab calls for the same path deduplicate into a single tab', async () => {
  const gate = deferred<NoteDoc>()
  let reads = 0
  const manager = new TabManager({
    readFile: async () => {
      reads++
      return gate.promise
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const p1 = manager.openTab('/ws/a.md')
  const p2 = manager.openTab('/ws/a.md')
  gate.resolve(makeDoc('/ws/a.md', 'hello'))
  const [id1, id2] = await Promise.all([p1, p2])

  assert.equal(reads, 1)
  assert.equal(id1, id2)
  assert.equal(manager.getState().tabs.length, 1)
})

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('background documents autosave independently after switching tabs', async () => {
  const saved: Array<{ path: string; content: string }> = []
  const manager = new TabManager({
    autosaveDelayMs: 25,
    readFile: async (p) => makeDoc(p, `initial ${p}`),
    saveFile: async (path, content) => {
      saved.push({ path, content })
      return { saved: true, contentHash: `hash:${content}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = await manager.openTab('/ws/a.md')
  const idB = await manager.openTab('/ws/b.md')
  assert.ok(idA && idB)

  // Edit a.md, then immediately switch to b.md and edit b.md
  manager.activateTab(idA)
  manager.onEditorChange('edited a')
  manager.activateTab(idB)
  manager.onEditorChange('edited b')

  assert.equal(manager.getState().tabs[0].saveState, 'dirty')
  assert.equal(manager.getState().tabs[1].saveState, 'dirty')

  // Wait deterministically for both independent autosave timers to complete
  await waitFor(
    () =>
      saved.length === 2 &&
      manager.getState().tabs.every((t) => t.saveState === 'saved')
  )

  assert.deepEqual(
    saved.sort((x, y) => x.path.localeCompare(y.path)),
    [
      { path: '/ws/a.md', content: 'edited a' },
      { path: '/ws/b.md', content: 'edited b' },
    ]
  )
  assert.equal(manager.getState().tabs[0].saveState, 'saved')
  assert.equal(manager.getState().tabs[1].saveState, 'saved')
})

test('closing a tab flushes pending edits, activates adjacent tab, and prevents silent close on save failure', async () => {
  let failSaveFor = ''
  const saved: Array<{ path: string; content: string }> = []
  const closedTabs: string[] = []

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, `initial ${p}`),
    saveFile: async (path, content) => {
      if (path === failSaveFor) {
        throw new Error('disk full')
      }
      saved.push({ path, content })
      return { saved: true, contentHash: `hash:${content}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onTabClosed: (id) => closedTabs.push(id),
  })

  const idA = (await manager.openTab('/ws/a.md'))!
  const idB = (await manager.openTab('/ws/b.md'))!
  const idC = (await manager.openTab('/ws/c.md'))!

  // Edit b.md, switch to c.md, fail save for b.md, try to close b.md
  manager.activateTab(idB)
  manager.onEditorChange('unsaved b')
  manager.activateTab(idC)
  failSaveFor = '/ws/b.md'

  const blocked = await manager.closeTab(idB)
  assert.equal(blocked, false)
  assert.equal(manager.getState().tabs.length, 3)
  assert.equal(manager.getState().activeTabId, idB) // brought to front

  // Now allow save and close b.md -> flushes and activates adjacent c.md
  failSaveFor = ''
  const closedB = await manager.closeTab(idB)
  assert.equal(closedB, true)
  assert.deepEqual(saved, [{ path: '/ws/b.md', content: 'unsaved b' }])
  assert.equal(manager.getState().activeTabId, idC)
  assert.deepEqual(closedTabs, [idB])

  // Close c.md -> activates previous a.md; close a.md -> empty editor
  assert.equal(await manager.closeTab(idC), true)
  assert.equal(manager.getState().activeTabId, idA)
  assert.equal(await manager.closeTab(idA), true)
  assert.equal(manager.getState().activeTabId, null)
  assert.equal(manager.getState().tabs.length, 0)
})

test('external modifications and deletions are handled independently per tab', async () => {
  const disk = new Map<string, string>([
    ['/ws/a.md', 'v1 a'],
    ['/ws/b.md', 'v1 b'],
    ['/ws/c.md', 'v1 c'],
  ])
  const reloaded: Array<{ id: string; isActive: boolean }> = []

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      const content = disk.get(p)
      if (content === undefined) throw new Error('ENOENT: no such file')
      return makeDoc(p, content)
    },
    saveFile: async (path, content) => {
      disk.set(path, content)
      return { saved: true, contentHash: `hash:${content}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onExternalReload: (id, _note, isActive) => reloaded.push({ id, isActive }),
  })

  const idA = (await manager.openTab('/ws/a.md'))!
  const idB = (await manager.openTab('/ws/b.md'))!
  const idC = (await manager.openTab('/ws/c.md'))!
  assert.equal(manager.getState().activeTabId, idC)

  // Make b.md dirty; leave a.md and c.md clean
  manager.activateTab(idB)
  manager.onEditorChange('local edit b')
  manager.activateTab(idC)

  // Externally modify a.md (clean) and b.md (dirty), and delete c.md
  disk.set('/ws/a.md', 'v2 a from disk')
  disk.set('/ws/b.md', 'v2 b from disk')
  disk.delete('/ws/c.md')

  await manager.reloadAllFromDisk()

  const tabs = manager.getState().tabs
  const tabA = tabs.find((t) => t.id === idA)!
  const tabB = tabs.find((t) => t.id === idB)!
  const tabC = tabs.find((t) => t.id === idC)!

  assert.equal(tabA.editorContent, 'v2 a from disk')
  assert.equal(tabA.externalConflict, false)
  assert.equal(tabB.editorContent, 'local edit b')
  assert.equal(tabB.externalConflict, true)
  assert.equal(tabB.externalDeleted, false)
  assert.equal(tabC.externalConflict, true)
  assert.equal(tabC.externalDeleted, true)
  assert.deepEqual(reloaded, [{ id: idA, isActive: false }])

  // Accept external deletion on c.md -> closes c.md only
  await manager.acceptExternalDeletion(idC)
  assert.equal(manager.getState().tabs.length, 2)
  assert.equal(manager.getState().tabs.some((t) => t.id === idC), false)
})

test('renaming updates tab in place, deleting closes tab, and closeScope closes only affected tabs', async () => {
  const storage = createMemoryStorage()
  const manager = new TabManager({
    storage,
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, `content ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => `/ws1/${next}`,
    deleteFile: async () => {},
  })

  const id1 = (await manager.openTab('/ws1/a.md'))!
  const id2 = (await manager.openTab('/ws1/b.md'))!
  const id3 = (await manager.openTab('/ws2/c.md'))!

  // Rename a.md -> renamed.md keeps same tab id and position
  const renamed = await manager.renameNote('/ws1/a.md', 'renamed.md')
  assert.equal(renamed, true)
  assert.equal(manager.getState().tabs[0].id, id1)
  assert.equal(manager.getState().tabs[0].note.path, '/ws1/renamed.md')

  // Delete b.md removes its tab
  const deleted = await manager.deleteNote('/ws1/b.md')
  assert.equal(deleted, true)
  assert.deepEqual(
    manager.getState().tabs.map((t) => t.id),
    [id1, id3]
  )

  // Close workspace ws1 -> closes /ws1/renamed.md, retains /ws2/c.md
  const closed = await manager.closeScope(
    (p) => p.startsWith('/ws1/'),
    async () => {}
  )
  assert.equal(closed, true)
  assert.deepEqual(
    manager.getState().tabs.map((t) => t.note.path),
    ['/ws2/c.md']
  )
  assert.equal(manager.getState().activeTabId, id3)
})

test('session persistence restores tab order, active tab, skips missing files, and opens startup argument', async () => {
  const storage = createMemoryStorage()
  const existing = new Set(['/ws/one.md', '/ws/two.md', '/ws/three.md', '/ws/arg.md'])

  const m1 = new TabManager({
    storage,
    readFile: async (p) => {
      if (!existing.has(p)) throw new Error('ENOENT')
      return makeDoc(p, `body of ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await m1.openTabs(['/ws/one.md', '/ws/two.md', '/ws/three.md'])
  m1.activateTabByIndex(2) // two.md active

  // Verify localStorage stores only paths, order, and activePath (no content)
  const raw = storage.getItem(TAB_SESSION_STORAGE_KEY)
  assert.ok(raw)
  assert.equal(raw.includes('body of'), false)

  // Delete three.md before restart
  existing.delete('/ws/three.md')

  const errors: string[] = []
  const m2 = new TabManager({
    storage,
    readFile: async (p) => {
      if (!existing.has(p)) throw new Error('ENOENT')
      return makeDoc(p, `body of ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onError: (msg) => errors.push(msg),
  })

  await m2.restoreSession('/ws/arg.md')
  assert.equal(errors.length, 0)
  assert.deepEqual(
    m2.getState().tabs.map((t) => t.note.path),
    ['/ws/one.md', '/ws/two.md', '/ws/arg.md']
  )
  assert.equal(m2.getState().activeTab?.note.path, '/ws/arg.md')

  // Tab cycling shortcuts
  assert.equal(m2.activateNextTab(), true)
  assert.equal(m2.getState().activeTab?.note.path, '/ws/one.md')
  assert.equal(m2.activatePrevTab(), true)
  assert.equal(m2.getState().activeTab?.note.path, '/ws/arg.md')
})

test('restoreSession opens all multiple startup file arguments in order and activates the first', async () => {
  const storage = createMemoryStorage()
  const existing = new Set(['/ws/saved.md', '/ws/cli1.md', '/ws/cli2.md'])

  const m1 = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `body of ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })
  await m1.openTab('/ws/saved.md')

  const m2 = new TabManager({
    storage,
    readFile: async (p) => {
      if (!existing.has(p)) throw new Error('ENOENT')
      return makeDoc(p, `body of ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  await m2.restoreSession(['/ws/cli1.md', '/ws/cli2.md'])
  assert.deepEqual(
    m2.getState().tabs.map((t) => t.note.path),
    ['/ws/saved.md', '/ws/cli1.md', '/ws/cli2.md']
  )
  assert.equal(m2.getState().activeTab?.note.path, '/ws/cli1.md')
})

test('flushAllSaves flushes all dirty tabs and returns false if any tab fails to save', async () => {
  const saved: string[] = []
  let failPath = '/ws/b.md'

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, `v0 ${p}`),
    saveFile: async (p) => {
      if (p === failPath) throw new Error('write error')
      saved.push(p)
      return { saved: true }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = (await manager.openTab('/ws/a.md'))!
  const idB = (await manager.openTab('/ws/b.md'))!
  manager.activateTab(idA)
  manager.onEditorChange('dirty a')
  manager.activateTab(idB)
  manager.onEditorChange('dirty b')
  manager.activateTab(idA)

  const ok1 = await manager.flushAllSaves()
  assert.equal(ok1, false)
  assert.deepEqual(saved, ['/ws/a.md'])
  assert.equal(manager.getState().activeTabId, idB) // focuses failing tab

  failPath = ''
  const ok2 = await manager.flushAllSaves()
  assert.equal(ok2, true)
  assert.deepEqual(saved, ['/ws/a.md', '/ws/b.md'])
})

test('flushAllSaves loops until edits made to another tab during shutdown save are also flushed', async () => {
  const saveBGate = deferred<void>()
  const saved: Array<{ path: string; content: string }> = []

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, `v0 ${p}`),
    saveFile: async (path, content) => {
      if (path === '/ws/b.md') {
        await saveBGate.promise
      }
      saved.push({ path, content })
      return { saved: true, contentHash: `hash:${content}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = (await manager.openTab('/ws/a.md'))!
  const idB = (await manager.openTab('/ws/b.md'))!

  // Tab A is clean, Tab B has pending edits
  manager.activateTab(idB)
  manager.onEditorChange('dirty b')

  // Start shutdown flush -> awaits Tab B's save
  const shutdownPromise = manager.flushAllSaves()

  // While Tab B is saving, user edits Tab A
  manager.activateTab(idA)
  manager.onEditorChange('late edit to a during shutdown')

  // Finish Tab B's save -> flushAllSaves must detect Tab A is now dirty and flush it too
  saveBGate.resolve()
  const ok = await shutdownPromise

  assert.equal(ok, true)
  assert.deepEqual(saved, [
    { path: '/ws/b.md', content: 'dirty b' },
    { path: '/ws/a.md', content: 'late edit to a during shutdown' },
  ])
  assert.equal(manager.hasPendingSave(), false)
})

test('forced reload rejects stale disk read if user continues typing while readFile is in flight', async () => {
  const reloadGate = deferred<NoteDoc>()
  let reads = 0

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      reads++
      if (reads === 1) return makeDoc(p, 'initial', 'h0')
      return reloadGate.promise
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const id = (await manager.openTab('/ws/a.md'))!
  manager.onEditorChange('local draft 1')

  // User clicks Reload from Disk (async readFile in flight)
  const reloadPromise = manager.reloadFromDisk(id, { force: true })

  // User continues typing while disk read is in flight
  manager.onEditorChange('local draft 1 + newer typing')

  // Disk read resolves -> must be skipped so newer typing is NOT overwritten
  reloadGate.resolve(makeDoc('/ws/a.md', 'older disk version', 'h1'))
  const result = await reloadPromise

  assert.equal(result, 'skipped')
  assert.equal(manager.getState().activeTab?.editorContent, 'local draft 1 + newer typing')
  assert.equal(manager.getState().activeTab?.saveState, 'dirty')
})

test('slow asynchronous openTab does not steal focus from a faster or more recently activated tab', async () => {
  const slowGate = deferred<NoteDoc>()

  const manager = new TabManager({
    readFile: async (p) => {
      if (p === '/ws/slow.md') return slowGate.promise
      return makeDoc(p, `content ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  // Start opening slow.md, then immediately open fast.md
  const slowOpen = manager.openTab('/ws/slow.md')
  const idFast = (await manager.openTab('/ws/fast.md'))!
  assert.equal(manager.getState().activeTabId, idFast)

  // Now slow.md finishes loading -> both tabs open, fast.md stays active
  slowGate.resolve(makeDoc('/ws/slow.md', 'slow content'))
  const idSlow = (await slowOpen)!

  assert.equal(manager.getState().tabs.length, 2)
  assert.ok(manager.getState().tabs.some((t) => t.id === idSlow))
  assert.equal(manager.getState().activeTabId, idFast)
})

test('forced reload rejects edits typed while awaiting a failing in-flight save', async () => {
  const saveGate = deferred<void>()
  let reads = 0

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => {
      reads++
      if (reads === 1) return makeDoc(p, 'initial', 'h0')
      return makeDoc(p, 'external disk content', 'h1')
    },
    saveFile: async () => {
      await saveGate.promise
      throw new Error('save failed')
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const id = (await manager.openTab('/ws/a.md'))!
  manager.onEditorChange('local edit before conflict')

  // Trigger external modification conflict
  await manager.reloadFromDisk(id)
  assert.equal(manager.getState().activeTab?.externalConflict, true)

  // User selects Keep My Changes (in-flight save starts)
  const keepPromise = manager.keepLocalChanges(id)

  // User then clicks Reload from Disk (awaits in-flight save first) and continues typing
  const reloadPromise = manager.reloadFromDisk(id, { force: true })
  manager.onEditorChange('newly typed content during failing save')

  // In-flight save fails -> reload must NOT overwrite the newly typed content
  saveGate.resolve()
  assert.equal(await keepPromise, false)
  assert.equal(await reloadPromise, 'skipped')
  assert.equal(
    manager.getState().activeTab?.editorContent,
    'newly typed content during failing save'
  )
  assert.equal(manager.getState().activeTab?.saveState, 'dirty')
})

test('flushAllSaves attempts all remaining dirty tabs even when the first tab fails to save', async () => {
  const saved: string[] = []

  const manager = new TabManager({
    autosaveDelayMs: 500,
    readFile: async (p) => makeDoc(p, `v0 ${p}`),
    saveFile: async (p) => {
      if (p === '/ws/a.md') throw new Error('disk error on a')
      saved.push(p)
      return { saved: true, contentHash: `hash:${p}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = (await manager.openTab('/ws/a.md'))!
  const idB = (await manager.openTab('/ws/b.md'))!
  const idC = (await manager.openTab('/ws/c.md'))!

  manager.activateTab(idA)
  manager.onEditorChange('dirty a')
  manager.activateTab(idB)
  manager.onEditorChange('dirty b')
  manager.activateTab(idC)
  manager.onEditorChange('dirty c')

  const ok = await manager.flushAllSaves()
  assert.equal(ok, false)
  assert.deepEqual(saved, ['/ws/b.md', '/ws/c.md'])
  assert.equal(manager.hasPendingSave(idA), true)
  assert.equal(manager.hasPendingSave(idB), false)
  assert.equal(manager.hasPendingSave(idC), false)
})

test('openTabs batch does not steal focus from a newer user tab selection', async () => {
  const batchGate = deferred<NoteDoc>()

  const manager = new TabManager({
    readFile: async (p) => {
      if (p === '/ws/batch2.md') return batchGate.promise
      return makeDoc(p, `content ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idExisting = (await manager.openTab('/ws/existing.md'))!
  assert.equal(manager.getState().activeTabId, idExisting)

  // Start opening a batch of two files (second file is slow)
  const batchPromise = manager.openTabs(['/ws/batch1.md', '/ws/batch2.md'])

  // Wait a microtask so batch1 opens, then user opens/activates another tab
  await new Promise((r) => setTimeout(r, 10))
  const idUserPick = (await manager.openTab('/ws/user-pick.md'))!
  assert.equal(manager.getState().activeTabId, idUserPick)

  // Finish slow batch2 -> all tabs open, but user-pick remains active
  batchGate.resolve(makeDoc('/ws/batch2.md', 'batch2 content'))
  await batchPromise

  assert.equal(manager.getState().tabs.length, 4)
  assert.equal(manager.getState().activeTabId, idUserPick)
})

test('restoreSession synchronizes visible active tab before slow or failing startup files and saves edits to the visible document', async () => {
  const storage = createMemoryStorage()
  const startupGate = deferred<NoteDoc>()
  const saved: Array<{ path: string; content: string }> = []
  let visibleState = {
    activeTabId: null as string | null,
    activePath: null as string | null,
    editorContent: '',
  }

  // Persist session with A and B, where B is active
  const m1 = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `initial ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })
  await m1.openTab('/ws/a.md')
  await m1.openTab('/ws/b.md')
  assert.equal(m1.getState().activeTab?.note.path, '/ws/b.md')

  // Restart with a slow startup file that will eventually fail
  const m2 = new TabManager({
    storage,
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === '/ws/startup.md') return startupGate.promise
      return makeDoc(p, `initial ${p}`)
    },
    saveFile: async (path, content) => {
      saved.push({ path, content })
      return { saved: true, contentHash: `hash:${content}` }
    },
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onStateChange: (next) => {
      visibleState = {
        activeTabId: next.activeTabId,
        activePath: next.activeTab?.note.path ?? null,
        editorContent: next.activeTab?.editorContent ?? '',
      }
    },
  })

  const restorePromise = m2.restoreSession(['/ws/startup.md'])

  // Wait until restored tabs A and B have loaded and startup.md is still pending
  await waitFor(() => m2.getState().tabs.length === 2)

  // Visible UI state MUST already match internal activeTabId (B, not A)
  assert.equal(visibleState.activeTabId, m2.getState().activeTabId)
  assert.equal(visibleState.activePath, '/ws/b.md')
  assert.equal(visibleState.editorContent, 'initial /ws/b.md')

  // Typing into the visible editor (attributed to its docKey) saves to B, never A
  m2.onEditorChange('edited b during restore', visibleState.activeTabId!)
  assert.equal(await m2.flushAllSaves(), true)
  assert.deepEqual(saved, [{ path: '/ws/b.md', content: 'edited b during restore' }])

  // Startup file fails to load -> visible state stays synchronized on B
  startupGate.reject(new Error('ENOENT: startup file missing'))
  await restorePromise

  assert.equal(visibleState.activeTabId, m2.getState().activeTabId)
  assert.equal(visibleState.activePath, '/ws/b.md')
})

test('closeScope keeps detached tabs in retainedTabIds until backend close confirms success', async () => {
  const closeGate = deferred<void>()
  const closedEvents: string[] = []

  const manager = new TabManager({
    readFile: async (p) => makeDoc(p, `content ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onTabClosed: (id) => closedEvents.push(id),
  })

  const idA = (await manager.openTab('/ws1/a.md'))!
  const idB = (await manager.openTab('/ws2/b.md'))!

  // Failing closeScope: idA is detached during RPC, stays in retainedTabIds, and restores on error
  const failPromise = manager.closeScope(
    (p) => p.startsWith('/ws1/'),
    () => closeGate.promise
  )

  await waitFor(() => manager.getState().tabs.length === 1)
  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idB])
  assert.deepEqual(manager.getState().retainedTabIds, [idB, idA])
  assert.deepEqual(closedEvents, [])

  closeGate.reject(new Error('backend close failed'))
  assert.equal(await failPromise, false)
  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idA, idB])
  assert.deepEqual(manager.getState().retainedTabIds, [idA, idB])
  assert.deepEqual(closedEvents, [])

  // Succeeding closeScope: idA is evicted from retainedTabIds once backend confirms
  const ok = await manager.closeScope(
    (p) => p.startsWith('/ws1/'),
    async () => {}
  )
  assert.equal(ok, true)
  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idB])
  assert.deepEqual(manager.getState().retainedTabIds, [idB])
  assert.deepEqual(closedEvents, [idA])
})

test('editing a restored document prevents a slow startup file from interrupting typing', async () => {
  const storage = createMemoryStorage()
  const startupGate = deferred<NoteDoc>()

  const m1 = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `initial ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })
  await m1.openTab('/ws/a.md')
  await m1.openTab('/ws/b.md')

  const m2 = new TabManager({
    storage,
    autosaveDelayMs: 500,
    readFile: async (p) => {
      if (p === '/ws/startup.md') return startupGate.promise
      return makeDoc(p, `initial ${p}`)
    },
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const restorePromise = m2.restoreSession(['/ws/startup.md'])
  await waitFor(() => m2.getState().tabs.length === 2)

  // User starts typing in restored active tab B while startup.md is still loading
  const idB = m2.getState().activeTabId!
  assert.equal(m2.getState().activeTab?.note.path, '/ws/b.md')
  m2.onEditorChange('user is typing here', idB)

  // Startup file finishes loading -> opens in tab bar without stealing focus from B
  startupGate.resolve(makeDoc('/ws/startup.md', 'startup content'))
  await restorePromise

  assert.equal(m2.getState().tabs.length, 3)
  assert.equal(m2.getState().activeTabId, idB)
  assert.equal(m2.getState().activeTab?.note.path, '/ws/b.md')
  assert.equal(m2.getState().activeTab?.editorContent, 'user is typing here')
})

test('overlapping workspace closures keep independent rollback snapshots so failed second close restores its tabs', async () => {
  const storage = createMemoryStorage()
  const mutateAGate = deferred<void>()
  const closeBGate = deferred<void>()
  let mutateCalls = 0

  const manager = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `content ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
    onAfterMutate: async () => {
      mutateCalls++
      if (mutateCalls === 1) {
        await mutateAGate.promise
      }
    },
  })

  const idA = (await manager.openTab('/wsA/a.md'))!
  const idB = (await manager.openTab('/wsB/b.md'))!
  const idC = (await manager.openTab('/wsC/c.md'))!

  // Start closing wsA (performClose succeeds immediately, but onAfterMutate stays pending)
  const closeAPromise = manager.closeScope(
    (p) => p.startsWith('/wsA/'),
    async () => {}
  )
  await waitFor(() => mutateCalls === 1)

  // While wsA is still refreshing workspace data, start closing wsB
  const closeBPromise = manager.closeScope(
    (p) => p.startsWith('/wsB/'),
    () => closeBGate.promise
  )
  await waitFor(() => manager.getState().tabs.length === 1)
  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idC])
  assert.deepEqual(manager.getState().retainedTabIds, [idC, idB])

  // wsA finishes refreshing -> must NOT clear wsB's pending rollback snapshot
  mutateAGate.resolve()
  assert.equal(await closeAPromise, true)

  // wsB's backend close fails -> wsB's tab must be restored in the tab bar
  closeBGate.reject(new Error('failed to close wsB'))
  assert.equal(await closeBPromise, false)

  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idB, idC])
  assert.deepEqual(manager.getState().retainedTabIds, [idB, idC])
  assert.equal(manager.getState().tabs.some((t) => t.id === idA), false)

  const persisted = JSON.parse(storage.getItem(TAB_SESSION_STORAGE_KEY)!)
  assert.deepEqual(persisted.paths, ['/wsB/b.md', '/wsC/c.md'])
})

test('failed workspace close rollback respects newer user tab selection and persists restored tabs', async () => {
  const storage = createMemoryStorage()
  const closeGate = deferred<void>()

  const manager = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `content ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = (await manager.openTab('/wsA/a.md'))!
  const idB = (await manager.openTab('/wsB/b.md'))!
  const idC = (await manager.openTab('/wsC/c.md'))!
  manager.activateTab(idA)

  // Start closing wsA (pending)
  const closePromise = manager.closeScope(
    (p) => p.startsWith('/wsA/'),
    () => closeGate.promise
  )
  await waitFor(() => manager.getState().tabs.length === 2)

  // User switches to C while close is pending (persists [B, C])
  manager.activateTab(idC)
  assert.equal(manager.getState().activeTabId, idC)

  // Close fails -> A is restored, C stays active, and persisted storage includes A, B, C
  closeGate.reject(new Error('close failed'))
  assert.equal(await closePromise, false)

  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idA, idB, idC])
  assert.equal(manager.getState().activeTabId, idC)

  const persisted = JSON.parse(storage.getItem(TAB_SESSION_STORAGE_KEY)!)
  assert.deepEqual(persisted.paths, ['/wsA/a.md', '/wsB/b.md', '/wsC/c.md'])
  assert.equal(persisted.activePath, '/wsC/c.md')
})

test('failed workspace close activates a restored tab when all other tabs were closed while pending', async () => {
  const storage = createMemoryStorage()
  const closeGate = deferred<void>()

  const manager = new TabManager({
    storage,
    readFile: async (p) => makeDoc(p, `content ${p}`),
    saveFile: async () => ({ saved: true }),
    renameFile: async (_old, next) => next,
    deleteFile: async () => {},
  })

  const idA = (await manager.openTab('/wsA/a.md'))!
  const idB = (await manager.openTab('/wsB/b.md'))!
  manager.activateTab(idA)

  // Start closing wsB while A is active
  const closePromise = manager.closeScope(
    (p) => p.startsWith('/wsB/'),
    () => closeGate.promise
  )
  await waitFor(() => manager.getState().tabs.length === 1)

  // Close A while wsB close is pending -> activeTabId becomes null
  assert.equal(await manager.closeTab(idA), true)
  assert.equal(manager.getState().activeTabId, null)

  // wsB close fails -> B is restored and becomes active (and persisted as activePath)
  closeGate.reject(new Error('close wsB failed'))
  assert.equal(await closePromise, false)

  assert.deepEqual(manager.getState().tabs.map((t) => t.id), [idB])
  assert.equal(manager.getState().activeTabId, idB)

  const persisted = JSON.parse(storage.getItem(TAB_SESSION_STORAGE_KEY)!)
  assert.deepEqual(persisted.paths, ['/wsB/b.md'])
  assert.equal(persisted.activePath, '/wsB/b.md')
})
