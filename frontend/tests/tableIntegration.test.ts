import test from 'node:test'
import assert from 'node:assert/strict'
import { history, isolateHistory } from '@codemirror/commands'
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import { type EditorView } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { tablePreviewField, tablePreviewTheme, TableWidget } from '../src/editor/tableWidget.ts'
import {
  buildAppendRowChange,
  buildCellChange,
  buildDeleteColumnChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildInsertRowChange,
  buildSetColumnAlignmentChange,
  parseMarkdownTable,
} from '../src/editor/tableModel.ts'

function collectTableWidgets(state: EditorState): Array<{ from: number; to: number; widget: TableWidget }> {
  const decos = state.field(tablePreviewField)
  const items: Array<{ from: number; to: number; widget: TableWidget }> = []
  decos.between(0, state.doc.length, (from, to, value) => {
    const widget = value.spec.widget
    if (widget instanceof TableWidget) {
      items.push({ from, to, widget })
    }
  })
  return items
}

test('inserting text above a table keeps widget offsets synchronized when editing a cell', () => {
  const initialDoc = [
    '# Title',
    '',
    '| A | B |',
    '| --- | --- |',
    '| x | y |',
  ].join('\n')

  let state = EditorState.create({
    doc: initialDoc,
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  const before = collectTableWidgets(state)
  assert.equal(before.length, 1)

  // Insert text above the table, shifting all table offsets forward
  state = state.update({
    changes: { from: 0, to: 0, insert: 'Intro paragraph\n\n' },
  }).state

  const afterInsert = collectTableWidgets(state)
  assert.equal(afterInsert.length, 1)
  const { from, to, widget } = afterInsert[0]
  assert.equal(widget.from, from)
  assert.equal(widget.to, to)

  // Edit the first body cell (`x` -> `Z`) using the widget's source and offsets
  const parsed = parseMarkdownTable(widget.source, widget.from)
  assert.ok(parsed)
  const change = buildCellChange(parsed, 1, 0, 'Z')
  assert.ok(change)

  state = state.update({ changes: change }).state

  assert.equal(
    state.doc.toString(),
    [
      'Intro paragraph',
      '',
      '# Title',
      '',
      '| A | B |',
      '| --- | --- |',
      '| Z | y |',
    ].join('\n')
  )
})

test('inserting an opening code fence several lines above a table removes stale table decorations', () => {
  const initialDoc = [
    'Line 1',
    'Line 2',
    'Line 3',
    'Line 4',
    '',
    '| A | B |',
    '| --- | --- |',
    '| x | y |',
  ].join('\n')

  let state = EditorState.create({
    doc: initialDoc,
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  assert.equal(collectTableWidgets(state).length, 1)

  // Insert an opening fenced code block several lines above the table
  state = state.update({
    changes: { from: 0, to: 0, insert: '```markdown\n' },
  }).state

  assert.equal(collectTableWidgets(state).length, 0)

  // Closing the fence above the table restores the table decoration
  const line2End = state.doc.line(2).to
  state = state.update({
    changes: { from: line2End, to: line2End, insert: '\n```' },
  }).state

  const restored = collectTableWidgets(state)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].widget.from, restored[0].from)
  assert.equal(restored[0].widget.to, restored[0].to)
})

test('consecutive edits to the first header cell of a pipe-less table never add leading spaces or break the table', () => {
  let state = EditorState.create({
    doc: ['a | b', '--- | ---', 'x | y'].join('\n'),
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  for (const typed of ['t', 'te', 'tes', 'test', 'testi', 'testin', 'testing']) {
    const widgets = collectTableWidgets(state)
    assert.equal(widgets.length, 1, `table should remain rendered before typing "${typed}"`)
    const { widget } = widgets[0]
    const parsed = parseMarkdownTable(widget.source, widget.from)
    assert.ok(parsed)
    const change = buildCellChange(parsed, 0, 0, typed)
    assert.ok(change)
    state = state.update({ changes: change }).state
  }

  assert.equal(collectTableWidgets(state).length, 1)
  assert.equal(state.doc.toString(), ['testing | b', '--- | ---', 'x | y'].join('\n'))

  // Also verify consecutive edits to the last cell without a trailing pipe
  for (const typed of ['y1', 'y12', 'y123', 'y1234']) {
    const widgets = collectTableWidgets(state)
    assert.equal(widgets.length, 1)
    const { widget } = widgets[0]
    const parsed = parseMarkdownTable(widget.source, widget.from)
    assert.ok(parsed)
    const change = buildCellChange(parsed, 1, 1, typed)
    assert.ok(change)
    state = state.update({ changes: change }).state
  }

  assert.equal(collectTableWidgets(state).length, 1)
  assert.equal(state.doc.toString(), ['testing | b', '--- | ---', 'x | y1234'].join('\n'))
})

test('adding/removing rows and columns and changing alignments keeps table widget synchronized', () => {
  const initialDoc = [
    '# Notes',
    '',
    '| Col 1 | Col 2 |',
    '| --- | --- |',
    '| a | b |',
  ].join('\n')

  let state = EditorState.create({
    doc: initialDoc,
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  const getParsed = () => {
    const widgets = collectTableWidgets(state)
    assert.equal(widgets.length, 1)
    const { from, to, widget } = widgets[0]
    assert.equal(widget.from, from)
    assert.equal(widget.to, to)
    const parsed = parseMarkdownTable(widget.source, widget.from)
    assert.ok(parsed)
    return parsed
  }

  // Add a column at the end
  const addCol = buildInsertColumnChange(getParsed(), 2)
  assert.ok(addCol)
  state = state.update({ changes: addCol }).state
  assert.equal(getParsed().colCount, 3)

  // Set right alignment on the new column
  const alignRight = buildSetColumnAlignmentChange(getParsed(), 2, 'right')
  assert.ok(alignRight)
  state = state.update({ changes: alignRight }).state
  assert.deepEqual(getParsed().alignments, [null, null, 'right'])

  // Insert a row below header
  const addRow = buildInsertRowChange(getParsed(), 1)
  assert.ok(addRow)
  state = state.update({ changes: addRow }).state
  assert.equal(getParsed().rows.length, 2)

  // Delete original body row (now row 2)
  const delRow = buildDeleteRowChange(getParsed(), 2)
  assert.ok(delRow)
  state = state.update({ changes: delRow }).state
  assert.equal(getParsed().rows.length, 1)

  // Delete middle column
  const delCol = buildDeleteColumnChange(getParsed(), 1)
  assert.ok(delCol)
  state = state.update({ changes: delCol }).state

  const finalParsed = getParsed()
  assert.equal(finalParsed.colCount, 2)
  assert.deepEqual(finalParsed.alignments, [null, 'right'])
  assert.equal(
    state.doc.toString(),
    [
      '# Notes',
      '',
      '| Col 1 |  |',
      '| --- | ---: |',
      '|  |  |',
    ].join('\n')
  )
})

test('editing a table cell does not switch font to monospace', () => {
  // Inspect compiled CSS rules from tablePreviewTheme
  const rulesText = JSON.stringify(tablePreviewTheme)
  assert.ok(
    !rulesText.includes('font-mono') && !rulesText.includes('monospace'),
    'tablePreviewTheme should not override cell font to monospace while editing'
  )
})

test('appending a row and adding a column to a blockquoted header-only table preserves blockquote prefix', () => {
  const initialDoc = [
    '> | A | B |',
    '> | --- | --- |',
  ].join('\n')

  let state = EditorState.create({
    doc: initialDoc,
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  const widgets = collectTableWidgets(state)
  assert.equal(widgets.length, 1)
  const { widget } = widgets[0]
  // CodeMirror's Lezer parser excludes the leading `> ` on line 0 from the Table node
  assert.equal(widget.from, 2)

  const parsed = parseMarkdownTable(widget.source, widget.from)
  assert.ok(parsed)

  // Append a body row -> must preserve `> ` from the delimiter row
  const appendChange = buildAppendRowChange(parsed)
  state = state.update({ changes: appendChange }).state
  assert.equal(
    state.doc.toString(),
    [
      '> | A | B |',
      '> | --- | --- |',
      '> |  |  |',
    ].join('\n')
  )
  assert.equal(collectTableWidgets(state).length, 1)

  // Insert a column -> must not duplicate `> ` on line 0 and must preserve `> ` on lines 1 and 2
  const widgets2 = collectTableWidgets(state)
  const parsed2 = parseMarkdownTable(widgets2[0].widget.source, widgets2[0].widget.from)
  assert.ok(parsed2)
  const addCol = buildInsertColumnChange(parsed2, 2)
  assert.ok(addCol)
  state = state.update({ changes: addCol }).state
  assert.equal(
    state.doc.toString(),
    [
      '> | A | B |  |',
      '> | --- | --- | --- |',
      '> |  |  |  |',
    ].join('\n')
  )
  assert.equal(collectTableWidgets(state).length, 1)
})

test('table block widget uses padding rather than vertical margin so CodeMirror hit-testing stays aligned', () => {
  const rulesText = JSON.stringify(tablePreviewTheme)
  const match = rulesText.match(/\.cm-live-table-wrap\s*\{[^}]*\}/)
  assert.ok(match, 'expected .cm-live-table-wrap rule in tablePreviewTheme')
  const wrapRule = match[0]
  assert.match(wrapRule, /margin:\s*0\b/)
  assert.match(wrapRule, /padding:\s*20px 0\b/)
})

test('table preview theme uses fixed layout and allows header wrapping for balanced column widths', () => {
  const rulesText = JSON.stringify(tablePreviewTheme)
  const tableMatch = rulesText.match(/\.cm-live-table\s*\{[^}]*\}/)
  assert.ok(tableMatch, 'expected .cm-live-table rule in tablePreviewTheme')
  assert.match(tableMatch[0], /table-layout:\s*fixed\b/)

  const thMatch = rulesText.match(/\.cm-live-table th\s*\{[^}]*\}/)
  assert.ok(thMatch, 'expected .cm-live-table th rule in tablePreviewTheme')
  assert.doesNotMatch(thMatch[0], /white-space:\s*nowrap\b/)
})

test('entering Markdown block syntax in pipe-less table cells adds outer pipe and preserves table', () => {
  // 1. Typing `# title` keystroke-by-keystroke into the first header cell
  let headerState = EditorState.create({
    doc: ['a | b', '--- | ---', 'x | y'].join('\n'),
    extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
  })

  for (const typed of ['#', '# ', '# t', '# title']) {
    const widgets = collectTableWidgets(headerState)
    assert.equal(widgets.length, 1, `table should remain rendered before "${typed}"`)
    const parsed = parseMarkdownTable(widgets[0].widget.source, widgets[0].widget.from)
    assert.ok(parsed)
    const change = buildCellChange(parsed, 0, 0, typed)
    if (change) {
      headerState = headerState.update({ changes: change }).state
    }
  }

  assert.equal(collectTableWidgets(headerState).length, 1)
  assert.equal(headerState.doc.toString(), ['| # title | b', '--- | ---', 'x | y'].join('\n'))

  // 2. Entering block-interrupting prefixes into the first body cell of a pipe-less table
  for (const value of ['- item', '> 10', '+ plus', '* star', '1. ordered', '```js', '---', '<div>']) {
    let bodyState = EditorState.create({
      doc: ['a | b', '--- | ---', 'x | y'].join('\n'),
      extensions: [markdown({ base: markdownLanguage }), tablePreviewField],
    })
    const widgets = collectTableWidgets(bodyState)
    assert.equal(widgets.length, 1)
    const parsed = parseMarkdownTable(widgets[0].widget.source, widgets[0].widget.from)
    assert.ok(parsed)

    const change = buildCellChange(parsed, 1, 0, value)
    assert.ok(change)
    bodyState = bodyState.update({ changes: change }).state

    const after = collectTableWidgets(bodyState)
    assert.equal(after.length, 1, `table should remain valid after body cell "${value}"`)
    const reparsed = parseMarkdownTable(after[0].widget.source, after[0].widget.from)
    assert.ok(reparsed)
    assert.equal(reparsed.rows.length, 1, `body row should remain in table for "${value}"`)
    assert.equal(reparsed.rows[0][0].text, value)
    assert.equal(reparsed.rows[0][1].text, 'y')
  }
})

type EventHandler = (event: Record<string, unknown>) => void

class MockElement {
  tagName: string
  children: MockElement[] = []
  parentNode: MockElement | null = null
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  listeners = new Map<string, Set<EventHandler>>()
  classes = new Set<string>()
  value = ''
  rows = 1
  disabled = false
  tabIndex = 0
  type = ''
  title = ''
  scrollHeight = 20
  clientWidth = 400
  scrollWidth = 400
  scrollLeft = 0
  offsetWidth = 100
  offsetHeight = 24
  selectionStart = 0
  selectionEnd = 0
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase()
  }

  get className() {
    return Array.from(this.classes).join(' ')
  }

  set className(val: string) {
    this.classes = new Set(val.split(/\s+/).filter(Boolean))
  }

  classList = {
    add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
    toggle: (name: string, force?: boolean) => {
      if (force === true) this.classes.add(name)
      else if (force === false) this.classes.delete(name)
      else if (this.classes.has(name)) this.classes.delete(name)
      else this.classes.add(name)
    },
    contains: (name: string) => this.classes.has(name),
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text
    return this.children.map((c) => c.textContent).join('')
  }

  set textContent(val: string) {
    this.children = []
    this._text = val
  }

  appendChild(child: MockElement) {
    if (child.parentNode) {
      child.remove()
    }
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes: MockElement[]) {
    for (const node of nodes) {
      this.appendChild(node)
    }
  }

  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    if (idx >= 0) this.parentNode.children.splice(idx, 1)
    this.parentNode = null
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value)
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null
  }

  addEventListener(type: string, handler: EventHandler) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(handler)
  }

  removeEventListener(type: string, handler: EventHandler) {
    this.listeners.get(type)?.delete(handler)
  }

  dispatchEvent(type: string, event: Record<string, unknown> = {}) {
    const payload = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    }
    for (const handler of Array.from(this.listeners.get(type) ?? [])) {
      handler(payload)
    }
  }

  focus() {}
  scrollIntoView() {}

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }

  getBoundingClientRect() {
    return { left: 0, right: 100, top: 0, bottom: 24, width: 100, height: 24 }
  }

  findAll(predicate: (el: MockElement) => boolean, out: MockElement[] = []): MockElement[] {
    for (const child of this.children) {
      if (predicate(child)) out.push(child)
      child.findAll(predicate, out)
    }
    return out
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): MockElement[] {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1)
      return this.findAll((el) => el.classes.has(cls))
    }
    const tag = selector.toLowerCase()
    return this.findAll((el) => el.tagName === tag)
  }
}

