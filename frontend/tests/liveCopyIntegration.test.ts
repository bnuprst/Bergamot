import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  clearAllTableSelections,
  editorClipboardNotifyFacet,
  getActiveTableState,
  tablePreviewField,
  TableWidget,
  type ClipboardCopyOutcome,
} from '../src/editor/tableWidget.ts'
import {
  buildCurrentLiveCopyPayload,
  closeCopyContextMenu,
  handleLiveContextMenuEvent,
  handleLiveCopyEvent,
  liveCopyExtension,
} from '../src/editor/liveCopy.ts'

type Listener = (event: any) => void

class FakeElement {
  tagName: string
  className = ''
  textContent = ''
  value = ''
  rows = 1
  type = ''
  tabIndex = 0
  title = ''
  disabled = false
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  listeners = new Map<string, Listener[]>()
  rect = { left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20 }

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) set.add(n)
      this.className = [...set].join(' ')
    },
    remove: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) set.delete(n)
      this.className = [...set].join(' ')
    },
    toggle: (name: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      const has = set.has(name)
      const next = force !== undefined ? force : !has
      if (next) set.add(name)
      else set.delete(name)
      this.className = [...set].join(' ')
      return next
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, v)
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }

  appendChild(child: FakeElement) {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes: FakeElement[]) {
    for (const n of nodes) this.appendChild(n)
  }

  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    if (idx >= 0) this.parentNode.children.splice(idx, 1)
    this.parentNode = null
  }

  contains(node: FakeElement | null): boolean {
    let cur: FakeElement | null = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(',').map((s) => s.trim())
    let cur: FakeElement | null = this
    while (cur) {
      for (const p of parts) {
        if (p.startsWith('.')) {
          if (cur.classList.contains(p.slice(1))) return cur
        } else if (cur.tagName === p.toUpperCase()) {
          return cur
        }
      }
      cur = cur.parentNode
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const visit = (el: FakeElement) => {
      for (const ch of el.children) {
        if (
          (selector.startsWith('.') && ch.classList.contains(selector.slice(1))) ||
          ch.tagName === selector.toUpperCase()
        ) {
          out.push(ch)
        }
        visit(ch)
      }
    }
    visit(this)
    return out
  }

  getBoundingClientRect() {
    return this.rect
  }

  focus() {}
  setSelectionRange() {}
  scrollIntoView() {}

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }

  dispatchEvent(type: string, eventInit: Record<string, any> = {}) {
    const ev = {
      type,
      target: this,
      preventDefault() {
        ev.defaultPrevented = true
      },
      stopPropagation() {},
      defaultPrevented: false,
      ...eventInit,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev)
    }
    return ev
  }
}

function installFakeDom() {
  const prevDoc = (globalThis as any).document
  const prevWin = (globalThis as any).window
  const prevNav = (globalThis as any).navigator

  const body = new FakeElement('body')
  const winListeners = new Map<string, Listener[]>()

  const fakeWin = {
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener(type: string, fn: Listener) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: Listener) {
      const list = winListeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent(type: string, eventInit: Record<string, any> = {}) {
      const ev = {
        type,
        preventDefault() {
          ev.defaultPrevented = true
        },
        stopPropagation() {},
        defaultPrevented: false,
        ...eventInit,
      }
      for (const fn of [...(winListeners.get(type) ?? [])]) {
        fn(ev)
      }
      return ev
    },
  }

  const fakeDoc = {
    body,
    createElement(tag: string) {
      return new FakeElement(tag)
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag)
    },
    createTextNode(text: string) {
      const el = new FakeElement('#text')
      el.textContent = text
      return el
    },
  }

  ;(globalThis as any).document = fakeDoc
  ;(globalThis as any).window = fakeWin

  return {
    body,
    fakeWin,
    fakeDoc,
    restore() {
      closeCopyContextMenu()
      ;(globalThis as any).document = prevDoc
      ;(globalThis as any).window = prevWin
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNav,
        configurable: true,
        writable: true,
      })
    },
  }
}

