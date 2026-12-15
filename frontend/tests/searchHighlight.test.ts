import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  findPrevious,
  openSearchPanel,
  search,
  SearchQuery,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search'
import type { EditorView } from '@codemirror/view'
import {
  appendHighlightedText,
  collectSearchMatches,
  mapRawTableCellMatches,
  searchHighlightsChanged,
} from '../src/editor/searchHighlight.ts'
import {
  appendInlineMarkdown,
  tablePreviewField,
  TableWidget,
} from '../src/editor/tableWidget.ts'
import { parseMarkdownTable } from '../src/editor/tableModel.ts'
import {
  buildLivePreviewDecorations,
  CodeLangWidget,
} from '../src/editor/livePreview.ts'

interface MockNode {
  nodeType: number
  tagName?: string
  textContent: string
  className: string
  classList: {
    add: (...classes: string[]) => void
    remove: (...classes: string[]) => void
    toggle: (cls: string, force?: boolean) => void
    contains: (cls: string) => boolean
  }
  style: Record<string, string>
  attributes: Record<string, string>
  title: string
  type?: string
  tabIndex?: number
  disabled?: boolean
  clientWidth: number
  scrollWidth: number
  scrollLeft: number
  offsetWidth: number
  offsetHeight: number
  children: MockNode[]
  appendChild: (child: MockNode) => MockNode
  append: (...nodes: MockNode[]) => void
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  addEventListener: () => void
  removeEventListener: () => void
  getBoundingClientRect: () => { left: number; right: number; top: number; bottom: number; width: number; height: number }
  querySelector: (selector: string) => MockNode | null
  querySelectorAll: (selector: string) => MockNode[]
  scrollIntoView: (options?: ScrollIntoViewOptions) => void
  scrollIntoViewCalls: Array<ScrollIntoViewOptions | undefined>
}

function createMockElement(tagName: string): MockNode {
  const el: MockNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    textContent: '',
    className: '',
    classList: {
      add(...classes: string[]) {
        const existing = new Set(el.className.split(/\s+/).filter(Boolean))
        for (const c of classes) existing.add(c)
        el.className = Array.from(existing).join(' ')
      },
      remove(...classes: string[]) {
        const existing = new Set(el.className.split(/\s+/).filter(Boolean))
        for (const c of classes) existing.delete(c)
        el.className = Array.from(existing).join(' ')
      },
      toggle(cls: string, force?: boolean) {
        const has = el.classList.contains(cls)
        const next = force ?? !has
        if (next) el.classList.add(cls)
        else el.classList.remove(cls)
      },
      contains(cls: string) {
        return el.className.split(/\s+/).includes(cls)
      },
    },
    style: {},
    attributes: {},
    title: '',
    clientWidth: 600,
    scrollWidth: 600,
    scrollLeft: 0,
    offsetWidth: 100,
    offsetHeight: 24,
    children: [],
    appendChild(child: MockNode) {
      el.children.push(child)
      return child
    },
    append(...nodes: MockNode[]) {
      for (const n of nodes) el.children.push(n)
    },
    setAttribute(k: string, v: string) {
      el.attributes[k] = v
    },
    getAttribute(k: string) {
      return k in el.attributes ? el.attributes[k] : null
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { left: 0, right: 100, top: 0, bottom: 24, width: 100, height: 24 }
    },
    querySelector(selector: string) {
      const cls = selector.startsWith('.') ? selector.slice(1) : selector
      const find = (node: MockNode): MockNode | null => {
        for (const c of node.children) {
          if (c.nodeType === 1 && c.classList.contains(cls)) return c
          const nested = find(c)
          if (nested) return nested
        }
        return null
      }
      return find(el)
    },
    querySelectorAll(selector: string) {
      const cls = selector.startsWith('.') ? selector.slice(1) : selector
      const found: MockNode[] = []
      const walk = (node: MockNode) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && c.classList.contains(cls)) found.push(c)
          walk(c)
        }
      }
      walk(el)
      return found
    },
    scrollIntoViewCalls: [],
    scrollIntoView(options?: ScrollIntoViewOptions) {
      el.scrollIntoViewCalls.push(options)
    },
  }
  return el
}

