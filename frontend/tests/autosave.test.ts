import test from 'node:test'
import assert from 'node:assert/strict'
import { TabManager } from '../src/tabManager.ts'
import type { NoteDoc } from '../src/noteLifecycle.ts'

function makeDoc(path: string, content: string, hash = 'h1'): NoteDoc {
  const name = path.split('/').pop() || path
  return {
    path,
    name,
    title: name.replace(/\.md$/, ''),
    content,
    tags: [],
    wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
    modTime: 1000,
    contentHash: hash,
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('disabling autosave prevents automatic writes while allowing explicit flushSave', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'initial', 'h1')]])
  const saves: Array<{ path: string; content: string }> = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push({ path: p, content })
      const hash = `h-${saves.length}`
      files.set(p, makeDoc(p, content, hash))
      return { saved: true, contentHash: hash }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  tm.onEditorChange('edited manually')
  await delay(50)

  assert.equal(saves.length, 0, 'autosave OFF must not trigger automatic write')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
  assert.equal(tm.getDirtyTabs().length, 1)

  // Explicit Ctrl+S save works immediately
  const ok = await tm.flushSave()
  assert.equal(ok, true)
  assert.equal(saves.length, 1)
  assert.equal(saves[0].content, 'edited manually')
  assert.equal(tm.getState().activeTab?.saveState, 'saved')
  assert.equal(tm.getDirtyTabs().length, 0)
})

test('switching tabs with autosave OFF retains unsaved changes in memory without saving', async () => {
  const files = new Map<string, NoteDoc>([
    ['/ws/a.md', makeDoc('/ws/a.md', 'A1', 'ha1')],
    ['/ws/b.md', makeDoc('/ws/b.md', 'B1', 'hb1')],
  ])
  const saves: string[] = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(`${p}:${content}`)
      return { saved: true, contentHash: 'h2' }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  const idA = (await tm.openTab('/ws/a.md'))!
  const idB = (await tm.openTab('/ws/b.md'))!
  tm.activateTab(idA)
  tm.onEditorChange('A2 unsaved')
  tm.activateTab(idB)
  await delay(50)

  assert.equal(saves.length, 0)
  assert.equal(tm.getDirtyTabs().map((t) => t.id).join(','), idA)
  tm.activateTab(idA)
  assert.equal(tm.getState().activeTab?.editorContent, 'A2 unsaved')
})

test('enabling autosave schedules pending dirty tabs and disabling cancels pending timers', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []

  const tm = new TabManager({
    autosaveEnabled: true,
    autosaveDelayMs: 40,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  tm.onEditorChange('v2')
  // Disable before timer fires
  tm.setAutosaveConfig({ enabled: false })
  await delay(80)
  assert.equal(saves.length, 0, 'disabling autosave must cancel pending timers')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')

  // Re-enable autosave: pending changes should be scheduled and saved
  tm.setAutosaveConfig({ enabled: true, delayMs: 25 })
  await delay(70)
  assert.deepEqual(saves, ['v2'])
  assert.equal(tm.getState().activeTab?.saveState, 'saved')
})

test('disabling autosave while a save is in flight lets current write finish without starting another automatic write', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let releaseFirstSave!: () => void

  const tm = new TabManager({
    autosaveEnabled: true,
    autosaveDelayMs: 15,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      if (saves.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSave = resolve
        })
      }
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  tm.onEditorChange('v2')
  await delay(35)
  assert.equal(saves.length, 1, 'first automatic save should be in flight')

  // Disable autosave and type another edit while first save is still in flight
  tm.setAutosaveConfig({ enabled: false })
  tm.onEditorChange('v3')
  releaseFirstSave()
  await delay(50)

  assert.deepEqual(saves, ['v2'], 'must not start a second automatic write after disabling autosave')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
  assert.equal(tm.getState().activeTab?.editorContent, 'v3')
})