test('pointer drag across table cells selects rectangle and copy event writes HTML and TSV', () => {
  const env = installFakeDom()
  try {
    const doc = [
      '| Name | Role |',
      '| --- | --- |',
      '| Ada | Dev |',
      '| Grace | Arch |',
    ].join('\n')

    const state = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
    })
    const decos = state.field(tablePreviewField)
    let widget: TableWidget | null = null
    decos.between(0, doc.length, (_f, _t, v) => {
      if (v.spec.widget instanceof TableWidget) widget = v.spec.widget
    })
    assert.ok(widget)

    const mockView = {
      state,
      dispatch() {},
      focus() {},
      posAtCoords() {
        return null
      },
    } as unknown as EditorView

    const dom = (widget as TableWidget).toDOM(mockView) as unknown as FakeElement
    const tds = dom.querySelectorAll('td')
    assert.equal(tds.length, 4)

    // Drag from cell (1,0) ("Ada") to cell (2,1) ("Arch")
    tds[0].dispatchEvent('mousedown', { button: 0, clientX: 10, clientY: 30 })
    env.fakeWin.dispatchEvent('mousemove', { clientX: 120, clientY: 60, target: tds[3] })
    env.fakeWin.dispatchEvent('mouseup', { clientX: 120, clientY: 60 })

    assert.ok(tds[0].classList.contains('cm-live-cell-selected'))
    assert.ok(tds[3].classList.contains('cm-live-cell-selected'))

    // Verify ignoreEvent allows copy and contextmenu on table cells, but blocks inside textarea
    assert.equal((widget as TableWidget).ignoreEvent({ type: 'copy', target: tds[0] } as any), false)
    assert.equal((widget as TableWidget).ignoreEvent({ type: 'contextmenu', target: tds[0] } as any), false)
    const fakeInput = new FakeElement('textarea')
    fakeInput.classList.add('cm-live-cell-input')
    assert.equal((widget as TableWidget).ignoreEvent({ type: 'copy', target: fakeInput } as any), true)
    assert.equal((widget as TableWidget).ignoreEvent({ type: 'contextmenu', target: fakeInput } as any), true)

    // Dispatch synchronous copy event
    const written: Record<string, string> = {}
    const copyEv = {
      type: 'copy',
      target: tds[0],
      defaultPrevented: false,
      preventDefault() {
        copyEv.defaultPrevented = true
      },
      clipboardData: {
        setData(mime: string, val: string) {
          written[mime] = val
        },
      },
    } as unknown as ClipboardEvent

    assert.equal(handleLiveCopyEvent(copyEv, mockView), true)
    assert.equal(copyEv.defaultPrevented, true)
    assert.equal(
      written['text/html'],
      '<table><tbody><tr><td>Ada</td><td>Dev</td></tr><tr><td>Grace</td><td>Arch</td></tr></tbody></table>'
    )
    assert.equal(written['text/plain'], 'Ada\tDev\nGrace\tArch')

    ;(widget as TableWidget).destroy(dom as unknown as HTMLElement)
  } finally {
    env.restore()
  }
})

test('cross-block drag from mid-cell outside table anchors at exact character offset', () => {
  const env = installFakeDom()
  try {
    const doc = [
      'Intro paragraph.',
      '',
      '| HelloWorld | B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n')

    let currentState = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
    })
    const decos = currentState.field(tablePreviewField)
    let widget: TableWidget | null = null
    decos.between(0, doc.length, (_f, _t, v) => {
      if (v.spec.widget instanceof TableWidget) widget = v.spec.widget
    })
    assert.ok(widget)

    const mockView = {
      get state() {
        return currentState
      },
      dispatch(spec: any) {
        currentState = currentState.update(spec).state
      },
      focus() {},
      posAtCoords({ y }: { x: number; y: number }) {
        // Above the table -> start of "Intro paragraph."
        return y < 10 ? 0 : doc.length
      },
    } as unknown as EditorView

    const dom = (widget as TableWidget).toDOM(mockView) as unknown as FakeElement
    dom.rect = { left: 0, right: 200, top: 20, bottom: 60, width: 200, height: 40 }
    const ths = dom.querySelectorAll('th')
    ths[0].rect = { left: 0, right: 100, top: 20, bottom: 40, width: 100, height: 20 }
    ths[0].textContent = 'HelloWorld'

    // Start dragging from midpoint of "HelloWorld" (x=50 -> offset 5 -> 'W') up into "Intro paragraph."
    ths[0].dispatchEvent('mousedown', { button: 0, clientX: 50, clientY: 30 })
    env.fakeWin.dispatchEvent('mousemove', { clientX: 20, clientY: 5, target: env.body })
    env.fakeWin.dispatchEvent('mouseup', { clientX: 20, clientY: 5 })

    const sel = currentState.selection.main
    assert.equal(sel.from, 0)
    const expectedW = doc.indexOf('World')
    assert.equal(sel.to, expectedW)

    const payload = buildCurrentLiveCopyPayload(mockView)
    assert.ok(payload)
    assert.ok(payload.html.includes('<p>Intro paragraph.</p>'))
    assert.ok(payload.html.includes('<th>Hello</th>'))
    assert.equal(payload.html.includes('World'), false)

    ;(widget as TableWidget).destroy(dom as unknown as HTMLElement)
  } finally {
    env.restore()
  }
})