function createMockTextNode(text: string): MockNode {
  return {
    nodeType: 3,
    textContent: text,
    className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    attributes: {},
    title: '',
    clientWidth: 0,
    scrollWidth: 0,
    scrollLeft: 0,
    offsetWidth: 0,
    offsetHeight: 0,
    children: [],
    appendChild(child: MockNode) {
      return child
    },
    append() {},
    setAttribute() {},
    getAttribute() {
      return null
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    scrollIntoViewCalls: [],
    scrollIntoView() {},
  }
}

function withMockDocument<T>(fn: () => T): T {
  const prev = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = {
    createElement: createMockElement,
    createElementNS: (_ns: string, tag: string) => createMockElement(tag),
    createTextNode: createMockTextNode,
  }
  try {
    return fn()
  } finally {
    if (prev === undefined) {
      delete (globalThis as { document?: unknown }).document
    } else {
      ;(globalThis as { document?: unknown }).document = prev
    }
  }
}

function collectMatchSpans(node: MockNode): Array<{ text: string; selected: boolean }> {
  const result: Array<{ text: string; selected: boolean }> = []
  const walk = (n: MockNode) => {
    if (n.nodeType === 1 && n.classList.contains('cm-searchMatch')) {
      const text = n.children.length > 0 ? flattenText(n) : n.textContent
      result.push({
        text,
        selected: n.classList.contains('cm-searchMatch-selected'),
      })
      return
    }
    for (const c of n.children) walk(c)
  }
  walk(node)
  return result
}

function flattenText(node: MockNode): string {
  if (node.nodeType === 3) return node.textContent
  if (node.children.length === 0) return node.textContent
  return node.children.map(flattenText).join('')
}

function createStateWithSearch(
  doc: string,
  query: string,
  options?: {
    selection?: { from: number; to: number }
    caseSensitive?: boolean
    regexp?: boolean
    openPanel?: boolean
    extraExtensions?: Parameters<typeof EditorState.create>[0]['extensions']
  }
): EditorState {
  let state = EditorState.create({
    doc,
    selection: options?.selection
      ? EditorSelection.single(options.selection.from, options.selection.to)
      : EditorSelection.cursor(0),
    extensions: [
      markdown({ base: markdownLanguage }),
      search(),
      ...(Array.isArray(options?.extraExtensions)
        ? options.extraExtensions
        : options?.extraExtensions
          ? [options.extraExtensions]
          : []),
    ],
  })

  if (options?.openPanel !== false) {
    const fakeView = {
      get state() {
        return state
      },
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        state = state.update(spec).state
      },
    } as unknown as EditorView
    openSearchPanel(fakeView)
  }

  state = state.update({
    effects: setSearchQuery.of(
      new SearchQuery({
        search: query,
        caseSensitive: options?.caseSensitive ?? false,
        regexp: options?.regexp ?? false,
      })
    ),
  }).state

  if (options?.selection) {
    state = state.update({
      selection: EditorSelection.single(options.selection.from, options.selection.to),
    }).state
  }

  return state
}

test('collectSearchMatches returns matches with selected flag only when search panel is open', () => {
  const doc = 'Alpha beta alpha'
  const closedState = createStateWithSearch(doc, 'alpha', { openPanel: false })
  assert.equal(searchPanelOpen(closedState), false)
  assert.deepEqual(collectSearchMatches(closedState, 0, doc.length), [])

  const secondAlpha = doc.lastIndexOf('alpha')
  const openState = createStateWithSearch(doc, 'alpha', {
    selection: { from: secondAlpha, to: secondAlpha + 5 },
  })
  assert.equal(searchPanelOpen(openState), true)
  assert.deepEqual(collectSearchMatches(openState, 0, doc.length), [
    { from: 0, to: 5, selected: false },
    { from: secondAlpha, to: secondAlpha + 5, selected: true },
  ])
})

test('mapRawTableCellMatches maps offsets accurately including escaped pipes', () => {
  const tableSource = '| Col A | Col B |\n| --- | --- |\n| foo \\| bar | baz |'
  const parsed = parseMarkdownTable(tableSource, 10)
  assert.ok(parsed)
  const cell = parsed.rows[0][0]
  assert.equal(cell.text, 'foo | bar')

  const barOffsetInTable = tableSource.indexOf('bar')
  const docFrom = 10 + barOffsetInTable
  const docTo = docFrom + 3

  const mapped = mapRawTableCellMatches(tableSource, 10, cell, [
    { from: docFrom, to: docTo, selected: true },
  ])
  assert.deepEqual(mapped, [{ from: cell.text.indexOf('bar'), to: cell.text.indexOf('bar') + 3, selected: true }])
})