test('disabling autosave cancels a queued automatic save waiting on an in-flight write', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let releaseFirstSave!: () => void

  const tm = new TabManager({
    autosaveEnabled: true,
    autosaveDelayMs: 15,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      if (saves.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSave = resolve
        })
      }
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  // 1. Autosave starts writing v2
  tm.onEditorChange('v2')
  await delay(35)
  assert.equal(saves.length, 1, 'v2 save should be in flight')

  // 2. User edits to v3 and lets the second autosave timer fire while v2 is still running
  tm.onEditorChange('v3')
  await delay(35)

  // 3. User disables autosave and edits to v4 before v2 finishes
  tm.setAutosaveConfig({ enabled: false })
  tm.onEditorChange('v4')

  // 4. First write completes
  releaseFirstSave()
  await delay(50)

  // 5. Queued automatic save must NOT write v4
  assert.deepEqual(saves, ['v2'], 'queued automatic save must not write after autosave is disabled')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
  assert.equal(tm.getState().activeTab?.editorContent, 'v4')
})

test('manual flushSave with autosave OFF only saves the requested revision while flushAllSaves flushes until clean', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let releaseManualSave!: () => void

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      if (saves.length === 1) {
        await new Promise<void>((resolve) => {
          releaseManualSave = resolve
        })
      }
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  // 1. Edit to v2 and trigger manual Ctrl+S
  tm.onEditorChange('v2')
  const manualSavePromise = tm.flushSave()
  await delay(10)
  assert.deepEqual(saves, ['v2'], 'manual save should start writing v2')

  // 2. Type v3 while v2 is still being written
  tm.onEditorChange('v3')

  // 3. Complete v2 write
  releaseManualSave()
  const ok = await manualSavePromise
  assert.equal(ok, true)
  await delay(30)

  // Only v2 was written; v3 remains unsaved in memory
  assert.deepEqual(saves, ['v2'], 'manual save must not implicitly save edits typed during the write')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
  assert.equal(tm.getState().activeTab?.editorContent, 'v3')

  // 4. Confirmed shutdown flushAllSaves still flushes remaining edits until clean
  const flushed = await tm.flushAllSaves()
  assert.equal(flushed, true)
  assert.deepEqual(saves, ['v2', 'v3'])
  assert.equal(tm.getState().activeTab?.saveState, 'saved')
})

test('queued manual save writes its own captured content snapshot and leaves later edits unsaved', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let releaseFirstSave!: () => void

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      if (saves.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSave = resolve
        })
      }
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  // 1. Edit to v2 and press Ctrl+S
  tm.onEditorChange('v2')
  const firstSave = tm.flushSave()
  await delay(10)
  assert.deepEqual(saves, ['v2'])

  // 2. While saving v2, edit to v3 and press Ctrl+S again
  tm.onEditorChange('v3')
  const secondSave = tm.flushSave()

  // 3. Edit to v4 without saving
  tm.onEditorChange('v4')

  // 4. Allow first save to complete
  releaseFirstSave()
  assert.equal(await firstSave, true)
  assert.equal(await secondSave, true)
  await delay(30)

  assert.deepEqual(saves, ['v2', 'v3'], 'queued manual save must write v3, not v4')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
  assert.equal(tm.getState().activeTab?.editorContent, 'v4')
})

test('enabling autosave during an in-flight manual save schedules remaining dirty edits once it finishes', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let releaseManualSave!: () => void

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(content)
      if (saves.length === 1) {
        await new Promise<void>((resolve) => {
          releaseManualSave = resolve
        })
      }
      files.set(p, makeDoc(p, content, `h-${saves.length}`))
      return { saved: true, contentHash: `h-${saves.length}` }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  // 1. Start manual save of v2 with autosave OFF
  tm.onEditorChange('v2')
  const manualSave = tm.flushSave()
  await delay(10)

  // 2. Make another edit while manual save is in flight
  tm.onEditorChange('v3')

  // 3. Enable autosave while manual save is still running
  tm.setAutosaveConfig({ enabled: true, delayMs: 20 })

  // 4. Let manual save finish -> v3 must be automatically scheduled and saved
  releaseManualSave()
  assert.equal(await manualSave, true)
  await delay(70)

  assert.deepEqual(saves, ['v2', 'v3'])
  assert.equal(tm.getState().activeTab?.saveState, 'saved')
})