function withMockTableDom<T>(fn: () => T): T {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  ;(globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MockElement(tag),
    createElementNS: (_ns: string, tag: string) => new MockElement(tag),
    createTextNode: (text: string) => {
      const el = new MockElement('#text')
      el.textContent = text
      return el
    },
  }
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  try {
    return fn()
  } finally {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
  }
}

test('undo/redo (Ctrl/Cmd + Z) inside Live Mode table cell editor reverts typing and inline formatting', () => {
  withMockTableDom(() => {
    const initialDoc = ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null

    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    const initialWidgets = collectTableWidgets(state)
    assert.equal(initialWidgets.length, 1)
    currentWidget = initialWidgets[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    // Click body cell (1, 0) ("hello") to enter edit mode
    const cells = currentDom.querySelectorAll('td')
    assert.equal(cells.length, 2)
    cells[0].dispatchEvent('mousedown')

    const input = currentDom.querySelector('textarea')
    assert.ok(input, 'expected textarea cell editor')
    assert.equal(input.value, 'hello')

    // Type a trailing space — updateDOM must NOT strip it while syncing
    input.value = 'hello '
    input.dispatchEvent('input')
    assert.equal(input.value, 'hello ')

    // Continue typing "there"
    input.value = 'hello there'
    input.dispatchEvent('input')
    assert.equal(state.doc.toString(), ['| A | B |', '| --- | --- |', '| hello there | world |'].join('\n'))

    // Select "there" (6..11) and apply bold with Ctrl+B
    input.setSelectionRange(6, 11)
    input.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello **there**')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello **there** | world |'].join('\n')
    )

    // Press Ctrl+Z: should undo ONLY the bold formatting, keeping "hello there"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello there')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello there | world |'].join('\n')
    )

    // Press Cmd+Z (macOS): should undo typing back to "hello"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    )

    // Press Ctrl+Y: redo typing -> "hello there"
    input.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello there')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello there | world |'].join('\n')
    )

    // Press Cmd+Shift+Z: redo bold -> "hello **there**"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: false, metaKey: true, shiftKey: true, altKey: false })
    assert.equal(input.value, 'hello **there**')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello **there** | world |'].join('\n')
    )

    // Move to cell (1, 1) ("world"), edit it, then undo twice to verify previous cell also refreshes
    cells[1].dispatchEvent('mousedown')
    const input2 = currentDom.querySelector('textarea')
    assert.ok(input2)
    assert.equal(input2.value, 'world')

    input2.value = 'planet'
    input2.dispatchEvent('input')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello **there** | planet |'].join('\n')
    )

    // First Ctrl+Z reverts cell (1, 1) to "world"
    input2.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input2.value, 'world')

    // Second Ctrl+Z reverts cell (1, 0) from "hello **there**" to "hello there" and updates its rendered DOM
    input2.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello there | world |'].join('\n')
    )
    assert.equal(cells[0].textContent, 'hello there')
  })
})