test('appendInlineMarkdown highlights search matches across plain text, bold, code, and links', () => {
  withMockDocument(() => {
    const cellText = 'Use **alpha** and `alpha` or [alpha link](https://alpha.test)'
    const first = cellText.indexOf('alpha')
    const second = cellText.indexOf('alpha', first + 1)
    const third = cellText.indexOf('alpha', second + 1)
    const fourth = cellText.indexOf('alpha', third + 1)

    const container = createMockElement('td')
    appendInlineMarkdown(container as unknown as HTMLElement, cellText, [
      { from: first, to: first + 5, selected: false },
      { from: second, to: second + 5, selected: true },
      { from: third, to: third + 5, selected: false },
      { from: fourth, to: fourth + 5, selected: false },
    ])

    assert.equal(flattenText(container), 'Use alpha and alpha or alpha link')
    const spans = collectMatchSpans(container)
    // Bold alpha, inline code alpha, and link (matched on both label and URL -> <a> itself gets cm-searchMatch)
    assert.ok(spans.some((s) => s.text === 'alpha' && !s.selected))
    assert.ok(spans.some((s) => s.text === 'alpha' && s.selected))
    assert.equal(spans.length, 3)
  })
})

test('tablePreviewField updates TableWidget searchMatches on query and selection changes', () => {
  const doc = ['# Title', '', '| Name | Note |', '| --- | --- |', '| Alpha | Beta Alpha |'].join('\n')
  const firstAlpha = doc.indexOf('Alpha')
  const secondAlpha = doc.lastIndexOf('Alpha')

  let state = createStateWithSearch(doc, 'alpha', {
    selection: { from: firstAlpha, to: firstAlpha + 5 },
    extraExtensions: [tablePreviewField],
  })
  ensureSyntaxTree(state, doc.length, 1000)

  const getWidget = (s: EditorState): TableWidget | null => {
    let found: TableWidget | null = null
    s.field(tablePreviewField).between(0, doc.length, (_from, _to, value) => {
      const spec = value.spec as { widget?: unknown }
      if (spec.widget instanceof TableWidget) found = spec.widget
    })
    return found
  }

  const w1 = getWidget(state)
  assert.ok(w1, 'expected TableWidget decoration')
  assert.deepEqual(w1.searchMatches, [
    { from: firstAlpha, to: firstAlpha + 5, selected: true },
    { from: secondAlpha, to: secondAlpha + 5, selected: false },
  ])

  // Move selection to second match (simulating findNext)
  const nextState = state.update({
    selection: EditorSelection.single(secondAlpha, secondAlpha + 5),
  }).state
  assert.equal(searchHighlightsChanged(state, nextState, true), true)

  const w2 = getWidget(nextState)
  assert.ok(w2)
  assert.equal(w1.eq(w2), false, 'TableWidget.eq must detect selected match change')
  assert.deepEqual(w2.searchMatches, [
    { from: firstAlpha, to: firstAlpha + 5, selected: false },
    { from: secondAlpha, to: secondAlpha + 5, selected: true },
  ])
})

test('livePreview highlights search matches in fenced code language badges and expands hidden link URLs', () => {
  const doc = [
    'Intro',
    '',
    '```typescript',
    'const x = 1',
    '```',
    '',
    'See [docs](https://typescript.org) for details.',
  ].join('\n')

  const state = createStateWithSearch(doc, 'typescript')
  const tree = ensureSyntaxTree(state, doc.length, 1000) ?? undefined
  const decos = buildLivePreviewDecorations(state, [{ from: 0, to: doc.length }], tree)

  let langWidget: CodeLangWidget | null = null
  const urlFrom = doc.indexOf('https://typescript.org')
  let urlHidden = false

  decos.between(0, doc.length, (from, to, value) => {
    const spec = value.spec as { widget?: unknown; class?: string }
    if (spec.widget instanceof CodeLangWidget) {
      langWidget = spec.widget
    }
    if (!spec.class && !spec.widget && from <= urlFrom && to > urlFrom) {
      urlHidden = true
    }
  })

  assert.ok(langWidget, 'expected CodeLangWidget for fenced code language')
  assert.deepEqual((langWidget as CodeLangWidget).matches, [
    { from: 0, to: 'typescript'.length, selected: false },
  ])
  assert.equal(urlHidden, false, 'link URL containing a search match should be expanded so it is highlighted')

  withMockDocument(() => {
    const dom = (langWidget as CodeLangWidget).toDOM() as unknown as MockNode
    const spans = collectMatchSpans(dom)
    assert.deepEqual(spans, [{ text: 'typescript', selected: false }])
  })
})

