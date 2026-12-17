import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TabViewPool,
  type TabEditorConfig,
  type TabEditorEntry,
  type TabEditorViewLike,
  type TabPaneElementLike,
} from '../src/editor/tabViewManager.ts'

interface FakeNestedControl {
  blurCalls: number
  blur: () => void
}

interface FakePane extends TabPaneElementLike {
  classes: Set<string>
  attrs: Map<string, string>
  removed: boolean
  containedNodes: Set<unknown>
  ownerDocument: { activeElement: unknown }
}

interface FakeView extends TabEditorViewLike {
  scrollTop: number
  scrollLeft: number
  destroyed: boolean
  focusCalls: number
  blurCalls: number
}

function createFakeDoc() {
  return { activeElement: null as unknown }
}

function createFakePane(ownerDocument: { activeElement: unknown }): FakePane {
  const classes = new Set<string>(['cm-tab-pane'])
  const attrs = new Map<string, string>()
  const containedNodes = new Set<unknown>()
  return {
    inert: false,
    ownerDocument,
    containedNodes,
    contains: (node) => containedNodes.has(node),
    classes,
    attrs,
    removed: false,
    classList: {
      add: (...tokens) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens) => tokens.forEach((t) => classes.delete(t)),
    },
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
    remove() {
      this.removed = true
    },
  }
}

function makeFakeEntry(
  key: string,
  config: TabEditorConfig,
  ownerDocument: { activeElement: unknown } = createFakeDoc()
): TabEditorEntry<FakeView, FakePane> {
  const pane = createFakePane(ownerDocument)
  const view: FakeView = {
    hasFocus: false,
    scrollTop: 0,
    scrollLeft: 0,
    destroyed: false,
    focusCalls: 0,
    blurCalls: 0,
    focus() {
      view.hasFocus = true
      view.focusCalls++
      ownerDocument.activeElement = view.contentDOM
    },
    contentDOM: {
      blur() {
        view.hasFocus = false
        view.blurCalls++
        if (ownerDocument.activeElement === view.contentDOM) {
          ownerDocument.activeElement = null
        }
      },
    },
    destroy() {
      view.destroyed = true
    },
  }
  pane.containedNodes.add(view.contentDOM)
  return { key, pane, view, config: { ...config } }
}

const baseConfig: TabEditorConfig = {
  theme: 'dark',
  wysiwyg: true,
  fontSize: 15,
  lineWrapping: true,
  showLineNumbersInSource: true,
  readOnly: false,
}

test('TabViewPool preserves live per-tab views and scroll positions across repeated tab switches', () => {
  const doc = createFakeDoc()
  const pool = new TabViewPool<FakeView, FakePane>()
  let createdCount = 0
  const syncCalls: string[] = []

  const hooks = {
    createEntry: (key: string, config: TabEditorConfig) => {
      createdCount++
      return makeFakeEntry(key, config, doc)
    },
    reconfigureEntry: () => {},
    syncContent: (entry: TabEditorEntry<FakeView, FakePane>) => {
      syncCalls.push(entry.key)
    },
  }

  const entryA = pool.activate('tab-a', baseConfig, hooks)!
  entryA.view.scrollTop = 1420
  entryA.view.scrollLeft = 24

  const entryB = pool.activate('tab-b', baseConfig, hooks)!
  entryB.view.scrollTop = 640

  // Outgoing tab A is hidden via visibility/inert (never destroyed) and retains its scroll offset
  assert.equal(entryA.pane.classes.has('is-hidden'), true)
  assert.equal(entryA.pane.classes.has('is-active'), false)
  assert.equal(entryA.pane.inert, true)
  assert.equal(entryA.pane.attrs.get('aria-hidden'), 'true')
  assert.equal(entryA.view.destroyed, false)
  assert.equal(entryA.view.scrollTop, 1420)
  assert.equal(entryA.view.scrollLeft, 24)

  // Returning to tab A reuses the same live view without recreating or resetting scroll
  const returnedA = pool.activate('tab-a', baseConfig, hooks)!
  assert.equal(returnedA, entryA)
  assert.equal(createdCount, 2)
  assert.equal(returnedA.pane.classes.has('is-active'), true)
  assert.equal(returnedA.pane.classes.has('is-hidden'), false)
  assert.equal(returnedA.pane.inert, false)
  assert.equal(returnedA.pane.attrs.has('aria-hidden'), false)
  assert.equal(returnedA.view.scrollTop, 1420)
  assert.equal(returnedA.view.scrollLeft, 24)
  assert.deepEqual(syncCalls, ['tab-a'])

  // Switching back to tab B preserves B's scroll offset as well
  const returnedB = pool.activate('tab-b', baseConfig, hooks)!
  assert.equal(returnedB, entryB)
  assert.equal(returnedB.view.scrollTop, 640)
})

