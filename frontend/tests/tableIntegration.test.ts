import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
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