test('appendHighlightedText splits plain text around multiple matches cleanly', () => {
  withMockDocument(() => {
    const container = createMockElement('span')
    appendHighlightedText(container as unknown as HTMLElement, 'ab cd ab', 0, [
      { from: 0, to: 2, selected: false },
      { from: 6, to: 8, selected: true },
    ])
    assert.equal(flattenText(container), 'ab cd ab')
    assert.deepEqual(collectMatchSpans(container), [
      { text: 'ab', selected: false },
      { text: 'ab', selected: true },
    ])
  })
})

test('collectSearchMatches and tablePreviewField highlight multiline matches spanning a table boundary', () => {
  const doc = ['Intro heading', '', '| Name | Value |', '| --- | --- |', '| Alpha | Beta |', '', 'Outro'].join('\n')
  const queryText = 'Intro heading\n\n| Name'
  const matchFrom = doc.indexOf(queryText)
  const matchTo = matchFrom + queryText.length

  const state = createStateWithSearch(doc, queryText, {
    selection: { from: matchFrom, to: matchTo },
    extraExtensions: [tablePreviewField],
  })
  ensureSyntaxTree(state, doc.length, 1000)

  let widget: TableWidget | null = null
  state.field(tablePreviewField).between(0, doc.length, (_from, _to, value) => {
    const spec = value.spec as { widget?: unknown }
    if (spec.widget instanceof TableWidget) widget = spec.widget
  })

  assert.ok(widget, 'expected TableWidget decoration')
  assert.deepEqual((widget as TableWidget).searchMatches, [
    { from: matchFrom, to: matchTo, selected: true },
  ])

  const parsed = parseMarkdownTable((widget as TableWidget).source, (widget as TableWidget).from)
  assert.ok(parsed)
  const headerMatches = mapRawTableCellMatches(
    (widget as TableWidget).source,
    (widget as TableWidget).from,
    parsed.headers[0],
    (widget as TableWidget).searchMatches
  )
  assert.deepEqual(headerMatches, [{ from: 0, to: 'Name'.length, selected: true }])
})

test('appendInlineMarkdown applies selected highlight when a subsequent occurrence in a link URL is selected', () => {
  withMockDocument(() => {
    const cellText = '[site](https://foo.test/foo)'
    const firstFoo = cellText.indexOf('foo')
    const secondFoo = cellText.lastIndexOf('foo')

    const container = createMockElement('td')
    appendInlineMarkdown(container as unknown as HTMLElement, cellText, [
      { from: firstFoo, to: firstFoo + 3, selected: false },
      { from: secondFoo, to: secondFoo + 3, selected: true },
    ])

    const spans = collectMatchSpans(container)
    assert.deepEqual(spans, [{ text: 'site', selected: true }])
  })
})