test('undo after typing a trailing space in a table cell reverts the space instead of an unrelated document edit', () => {
  withMockTableDom(() => {
    const initialDoc = ['Intro', '', '| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    // Make an unrelated edit above the table first
    state = state.update({
      changes: { from: 5, to: 5, insert: ' edited' },
    }).state
    assert.ok(state.doc.toString().startsWith('Intro edited\n\n'))

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')
    cells[0].dispatchEvent('mousedown')
    const input = currentDom.querySelector('textarea')!
    assert.equal(input.value, 'hello')

    // Type a trailing space (not synced to CodeMirror because table cells are trimmed)
    input.value = 'hello '
    input.dispatchEvent('input')
    assert.equal(input.value, 'hello ')

    // First Ctrl+Z must revert the trailing space WITHOUT undoing "Intro edited"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.ok(state.doc.toString().startsWith('Intro edited\n\n'))

    // Redo restores the trailing space
    input.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello ')

    // Undo twice: first reverts trailing space, second undoes "Intro edited" -> "Intro"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.ok(state.doc.toString().startsWith('Intro edited\n\n'))

    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.ok(state.doc.toString().startsWith('Intro\n\n'))

    // Redo twice: first redoes "Intro edited", second restores the trailing space "hello "
    input.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.ok(state.doc.toString().startsWith('Intro edited\n\n'))
    assert.equal(input.value, 'hello')

    input.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello ')
  })
})

test('pressing Escape after undoing a previous cell edit preserves the undone value', () => {
  withMockTableDom(() => {
    const initialDoc = ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')

    // First session: edit cell (1, 0) from "hello" to "updated" and exit via blur
    cells[0].dispatchEvent('mousedown')
    const input1 = currentDom.querySelector('textarea')!
    input1.value = 'updated'
    input1.dispatchEvent('input')
    input1.dispatchEvent('blur')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| updated | world |'].join('\n')
    )

    // Second session: re-enter cell (1, 0), undo back to "hello", redo back to "updated", then press Escape -> keeps "updated"
    cells[0].dispatchEvent('mousedown')
    const inputUndoRedo = currentDom.querySelector('textarea')!
    assert.equal(inputUndoRedo.value, 'updated')

    inputUndoRedo.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(inputUndoRedo.value, 'hello')

    inputUndoRedo.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(inputUndoRedo.value, 'updated')

    inputUndoRedo.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(currentDom.querySelector('textarea'), null)
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| updated | world |'].join('\n')
    )
    assert.equal(currentDom.querySelectorAll('td')[0].textContent, 'updated')

    // Third session: re-enter cell (1, 0), undo back to "hello", then press Escape -> keeps "hello"
    currentDom.querySelectorAll('td')[0].dispatchEvent('mousedown')
    const input2 = currentDom.querySelector('textarea')!
    assert.equal(input2.value, 'updated')

    input2.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input2.value, 'hello')

    input2.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(currentDom.querySelector('textarea'), null)
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    )
    assert.equal(currentDom.querySelectorAll('td')[0].textContent, 'hello')

    // Fourth session: edit was already undone BEFORE opening the cell; redo inside cell, then press Escape -> keeps "updated"
    currentDom.querySelectorAll('td')[0].dispatchEvent('mousedown')
    const inputRedoAfterExternalUndo = currentDom.querySelector('textarea')!
    assert.equal(inputRedoAfterExternalUndo.value, 'hello')

    inputRedoAfterExternalUndo.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(inputRedoAfterExternalUndo.value, 'updated')

    inputRedoAfterExternalUndo.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(currentDom.querySelector('textarea'), null)
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| updated | world |'].join('\n')
    )
    assert.equal(currentDom.querySelectorAll('td')[0].textContent, 'updated')

    // Undo back to "hello" for the in-session cancel test below
    currentDom.querySelectorAll('td')[0].dispatchEvent('mousedown')
    currentDom.querySelector('textarea')!.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    currentDom.querySelector('textarea')!.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })

    // Fifth session: type "hello there", bold "there", undo bold, then press Escape -> cancels whole session back to "hello"
    currentDom.querySelectorAll('td')[0].dispatchEvent('mousedown')
    const input3 = currentDom.querySelector('textarea')!
    assert.equal(input3.value, 'hello')

    input3.value = 'hello there'
    input3.dispatchEvent('input')
    input3.setSelectionRange(6, 11)
    input3.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input3.value, 'hello **there**')

    input3.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input3.value, 'hello there')

    input3.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(currentDom.querySelector('textarea'), null)
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    )
    assert.equal(currentDom.querySelectorAll('td')[0].textContent, 'hello')
  })
})