test('multi-range selection copies all non-empty ranges in document order', () => {
  const doc = 'Alpha **beta** gamma\n\nDelta *epsilon* zeta'
  const r1From = doc.indexOf('**beta**')
  const r1To = r1From + '**beta**'.length
  const r2From = doc.indexOf('*epsilon*')
  const r2To = r2From + '*epsilon*'.length

  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.range(r2From, r2To),
      EditorSelection.range(r1From, r1To),
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })

  const mockView = { state } as unknown as EditorView
  const payload = buildCurrentLiveCopyPayload(mockView)
  assert.ok(payload)
  assert.equal(payload.html, '<p><strong>beta</strong></p>\n<p><em>epsilon</em></p>')
  assert.equal(payload.plain, 'beta\nepsilon')
  assert.equal(payload.markdown, '**beta**\n*epsilon*')
})

test('context menu preserves native menu on linear text selection and reports clipboard failure on table selection', async () => {
  const env = installFakeDom()
  try {
    // Simulate a failing clipboard environment
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          write: async () => {
            throw new Error('denied')
          },
          writeText: async () => {
            throw new Error('denied')
          },
        },
      },
      configurable: true,
      writable: true,
    })

    const outcomes: ClipboardCopyOutcome[] = []
    const doc = [
      'Intro paragraph.',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n')

    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(0, 'Intro paragraph.'.length),
      extensions: [
        markdown({ base: markdownLanguage }),
        tablePreviewField,
        editorClipboardNotifyFacet.of((outcome) => outcomes.push(outcome)),
      ],
    })
    const mockView = {
      state,
      dispatch() {},
      focus() {},
      posAtCoords() {
        return null
      },
    } as unknown as EditorView

    // 1. Normal linear text selection: do NOT hijack native context menu (preserves Cut/Copy/Paste)
    const linearCtxEv = {
      type: 'contextmenu',
      target: env.body,
      clientX: 40,
      clientY: 40,
      defaultPrevented: false,
      preventDefault() {
        linearCtxEv.defaultPrevented = true
      },
    } as unknown as MouseEvent
    assert.equal(handleLiveContextMenuEvent(linearCtxEv, mockView), false)
    assert.equal(linearCtxEv.defaultPrevented, false)

    // 2. Rectangular table selection: custom context menu opens and reports clipboard failure
    const decos = state.field(tablePreviewField)
    let widget: TableWidget | null = null
    decos.between(0, doc.length, (_f, _t, v) => {
      if (v.spec.widget instanceof TableWidget) widget = v.spec.widget
    })
    assert.ok(widget)
    const dom = (widget as TableWidget).toDOM(mockView) as unknown as FakeElement
    const tds = dom.querySelectorAll('td')

    tds[0].dispatchEvent('mousedown', { button: 0, clientX: 10, clientY: 30 })
    env.fakeWin.dispatchEvent('mousemove', { clientX: 80, clientY: 30, target: tds[1] })
    env.fakeWin.dispatchEvent('mouseup', { clientX: 80, clientY: 30 })

    const tableCtxEv = {
      type: 'contextmenu',
      target: tds[0],
      clientX: 40,
      clientY: 40,
      defaultPrevented: false,
      preventDefault() {
        tableCtxEv.defaultPrevented = true
      },
    } as unknown as MouseEvent

    assert.equal(handleLiveContextMenuEvent(tableCtxEv, mockView), true)
    assert.equal(tableCtxEv.defaultPrevented, true)

    const menus = env.body.querySelectorAll('.cm-live-copy-menu')
    assert.equal(menus.length, 1)
    const buttons = menus[0].querySelectorAll('.cm-live-copy-menu-item')
    assert.equal(buttons.length, 2)

    // Click "Copy as Markdown" -> clipboard fails -> outcome 'failed' must be reported
    buttons[1].dispatchEvent('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(outcomes, ['failed'])

    // 3. Clearing table selection (as updateListener does on Select All / navigation) restores linear copy
    clearAllTableSelections(mockView)
    const afterClear = buildCurrentLiveCopyPayload(mockView)
    assert.ok(afterClear)
    assert.equal(afterClear.plain, 'Intro paragraph.')

    ;(widget as TableWidget).destroy(dom as unknown as HTMLElement)
  } finally {
    env.restore()
  }
})