test('TableWidget.coordsAt returns exact selected match and cell rects, and pans wide tables horizontally', () => {
  withMockDocument(() => {
    const tableSource = '| Name | Note |\n| --- | --- |\n| Alpha | Target |'
    const tableFrom = 100
    const targetRelFrom = tableSource.indexOf('Target')
    const targetRelTo = targetRelFrom + 'Target'.length
    const alphaRelFrom = tableSource.indexOf('Alpha')

    const prevRaf = globalThis.requestAnimationFrame
    const queuedFrames: FrameRequestCallback[] = []
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedFrames.push(cb)
      return queuedFrames.length
    }) as typeof requestAnimationFrame

    try {
      const widget = new TableWidget(tableSource, tableFrom, tableFrom + tableSource.length, [
        { from: tableFrom + targetRelFrom, to: tableFrom + targetRelTo, selected: true },
      ])
      const fakeView = { state: { readOnly: false } } as unknown as EditorView
      const dom = widget.toDOM(fakeView) as unknown as MockNode
      const scrollBox = dom.querySelector('.cm-live-table-scroll')
      const selectedEl = dom.querySelector('.cm-searchMatch-selected')
      assert.ok(scrollBox, 'expected scrollBox')
      assert.ok(selectedEl, 'expected selected match span inside newly mounted table')

      // Give the selected match span distinct coordinates far down and right in a tall/wide table
      scrollBox.clientWidth = 400
      scrollBox.scrollWidth = 1000
      scrollBox.getBoundingClientRect = () => ({ left: 0, right: 400, top: 0, bottom: 2000, width: 400, height: 2000 })
      selectedEl.getBoundingClientRect = () => ({ left: 720, right: 780, top: 1450, bottom: 1470, width: 60, height: 20 })

      // CodeMirror queries coordsAt with offset relative to widget start (tableFrom)
      const matchCoords = widget.coordsAt(dom as unknown as HTMLElement, targetRelFrom, 1)
      assert.deepEqual(matchCoords, { left: 720, right: 780, top: 1450, bottom: 1470 })

      // Querying a non-selected cell offset falls back to that cell's rect
      const alphaCellCoords = widget.coordsAt(dom as unknown as HTMLElement, alphaRelFrom, 0)
      assert.deepEqual(alphaCellCoords, { left: 0, right: 100, top: 0, bottom: 24 })

      // Post-layout rAF pans scrollBox horizontally without calling vertical scrollIntoView
      assert.equal(scrollBox.scrollLeft, 0)
      for (const cb of queuedFrames.splice(0)) cb(0)
      assert.equal(scrollBox.scrollLeft, 780 - (400 - 16))
      assert.equal(selectedEl.scrollIntoViewCalls.length, 0)

      // Destroying before rAF fires should not pan scrollLeft
      const dom2 = widget.toDOM(fakeView) as unknown as MockNode
      const scrollBox2 = dom2.querySelector('.cm-live-table-scroll')
      const selectedEl2 = dom2.querySelector('.cm-searchMatch-selected')
      assert.ok(scrollBox2 && selectedEl2)
      scrollBox2.clientWidth = 400
      scrollBox2.scrollWidth = 1000
      scrollBox2.getBoundingClientRect = () => ({ left: 0, right: 400, top: 0, bottom: 2000, width: 400, height: 2000 })
      selectedEl2.getBoundingClientRect = () => ({ left: 720, right: 780, top: 1450, bottom: 1470, width: 60, height: 20 })
      widget.destroy(dom2 as unknown as HTMLElement)
      for (const cb of queuedFrames.splice(0)) cb(0)
      assert.equal(scrollBox2.scrollLeft, 0)
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }
  })
})

test('regex match cache is reused across selection changes without rescanning large documents', () => {
  const chunk = 'The quick brown fox jumps over the lazy dog.\n'
  const prefix = chunk.repeat(12000) // ~540k chars
  const doc = `${prefix}| Name | Value |\n| --- | --- |\n| FIND_1 | FIND_2 |\n`
  const firstFrom = doc.indexOf('FIND_1')
  const secondFrom = doc.indexOf('FIND_2')
  const tableFrom = doc.indexOf('| Name')

  const origGetCursor = SearchQuery.prototype.getCursor
  let getCursorCalls = 0
  SearchQuery.prototype.getCursor = function (...args) {
    getCursorCalls++
    return origGetCursor.apply(this, args)
  }

  try {
    const state1 = createStateWithSearch(doc, 'FIND_\\d', {
      regexp: true,
      selection: { from: firstFrom, to: firstFrom + 6 },
    })
    getCursorCalls = 0
    const m1 = collectSearchMatches(state1, tableFrom, doc.length)
    assert.deepEqual(m1, [
      { from: firstFrom, to: firstFrom + 6, selected: true },
      { from: secondFrom, to: secondFrom + 6, selected: false },
    ])
    assert.equal(getCursorCalls, 1, 'initial regex scan should invoke getCursor once')

    // Simulate Find Next (same doc + same regex query, different selection)
    const state2 = state1.update({
      selection: EditorSelection.single(secondFrom, secondFrom + 6),
    }).state

    const m2 = collectSearchMatches(state2, tableFrom, doc.length)
    assert.deepEqual(m2, [
      { from: firstFrom, to: firstFrom + 6, selected: false },
      { from: secondFrom, to: secondFrom + 6, selected: true },
    ])
    assert.equal(getCursorCalls, 1, 'selection change with same doc and query must reuse cached regex matches')

    // Changing the regex query on the same doc invalidates the cache and rescans once
    const state3 = state2.update({
      effects: setSearchQuery.of(new SearchQuery({ search: 'FIND_2', regexp: true })),
    }).state
    const m3 = collectSearchMatches(state3, tableFrom, doc.length)
    assert.deepEqual(m3, [{ from: secondFrom, to: secondFrom + 6, selected: true }])
    assert.equal(getCursorCalls, 2, 'changing regex query should trigger a fresh scan')
  } finally {
    SearchQuery.prototype.getCursor = origGetCursor
  }
})