test('TabViewPool restores focus via EditorView.focus() when switching from a focused editor or nested control', () => {
  const doc = createFakeDoc()
  const pool = new TabViewPool<FakeView, FakePane>()
  const hooks = {
    createEntry: (key: string, config: TabEditorConfig) => makeFakeEntry(key, config, doc),
    reconfigureEntry: () => {},
    syncContent: () => {},
  }

  const entryA = pool.activate('tab-a', baseConfig, hooks)!
  entryA.view.hasFocus = true
  doc.activeElement = entryA.view.contentDOM

  const entryB = pool.activate('tab-b', baseConfig, hooks)!
  assert.equal(entryA.view.blurCalls, 1)
  assert.equal(entryA.view.hasFocus, false)
  assert.equal(entryB.view.focusCalls, 1)
  assert.equal(entryB.view.hasFocus, true)

  // Simulate focus inside a nested control (e.g. CodeMirror search input) where view.hasFocus is false
  const searchInput: FakeNestedControl = {
    blurCalls: 0,
    blur() {
      this.blurCalls++
      if (doc.activeElement === searchInput) {
        doc.activeElement = null
      }
    },
  }
  entryB.view.hasFocus = false
  entryB.pane.containedNodes.add(searchInput)
  doc.activeElement = searchInput

  pool.activate('tab-a', baseConfig, hooks)
  assert.equal(searchInput.blurCalls, 1)
  assert.equal(entryB.pane.inert, true)
  assert.equal(entryA.view.focusCalls, 1)
  assert.equal(entryA.view.hasFocus, true)
})

test('TabViewPool reconfigures inactive tabs when settings change and prunes closed tabs', () => {
  const doc = createFakeDoc()
  const pool = new TabViewPool<FakeView, FakePane>()
  const reconfigs: Array<{ key: string; prev: TabEditorConfig; next: TabEditorConfig }> = []
  const hooks = {
    createEntry: (key: string, config: TabEditorConfig) => makeFakeEntry(key, config, doc),
    reconfigureEntry: (
      entry: TabEditorEntry<FakeView, FakePane>,
      nextConfig: TabEditorConfig
    ) => {
      reconfigs.push({ key: entry.key, prev: { ...entry.config }, next: { ...nextConfig } })
    },
    syncContent: () => {},
  }

  const entryA = pool.activate('tab-a', baseConfig, hooks)!
  const entryB = pool.activate('tab-b', baseConfig, hooks)!

  const updatedConfig: TabEditorConfig = { ...baseConfig, theme: 'light', fontSize: 18 }
  pool.activate('tab-a', updatedConfig, hooks)
  assert.equal(reconfigs.length, 1)
  assert.equal(reconfigs[0].key, 'tab-a')
  assert.equal(reconfigs[0].prev.theme, 'dark')
  assert.equal(reconfigs[0].next.theme, 'light')
  assert.equal(entryA.config.fontSize, 18)

  // Closing tab B destroys its view and removes its pane
  pool.prune(['tab-a'])
  assert.equal(entryB.view.destroyed, true)
  assert.equal(entryB.pane.removed, true)
  assert.equal(entryA.view.destroyed, false)
  assert.equal(pool.size(), 1)

  pool.dispose()
  assert.equal(entryA.view.destroyed, true)
  assert.equal(entryA.pane.removed, true)
  assert.equal(pool.size(), 0)
})