test('multiple queued manual saves execute strictly serially without false hash conflicts', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'v1', 'h1')]])
  const saves: string[] = []
  let currentHash = 'h1'
  let activeWrites = 0
  let maxConcurrentWrites = 0
  const releaseQueue: Array<() => void> = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content, opts) => {
      activeWrites++
      if (activeWrites > maxConcurrentWrites) maxConcurrentWrites = activeWrites
      if (opts?.expectedHash && opts.expectedHash !== currentHash) {
        activeWrites--
        return { saved: false, conflict: true }
      }
      saves.push(content)
      await new Promise<void>((resolve) => {
        releaseQueue.push(resolve)
      })
      currentHash = `h-${saves.length + 1}`
      files.set(p, makeDoc(p, content, currentHash))
      activeWrites--
      return { saved: true, contentHash: currentHash }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  // Save v2 (in flight)
  tm.onEditorChange('v2')
  const save2 = tm.flushSave()
  await delay(10)

  // Queue v3 and v4 while v2 is still running
  tm.onEditorChange('v3')
  const save3 = tm.flushSave()
  tm.onEditorChange('v4')
  const save4 = tm.flushSave()
  await delay(10)

  assert.equal(saves.length, 1, 'only v2 should be writing initially')

  // Release writes one by one
  releaseQueue.shift()!()
  await delay(15)
  assert.equal(maxConcurrentWrites, 1, 'queued writes must never overlap concurrently')
  releaseQueue.shift()!()
  await delay(15)
  assert.equal(maxConcurrentWrites, 1)
  releaseQueue.shift()!()

  assert.equal(await save2, true)
  assert.equal(await save3, true)
  assert.equal(await save4, true)

  assert.deepEqual(saves, ['v2', 'v3', 'v4'])
  assert.equal(maxConcurrentWrites, 1)
  assert.equal(tm.getState().activeTab?.externalConflict, false)
  assert.equal(tm.getState().activeTab?.saveState, 'saved')
})

test('closeTab and closeScope with discard:true close dirty tabs without writing to disk', async () => {
  const files = new Map<string, NoteDoc>([
    ['/ws/a.md', makeDoc('/ws/a.md', 'A1', 'ha1')],
    ['/ws/b.md', makeDoc('/ws/b.md', 'B1', 'hb1')],
  ])
  const saves: string[] = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(`${p}:${content}`)
      return { saved: true, contentHash: 'h2' }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  const idA = (await tm.openTab('/ws/a.md'))!
  const idB = (await tm.openTab('/ws/b.md'))!
  tm.onEditorChange('A2', idA)
  tm.onEditorChange('B2', idB)

  const closedA = await tm.closeTab(idA, { discard: true })
  assert.equal(closedA, true)
  assert.equal(saves.length, 0)

  const closedScope = await tm.closeScope(
    (p) => p.startsWith('/ws/'),
    async () => {},
    { discard: true }
  )
  assert.equal(closedScope, true)
  assert.equal(saves.length, 0)
  assert.equal(tm.getState().tabs.length, 0)
})

test('renameNote with autosave OFF renames without implicitly saving unsaved edits', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'A1', 'ha1')]])
  const saves: string[] = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(`${p}:${content}`)
      return { saved: true, contentHash: 'h2' }
    },
    renameFile: async (_oldPath, newName) => `/ws/${newName}`,
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  tm.onEditorChange('A2 unsaved')

  const renamed = await tm.renameNote('/ws/a.md', 'renamed.md')
  assert.equal(renamed, true)
  assert.equal(saves.length, 0, 'rename with autosave OFF must not implicitly write unsaved edits')
  assert.equal(tm.getState().activeTab?.note.path, '/ws/renamed.md')
  assert.equal(tm.getState().activeTab?.editorContent, 'A2 unsaved')
  assert.equal(tm.getState().activeTab?.saveState, 'dirty')
})

test('dispose with autosave OFF does not implicitly flush pending edits', async () => {
  const files = new Map<string, NoteDoc>([['/ws/a.md', makeDoc('/ws/a.md', 'A1', 'ha1')]])
  const saves: string[] = []

  const tm = new TabManager({
    autosaveEnabled: false,
    autosaveDelayMs: 20,
    readFile: async (p) => ({ ...files.get(p)! }),
    saveFile: async (p, content) => {
      saves.push(`${p}:${content}`)
      return { saved: true, contentHash: 'h2' }
    },
    renameFile: async (oldPath, newName) => oldPath.replace(/[^/]+$/, newName),
    deleteFile: async () => {},
  })

  await tm.openTab('/ws/a.md')
  tm.onEditorChange('unsaved')
  tm.dispose()
  await delay(30)
  assert.equal(saves.length, 0)
})