test('findPrevious selecting an overlapping occurrence (ana in banana) highlights the selected occurrence in a table', () => {
  const doc = '| Fruit | Note |\n| --- | --- |\n| banana | ok |'
  const bananaStart = doc.indexOf('banana')
  const secondAnaFrom = bananaStart + 3
  const secondAnaTo = bananaStart + 6

  let state = createStateWithSearch(doc, 'ana', {
    selection: { from: doc.length, to: doc.length },
    extraExtensions: [tablePreviewField],
  })
  ensureSyntaxTree(state, doc.length, 1000)

  const fakeView = {
    get state() {
      return state
    },
    plugin() {
      return null
    },
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      state = state.update(spec).state
    },
  } as unknown as EditorView

  const moved = findPrevious(fakeView)
  assert.equal(moved, true, 'expected findPrevious to find ana in banana')
  assert.equal(state.selection.main.from, secondAnaFrom)
  assert.equal(state.selection.main.to, secondAnaTo)

  let widget: TableWidget | null = null
  state.field(tablePreviewField).between(0, doc.length, (_from, _to, value) => {
    const spec = value.spec as { widget?: unknown }
    if (spec.widget instanceof TableWidget) widget = spec.widget
  })

  assert.ok(widget, 'expected TableWidget decoration')
  assert.deepEqual((widget as TableWidget).searchMatches, [
    { from: secondAnaFrom, to: secondAnaTo, selected: true },
  ])

  const parsed = parseMarkdownTable((widget as TableWidget).source, (widget as TableWidget).from)
  assert.ok(parsed)
  const cellMatches = mapRawTableCellMatches(
    (widget as TableWidget).source,
    (widget as TableWidget).from,
    parsed.rows[0][0],
    (widget as TableWidget).searchMatches
  )
  assert.deepEqual(cellMatches, [{ from: 3, to: 6, selected: true }])

  withMockDocument(() => {
    const td = createMockElement('td')
    appendInlineMarkdown(td as unknown as HTMLElement, 'banana', cellMatches)
    assert.equal(flattenText(td), 'banana')
    assert.deepEqual(collectMatchSpans(td), [{ text: 'ana', selected: true }])
  })
})

test('TableWidget.coordsAt resolves each selected match rect accurately when multiple matches are selected', () => {
  withMockDocument(() => {
    const tableSource = '| Name | Note |\n| --- | --- |\n| Alpha | Alpha Alpha |'
    const firstRel = tableSource.indexOf('Alpha')
    const secondRel = tableSource.indexOf('Alpha', firstRel + 1)
    const thirdRel = tableSource.indexOf('Alpha', secondRel + 1)

    const widget = new TableWidget(tableSource, 0, tableSource.length, [
      { from: firstRel, to: firstRel + 5, selected: true },
      { from: secondRel, to: secondRel + 5, selected: true },
      { from: thirdRel, to: thirdRel + 5, selected: true },
    ])
    const fakeView = { state: { readOnly: false } } as unknown as EditorView
    const dom = widget.toDOM(fakeView) as unknown as MockNode
    const selectedSpans = dom.querySelectorAll('.cm-searchMatch-selected')
    assert.equal(selectedSpans.length, 3)

    const rect0 = { left: 10, right: 50, top: 100, bottom: 120, width: 40, height: 20 }
    const rect1 = { left: 210, right: 250, top: 100, bottom: 120, width: 40, height: 20 }
    const rect2 = { left: 260, right: 300, top: 100, bottom: 120, width: 40, height: 20 }
    selectedSpans[0].getBoundingClientRect = () => rect0
    selectedSpans[1].getBoundingClientRect = () => rect1
    selectedSpans[2].getBoundingClientRect = () => rect2

    assert.deepEqual(widget.coordsAt(dom as unknown as HTMLElement, firstRel, 0), {
      left: 10,
      right: 50,
      top: 100,
      bottom: 120,
    })
    assert.deepEqual(widget.coordsAt(dom as unknown as HTMLElement, secondRel, 0), {
      left: 210,
      right: 250,
      top: 100,
      bottom: 120,
    })
    assert.deepEqual(widget.coordsAt(dom as unknown as HTMLElement, thirdRel, 0), {
      left: 260,
      right: 300,
      top: 100,
      bottom: 120,
    })
  })
})