test('Escape still cancels the full cell session when CodeMirror history prunes during editing', () => {
  withMockTableDom(() => {
    const initialDoc = ['Intro', '', '| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    // Create 119 isolated prior undo entries so the next edits trigger CodeMirror history pruning
    for (let i = 0; i < 119; i++) {
      state = state.update({
        changes: { from: 0, to: 5, insert: i % 2 === 0 ? 'Intrx' : 'Intro' },
        annotations: [isolateHistory.of('full')],
      }).state
    }

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')
    cells[0].dispatchEvent('mousedown')
    const input = currentDom.querySelector('textarea')!
    assert.equal(input.value, 'hello')

    // Type "hello there", bold "there" (triggers history pruning), undo bold, then press Escape
    input.value = 'hello there'
    input.dispatchEvent('input')
    input.setSelectionRange(6, 11)
    input.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello **there**')

    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello there')

    input.dispatchEvent('keydown', { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(currentDom.querySelector('textarea'), null)
    assert.ok(state.doc.toString().endsWith('| hello | world |'))
    assert.equal(currentDom.querySelectorAll('td')[0].textContent, 'hello')
  })
})

test('applying bold while trailing whitespace exists undoes bold on first Ctrl+Z', () => {
  withMockTableDom(() => {
    const initialDoc = ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')
    cells[0].dispatchEvent('mousedown')
    const input = currentDom.querySelector('textarea')!
    assert.equal(input.value, 'hello')

    // Type trailing space, then select "hello" and press Ctrl+B
    input.value = 'hello '
    input.dispatchEvent('input')
    input.setSelectionRange(0, 5)
    input.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, '**hello** ')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| **hello** | world |'].join('\n')
    )

    // First Ctrl+Z must undo bold (the most recent operation), not just trim trailing whitespace
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    )
  })
})