test('Copy table button always copies the full table even when a sub-rectangle is selected', async () => {
  const env = installFakeDom()
  try {
    let copiedText = ''
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedText = text
          },
        },
      },
      configurable: true,
      writable: true,
    })

    const doc = [
      '| H1 | H2 |',
      '| --- | --- |',
      '| R1C1 | R1C2 |',
      '| R2C1 | R2C2 |',
    ].join('\n')

    const state = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
    })
    const decos = state.field(tablePreviewField)
    let widget: TableWidget | null = null
    decos.between(0, doc.length, (_f, _t, v) => {
      if (v.spec.widget instanceof TableWidget) widget = v.spec.widget
    })
    assert.ok(widget)

    const mockView = {
      state,
      dispatch() {},
      focus() {},
      posAtCoords() {
        return null
      },
    } as unknown as EditorView

    const dom = (widget as TableWidget).toDOM(mockView) as unknown as FakeElement
    const tds = dom.querySelectorAll('td')

    // Select only body row 1 (R1C1..R1C2)
    tds[0].dispatchEvent('mousedown', { button: 0, clientX: 10, clientY: 30 })
    env.fakeWin.dispatchEvent('mousemove', { clientX: 80, clientY: 30, target: tds[1] })
    env.fakeWin.dispatchEvent('mouseup', { clientX: 80, clientY: 30 })

    const copyTableBtn = dom
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label') === 'Copy table')
    assert.ok(copyTableBtn)
    copyTableBtn.dispatchEvent('click')
    await new Promise((r) => setTimeout(r, 15))

    // Must include header row AND both body rows, not just the selected sub-rectangle
    assert.equal(copiedText, 'H1\tH2\nR1C1\tR1C2\nR2C1\tR2C2')

    // All table control buttons (including Copy row, Copy table, Copy as Markdown) must be keyboard-focusable
    const allButtons = dom.querySelectorAll('button')
    assert.ok(allButtons.length >= 10)
    for (const btn of allButtons) {
      assert.equal(btn.tabIndex, 0, `expected tabIndex=0 on button ${btn.getAttribute('aria-label')}`)
    }

    ;(widget as TableWidget).destroy(dom as unknown as HTMLElement)
  } finally {
    env.restore()
  }
})

test('liveCopyExtension Shift+Arrow handler takes precedence over default handlers and extends cell rectangle', () => {
  const env = installFakeDom()
  try {
    const doc = [
      '| H1 | H2 |',
      '| --- | --- |',
      '| R1C1 | R1C2 |',
      '| R2C1 | R2C2 |',
    ].join('\n')

    let defaultHandlerRan = false
    const state = EditorState.create({
      doc,
      extensions: [
        // Default-precedence handler registered BEFORE liveCopyExtension (mirrors basicSetup)
        EditorView.domEventHandlers({
          keydown() {
            defaultHandlerRan = true
            return true
          },
        }),
        markdown({ base: markdownLanguage }),
        tablePreviewField,
        liveCopyExtension(),
      ],
    })

    const decos = state.field(tablePreviewField)
    let widget: TableWidget | null = null
    decos.between(0, doc.length, (_f, _t, v) => {
      if (v.spec.widget instanceof TableWidget) widget = v.spec.widget
    })
    assert.ok(widget)

    const mockView = {
      state,
      dispatch() {},
      focus() {},
      posAtCoords() {
        return null
      },
    } as unknown as EditorView

    const dom = (widget as TableWidget).toDOM(mockView) as unknown as FakeElement
    const tds = dom.querySelectorAll('td')

    // Start with single-cell selection on R1C1 via Shift+Click
    tds[0].dispatchEvent('mousedown', { button: 0, shiftKey: true, clientX: 10, clientY: 30 })
    assert.deepEqual(getActiveTableState(mockView)?.cellSelection, {
      startRow: 0,
      endRow: 1,
      startCol: 0,
      endCol: 0,
    })

    // Run registered domEventHandlers in CodeMirror's resolved facet precedence order
    const defaultPlugin = EditorView.domEventHandlers({
      keydown() {
        defaultHandlerRan = true
        return true
      },
    })
    const pluginFacet = ((defaultPlugin as any).extension[0] as { facet: any }).facet
    const orderedState = EditorState.create({
      doc,
      extensions: [
        // Default-precedence handler registered BEFORE liveCopyExtension (mirrors basicSetup)
        defaultPlugin,
        markdown({ base: markdownLanguage }),
        tablePreviewField,
        liveCopyExtension(),
      ],
    })
    const entries = orderedState.facet(pluginFacet) as Array<{ plugin: { domEventHandlers?: { keydown?: (e: KeyboardEvent, v: EditorView) => boolean } } }>
    const keyEv = {
      type: 'keydown',
      key: 'ArrowRight',
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: dom,
      defaultPrevented: false,
      preventDefault() {
        keyEv.defaultPrevented = true
      },
    } as unknown as KeyboardEvent

    let handled = false
    for (const entry of entries) {
      const fn = entry.plugin.domEventHandlers?.keydown
      if (fn && fn(keyEv, mockView)) {
        handled = true
        break
      }
    }

    assert.equal(handled, true)
    assert.equal(keyEv.defaultPrevented, true)
    assert.equal(defaultHandlerRan, false)
    assert.deepEqual(getActiveTableState(mockView)?.cellSelection, {
      startRow: 0,
      endRow: 1,
      startCol: 0,
      endCol: 1,
    })

    ;(widget as TableWidget).destroy(dom as unknown as HTMLElement)
  } finally {
    env.restore()
  }
})