test('regex selection validation preserves surrounding document context (no false positives for $, \\b, lookarounds)', () => {
  const doc = '| Word |\n| --- |\n| banana |'
  const banFrom = doc.indexOf('banana')
  const banTo = banFrom + 3

  for (const pattern of ['ban$', 'ban\\b', 'ban(?!ana)']) {
    const state = createStateWithSearch(doc, pattern, {
      regexp: true,
      selection: { from: banFrom, to: banTo },
    })
    assert.deepEqual(
      collectSearchMatches(state, 0, doc.length),
      [],
      `selecting "ban" in "banana" must not match /${pattern}/`
    )
  }

  // Also verify negative lookbehind across a multiline regex doesn't falsely match
  const multiDoc = 'banana\nfoo'
  const anaNewlineFrom = 3
  const anaNewlineTo = 7
  const stateMulti = createStateWithSearch(multiDoc, '(?<!n)ana\\n', {
    regexp: true,
    selection: { from: anaNewlineFrom, to: anaNewlineTo },
  })
  assert.deepEqual(collectSearchMatches(stateMulti, 0, multiDoc.length), [])

  // Genuine overlapping lookbehind match still highlights when selected
  const anaFrom = banFrom + 3
  const anaTo = banFrom + 6
  const validState = createStateWithSearch(doc, '(?<=ban)ana', {
    regexp: true,
    selection: { from: anaFrom, to: anaTo },
  })
  assert.deepEqual(collectSearchMatches(validState, 0, doc.length), [
    { from: anaFrom, to: anaTo, selected: true },
  ])
})

test('TableWidget.coordsAt resolves exact match rects when matches span Markdown formatting', () => {
  withMockDocument(() => {
    const tableSource = '| Text |\n| --- |\n| foo **bar** and foo **bar** |'
    const firstRel = tableSource.indexOf('foo **bar**')
    const secondRel = tableSource.lastIndexOf('foo **bar**')
    const matchLen = 'foo **bar**'.length

    const widget = new TableWidget(tableSource, 0, tableSource.length, [
      { from: firstRel, to: firstRel + matchLen, selected: true },
      { from: secondRel, to: secondRel + matchLen, selected: true },
    ])
    const fakeView = { state: { readOnly: false } } as unknown as EditorView
    const dom = widget.toDOM(fakeView) as unknown as MockNode
    const selectedSpans = dom.querySelectorAll('.cm-searchMatch-selected')
    // Each `foo **bar**` produces 2 spans (`foo ` + `bar`), so 4 spans total
    assert.equal(selectedSpans.length, 4)

    selectedSpans[0].getBoundingClientRect = () => ({ left: 10, right: 30, top: 50, bottom: 70, width: 20, height: 20 })
    selectedSpans[1].getBoundingClientRect = () => ({ left: 30, right: 55, top: 50, bottom: 70, width: 25, height: 20 })
    selectedSpans[2].getBoundingClientRect = () => ({ left: 110, right: 130, top: 50, bottom: 70, width: 20, height: 20 })
    selectedSpans[3].getBoundingClientRect = () => ({ left: 130, right: 155, top: 50, bottom: 70, width: 25, height: 20 })

    // First match resolves to union of spans 0 and 1
    assert.deepEqual(widget.coordsAt(dom as unknown as HTMLElement, firstRel, 0), {
      left: 10,
      right: 55,
      top: 50,
      bottom: 70,
    })
    // Second match resolves to union of spans 2 and 3 (NOT span 1)
    assert.deepEqual(widget.coordsAt(dom as unknown as HTMLElement, secondRel, 0), {
      left: 110,
      right: 155,
      top: 50,
      bottom: 70,
    })
  })
})