test('undo/redo inside a table cell does not trigger scrollIntoView or jump to a stale cursor outside the table', () => {
  withMockTableDom(() => {
    const initialDoc = [
      'Top paragraph far above the table.',
      '',
      '| A | B |',
      '| --- | --- |',
      '| hello | world |',
    ].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      selection: { anchor: 0 },
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    const dispatchedTransactions: Transaction[] = []
    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        dispatchedTransactions.push(tr)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    const tableWidget = collectTableWidgets(state)[0]
    currentWidget = tableWidget.widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')
    cells[0].dispatchEvent('mousedown')
    const input = currentDom.querySelector('textarea')!
    input.value = 'hello updated'
    input.dispatchEvent('input')

    dispatchedTransactions.length = 0
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.equal(dispatchedTransactions.length, 1)
    assert.equal(dispatchedTransactions[0].scrollIntoView, false)
    assert.ok(
      state.selection.main.from >= tableWidget.from && state.selection.main.to <= tableWidget.to,
      'undo selection must stay inside the table instead of jumping back to pos 0'
    )

    dispatchedTransactions.length = 0
    input.dispatchEvent('keydown', { key: 'y', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello updated')
    assert.equal(dispatchedTransactions.length, 1)
    assert.equal(dispatchedTransactions[0].scrollIntoView, false)
  })
})

test('single-line paste in a table cell is isolated from preceding typing in undo history', () => {
  withMockTableDom(() => {
    const initialDoc = ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')
    cells[0].dispatchEvent('mousedown')
    const input = currentDom.querySelector('textarea')!
    assert.equal(input.value, 'hello')

    // Type "hello updated"
    input.value = 'hello updated'
    input.dispatchEvent('input', { inputType: 'insertText' })
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello updated | world |'].join('\n')
    )

    // Immediately paste " pasted" (single-line paste)
    input.value = 'hello updated pasted'
    input.dispatchEvent('input', { inputType: 'insertFromPaste' })
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello updated pasted | world |'].join('\n')
    )

    // First Ctrl+Z must undo only the paste -> "hello updated"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello updated')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello updated | world |'].join('\n')
    )

    // Second Ctrl+Z undoes the preceding typing -> "hello"
    input.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input.value, 'hello')
    assert.equal(
      state.doc.toString(),
      ['| A | B |', '| --- | --- |', '| hello | world |'].join('\n')
    )
  })
})