test('changing literal query after 500 selections in a 100k-char doc stays fast and respects wholeWord', () => {
  const row = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.\n'
  const doc = row.repeat(1000) // ~107k chars
  const ranges = []
  for (let i = 0; i < 500; i++) {
    const start = i * row.length
    ranges.push(EditorSelection.range(start, start + 5))
  }

  let state = createStateWithSearch(doc, 'NOMATCH_QUERY', {
    extraExtensions: [EditorState.allowMultipleSelections.of(true)],
  })
  state = state.update({
    selection: EditorSelection.create(ranges),
  }).state

  const startMs = performance.now()
  const matches = collectSearchMatches(state, 0, doc.length)
  const elapsedMs = performance.now() - startMs

  assert.deepEqual(matches, [])
  assert.ok(elapsedMs < 100, `expected <100ms for 500 unmatched selections on 107k doc, took ${elapsedMs.toFixed(1)}ms`)

  // Literal wholeWord validation still checks surrounding context
  const wordDoc = 'banana'
  let wordState = createStateWithSearch(wordDoc, 'ban', {
    selection: { from: 0, to: 3 },
  })
  wordState = wordState.update({
    effects: setSearchQuery.of(new SearchQuery({ search: 'ban', wholeWord: true })),
  }).state
  assert.deepEqual(collectSearchMatches(wordState, 0, wordDoc.length), [])
})

test('long regex lookarounds beyond 250 chars do not produce false positives', () => {
  const filler = 'x'.repeat(600)
  const doc = `banana\n${filler}\nEND`
  const state = createStateWithSearch(doc, 'banana(?![\\s\\S]*END)', {
    regexp: true,
    selection: { from: 0, to: 6 },
  })
  assert.deepEqual(collectSearchMatches(state, 0, doc.length), [])
})

test('collectSearchMatches and tablePreviewField highlight long multiline regex matches starting >300 chars before a table', () => {
  const filler = 'Lorem ipsum dolor sit amet. '.repeat(15) // 420 chars before the table
  const doc = ['START_MARKER', filler, '', '| Name | Value |', '| --- | --- |', '| Alpha | Beta |'].join('\n')
  const matchFrom = doc.indexOf('START_MARKER')
  const matchTo = doc.indexOf('Name') + 'Name'.length
  assert.ok(doc.indexOf('| Name') - matchFrom > 350, 'match must start >350 chars before table')

  const state = createStateWithSearch(doc, 'START_MARKER[\\s\\S]*?Name', {
    regexp: true,
    selection: { from: matchFrom, to: matchTo },
    extraExtensions: [tablePreviewField],
  })
  ensureSyntaxTree(state, doc.length, 1000)

  let widget: TableWidget | null = null
  state.field(tablePreviewField).between(0, doc.length, (_from, _to, value) => {
    const spec = value.spec as { widget?: unknown }
    if (spec.widget instanceof TableWidget) widget = spec.widget
  })

  assert.ok(widget, 'expected TableWidget decoration')
  assert.deepEqual((widget as TableWidget).searchMatches, [
    { from: matchFrom, to: matchTo, selected: true },
  ])

  const parsed = parseMarkdownTable((widget as TableWidget).source, (widget as TableWidget).from)
  assert.ok(parsed)
  const headerMatches = mapRawTableCellMatches(
    (widget as TableWidget).source,
    (widget as TableWidget).from,
    parsed.headers[0],
    (widget as TableWidget).searchMatches
  )
  assert.deepEqual(headerMatches, [{ from: 0, to: 'Name'.length, selected: true }])
})

test('mapRawTableCellMatches scales cleanly on a 2000-row table with ~24000 matches', () => {
  const lines = ['| a a a | a a a | a a a | a a a |', '| --- | --- | --- | --- |']
  for (let i = 0; i < 2000; i++) {
    lines.push('| a a a | a a a | a a a | a a a |')
  }
  const tableSource = lines.join('\n')
  const parsed = parseMarkdownTable(tableSource, 0)
  assert.ok(parsed)

  const state = createStateWithSearch(tableSource, 'a')
  const tableMatches = collectSearchMatches(state, 0, tableSource.length)
  assert.equal(tableMatches.length, 24012)

  const startMs = performance.now()
  let totalMapped = 0
  for (const cell of parsed.headers) {
    totalMapped += mapRawTableCellMatches(tableSource, 0, cell, tableMatches).length
  }
  for (const row of parsed.rows) {
    for (const cell of row) {
      totalMapped += mapRawTableCellMatches(tableSource, 0, cell, tableMatches).length
    }
  }
  const elapsedMs = performance.now() - startMs

  assert.equal(totalMapped, 24012)
  assert.ok(elapsedMs < 250, `expected <250ms for 2000-row table mapping, took ${elapsedMs.toFixed(1)}ms`)
})