test('formatting shortcut reference links inside Live Mode table cells uses document-level LinkReference definitions', () => {
  withMockTableDom(() => {
    const initialDoc = [
      '| Ref | Plain |',
      '| --- | --- |',
      '| [id] | [TODO] |',
      '',
      '[id]: https://example.com',
    ].join('\n')

    let state = EditorState.create({
      doc: initialDoc,
      extensions: [history(), markdown({ base: markdownLanguage }), tablePreviewField],
    })

    let currentDom: MockElement | null = null
    let currentWidget: TableWidget | null = null
    const view = {
      get state() {
        return state
      },
      dispatch(spec: Transaction | TransactionSpec) {
        const tr = spec instanceof Transaction ? spec : state.update(spec)
        state = tr.state
        const widgets = collectTableWidgets(state)
        if (widgets.length === 1 && currentDom) {
          const nextWidget = widgets[0].widget
          const reused = nextWidget.updateDOM(currentDom as unknown as HTMLElement)
          if (!reused) {
            currentWidget?.destroy(currentDom as unknown as HTMLElement)
            currentDom = nextWidget.toDOM(view as unknown as EditorView) as unknown as MockElement
          }
          currentWidget = nextWidget
        }
      },
    }

    currentWidget = collectTableWidgets(state)[0].widget
    currentDom = currentWidget.toDOM(view as unknown as EditorView) as unknown as MockElement

    const cells = currentDom.querySelectorAll('td')

    // Format shortcut reference `[id]` in cell (1, 0) -> expands to `[**id**][id]`
    cells[0].dispatchEvent('mousedown')
    const input0 = currentDom.querySelector('textarea')!
    assert.equal(input0.value, '[id]')
    input0.setSelectionRange(1, 3)
    input0.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input0.value, '[**id**][id]')
    assert.equal(
      state.doc.toString(),
      ['| Ref | Plain |', '| --- | --- |', '| [**id**][id] | [TODO] |', '', '[id]: https://example.com'].join('\n')
    )

    // Undo reverts cleanly to `[id]`
    input0.dispatchEvent('keydown', { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input0.value, '[id]')

    // Format undefined `[TODO]` in cell (1, 1) -> stays `[**TODO**]` (NOT expanded)
    cells[1].dispatchEvent('mousedown')
    const input1 = currentDom.querySelector('textarea')!
    assert.equal(input1.value, '[TODO]')
    input1.setSelectionRange(1, 5)
    input1.dispatchEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })
    assert.equal(input1.value, '[**TODO**]')
  })
})
