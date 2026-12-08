import test from 'node:test'
import assert from 'node:assert/strict'
import { markdownLanguage } from '@codemirror/lang-markdown'
import {
  buildAppendRowChange,
  buildCellAndAppendRowChanges,
  buildCellChange,
  buildDeleteColumnChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildInsertRowChange,
  buildSetColumnAlignmentChange,
  combineTableChanges,
  escapeTableCell,
  parseMarkdownTable,
  unescapeTableCell,
  type TextChange,
} from '../src/editor/tableModel.ts'

function applyChanges(doc: string, changes: TextChange[]): string {
  const sorted = [...changes].sort((a, b) => b.from - a.from || b.to - a.to)
  let result = doc
  for (const ch of sorted) {
    result = result.slice(0, ch.from) + ch.insert + result.slice(ch.to)
  }
  return result
}

test('escapes pipes inside inline code and round-trips with CodeMirror GFM parser', () => {
  const doc = [
    '| Key | Value |',
    '| --- | --- |',
    '| foo | bar |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const change = buildCellChange(parsed, 1, 1, '`a|b`')
  assert.ok(change)
  const updated = applyChanges(doc, [change])

  assert.equal(escapeTableCell('`a|b`'), '`a\\|b`')
  assert.equal(
    updated,
    ['| Key | Value |', '| --- | --- |', '| foo | `a\\|b` |'].join('\n')
  )

  // Verify CodeMirror's Lezer GFM parser still parses this as a 2-column table row
  const tree = markdownLanguage.parser.parse(updated)
  let bodyCells = 0
  tree.iterate({
    enter(node) {
      if (node.name === 'TableRow') {
        let child = node.node.firstChild
        while (child) {
          if (child.name === 'TableCell') bodyCells++
          child = child.nextSibling
        }
      }
    },
  })
  assert.equal(bodyCells, 2)

  // Verify our parser round-trips back to unescaped `a|b`
  const reparsed = parseMarkdownTable(updated, 0)
  assert.ok(reparsed)
  assert.equal(reparsed.rows[0][1].text, '`a|b`')
})

test('editing a missing cell in the last row and pressing Tab preserves its value and appends a row', () => {
  const doc = [
    '| A | B | C |',
    '| --- | --- | --- |',
    '| 1 | 2 |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)
  assert.equal(parsed.rows[0][2].synthetic, true)

  const changes = buildCellAndAppendRowChanges(parsed, 1, 2, 'three')
  const updated = applyChanges(doc, changes)

  assert.equal(
    updated,
    [
      '| A | B | C |',
      '| --- | --- | --- |',
      '| 1 | 2 | three |',
      '|  |  |  |',
    ].join('\n')
  )

  const reparsed = parseMarkdownTable(updated, 0)
  assert.ok(reparsed)
  assert.equal(reparsed.rows.length, 2)
  assert.equal(reparsed.rows[0][2].text, 'three')
})

test('editing a missing cell in a ragged row without trailing pipe preserves value and appends row', () => {
  const doc = [
    '| A | B | C |',
    '| --- | --- | --- |',
    '| 1 | 2',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const changes = buildCellAndAppendRowChanges(parsed, 1, 2, 'three')
  const updated = applyChanges(doc, changes)

  const reparsed = parseMarkdownTable(updated, 0)
  assert.ok(reparsed)
  assert.equal(reparsed.rows.length, 2)
  assert.equal(reparsed.rows[0][0].text, '1')
  assert.equal(reparsed.rows[0][1].text, '2')
  assert.equal(reparsed.rows[0][2].text, 'three')
})

test('editing a missing cell preserves indentation, blockquote prefix, and existing cells', () => {
  const doc = [
    '> | A | B | C |',
    '> | --- | --- | --- |',
    '> |  keep-spaces  |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const change = buildCellChange(parsed, 1, 2, 'end')
  assert.ok(change)
  const updated = applyChanges(doc, [change])

  assert.equal(
    updated,
    [
      '> | A | B | C |',
      '> | --- | --- | --- |',
      '> |  keep-spaces  |  | end |',
    ].join('\n')
  )

  const reparsed = parseMarkdownTable(updated, 0)
  assert.ok(reparsed)
  const appendChange = buildAppendRowChange(reparsed)
  const withAppended = applyChanges(updated, [appendChange])
  assert.ok(withAppended.endsWith('\n> |  |  |  |'))
})

test('parses GFM column alignments accurately', () => {
  const doc = [
    '| Left | Center | Right | Default |',
    '| :--- | :---: | ---: | --- |',
    '| a | b | c | d |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)
  assert.deepEqual(parsed.alignments, ['left', 'center', 'right', null])
})

test('clearing the first cell in a table without outer pipes does not overwrite its neighbor', () => {
  const doc = ['a | b', '--- | ---', 'x | y'].join('\n')

  const parsed1 = parseMarkdownTable(doc, 0)
  assert.ok(parsed1)

  // Clear `x`
  const clearChange = buildCellChange(parsed1, 1, 0, '')
  assert.ok(clearChange)
  const afterClear = applyChanges(doc, [clearChange])

  const parsed2 = parseMarkdownTable(afterClear, 0)
  assert.ok(parsed2)
  assert.equal(parsed2.rows[0][0].text, '')
  assert.equal(parsed2.rows[0][1].text, 'y')

  // Type `z` into the cleared first cell
  const typeChange = buildCellChange(parsed2, 1, 0, 'z')
  assert.ok(typeChange)
  const afterType = applyChanges(afterClear, [typeChange])

  const parsed3 = parseMarkdownTable(afterType, 0)
  assert.ok(parsed3)
  assert.equal(parsed3.rows[0][0].text, 'z')
  assert.equal(parsed3.rows[0][1].text, 'y')
})

test('clearing the last cell in a table without outer pipes preserves cell boundaries', () => {
  const doc = ['a | b', '--- | ---', 'x | y'].join('\n')

  const parsed1 = parseMarkdownTable(doc, 0)
  assert.ok(parsed1)

  const clearChange = buildCellChange(parsed1, 1, 1, '')
  assert.ok(clearChange)
  const afterClear = applyChanges(doc, [clearChange])

  const parsed2 = parseMarkdownTable(afterClear, 0)
  assert.ok(parsed2)
  assert.equal(parsed2.rows[0][0].text, 'x')
  assert.equal(parsed2.rows[0][1].text, '')

  const typeChange = buildCellChange(parsed2, 1, 1, 'w')
  assert.ok(typeChange)
  const afterType = applyChanges(afterClear, [typeChange])

  const parsed3 = parseMarkdownTable(afterType, 0)
  assert.ok(parsed3)
  assert.equal(parsed3.rows[0][0].text, 'x')
  assert.equal(parsed3.rows[0][1].text, 'w')
})

test('inserts rows below header, between body rows, and preserves blockquote prefixes', () => {
  const doc = [
    '> | Name | Role |',
    '> | :--- | ---: |',
    '> | Ada | Eng |',
    '> | Bob | Ops |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  // Cannot insert above header row
  assert.equal(buildInsertRowChange(parsed, 0), null)

  // Insert directly below header (becomes first body row)
  const belowHeader = buildInsertRowChange(parsed, 1)
  assert.ok(belowHeader)
  assert.equal(
    applyChanges(doc, [belowHeader]),
    [
      '> | Name | Role |',
      '> | :--- | ---: |',
      '> |  |  |',
      '> | Ada | Eng |',
      '> | Bob | Ops |',
    ].join('\n')
  )

  // Insert between Ada and Bob
  const middle = buildInsertRowChange(parsed, 2)
  assert.ok(middle)
  assert.equal(
    applyChanges(doc, [middle]),
    [
      '> | Name | Role |',
      '> | :--- | ---: |',
      '> | Ada | Eng |',
      '> |  |  |',
      '> | Bob | Ops |',
    ].join('\n')
  )

  // Insert below header on a header-only table (0 body rows)
  const headerOnly = ['| A | B |', '| --- | --- |'].join('\n')
  const parsedHeaderOnly = parseMarkdownTable(headerOnly, 0)
  assert.ok(parsedHeaderOnly)
  const firstBody = buildInsertRowChange(parsedHeaderOnly, 1)
  assert.ok(firstBody)
  assert.equal(
    applyChanges(headerOnly, [firstBody]),
    ['| A | B |', '| --- | --- |', '|  |  |'].join('\n')
  )
})

test('deletes body rows safely and refuses to delete the header row', () => {
  const doc = [
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '| 3 | 4 |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)
  assert.equal(buildDeleteRowChange(parsed, 0), null)
  assert.equal(buildDeleteRowChange(parsed, 3), null)

  // Delete first body row
  const delFirst = buildDeleteRowChange(parsed, 1)
  assert.ok(delFirst)
  const afterDelFirst = applyChanges(doc, [delFirst])
  assert.equal(afterDelFirst, ['| A | B |', '| --- | --- |', '| 3 | 4 |'].join('\n'))

  // Delete remaining body row -> still a valid GFM table
  const parsed2 = parseMarkdownTable(afterDelFirst, 0)
  assert.ok(parsed2)
  const delLast = buildDeleteRowChange(parsed2, 1)
  assert.ok(delLast)
  const headerOnly = applyChanges(afterDelFirst, [delLast])
  assert.equal(headerOnly, ['| A | B |', '| --- | --- |'].join('\n'))

  const tree = markdownLanguage.parser.parse(headerOnly)
  let foundTable = false
  tree.iterate({
    enter(node) {
      if (node.name === 'Table') foundTable = true
    },
  })
  assert.equal(foundTable, true)
})

test('inserts columns left, middle, and right while preserving alignments, pipes, prefix, and live edit', () => {
  const doc = [
    '> | Name | Code |',
    '> | :--- | ---: |',
    '> | Ada | `a\\|b` |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  // Insert in middle with an uncommitted cell edit in (1, 0)
  const insertMid = buildInsertColumnChange(parsed, 1, {
    rowIdx: 1,
    colIdx: 0,
    text: 'Grace',
  })
  assert.ok(insertMid)
  const updated = applyChanges(doc, [insertMid])
  assert.equal(
    updated,
    [
      '> | Name |  | Code |',
      '> | :--- | --- | ---: |',
      '> | Grace |  | `a\\|b` |',
    ].join('\n')
  )

  const reparsed = parseMarkdownTable(updated, 0)
  assert.ok(reparsed)
  assert.equal(reparsed.colCount, 3)
  assert.deepEqual(reparsed.alignments, ['left', null, 'right'])
  assert.equal(reparsed.rows[0][0].text, 'Grace')
  assert.equal(reparsed.rows[0][1].text, '')
  assert.equal(reparsed.rows[0][2].text, '`a|b`')

  // Append column at the right end
  const appendCol = buildInsertColumnChange(reparsed, 3)
  assert.ok(appendCol)
  const with4Cols = applyChanges(updated, [appendCol])
  const parsed4 = parseMarkdownTable(with4Cols, 0)
  assert.ok(parsed4)
  assert.equal(parsed4.colCount, 4)
  assert.deepEqual(parsed4.alignments, ['left', null, 'right', null])
})

test('deletes columns safely, refuses to delete the last column, and keeps pipe-less 1-col tables valid GFM', () => {
  const doc = ['a | b', '--- | ---', 'x | y'].join('\n')
  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const delCol = buildDeleteColumnChange(parsed, 1)
  assert.ok(delCol)
  const oneCol = applyChanges(doc, [delCol])
  assert.equal(oneCol, ['| a |', '| --- |', '| x |'].join('\n'))

  // Must still parse as a GFM Table (not a SetextHeading)
  const tree = markdownLanguage.parser.parse(oneCol)
  let foundTable = false
  tree.iterate({
    enter(node) {
      if (node.name === 'Table') foundTable = true
    },
  })
  assert.equal(foundTable, true)

  // Deleting the sole remaining column is rejected
  const parsedOne = parseMarkdownTable(oneCol, 0)
  assert.ok(parsedOne)
  assert.equal(buildDeleteColumnChange(parsedOne, 0), null)
})

test('updates column alignment in the delimiter row without modifying cell text', () => {
  const doc = [
    '> | A | B |',
    '> | --- | --- |',
    '> |  keep-spaces  |  2  |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const centerCol1 = buildSetColumnAlignmentChange(parsed, 1, 'center')
  assert.ok(centerCol1)
  const centered = applyChanges(doc, [centerCol1])
  assert.equal(
    centered,
    [
      '> | A | B |',
      '> | --- | :---: |',
      '> |  keep-spaces  |  2  |',
    ].join('\n')
  )

  const parsed2 = parseMarkdownTable(centered, 0)
  assert.ok(parsed2)
  assert.equal(buildSetColumnAlignmentChange(parsed2, 1, 'center'), null)

  // Reset back to default alignment
  const resetCol1 = buildSetColumnAlignmentChange(parsed2, 1, null)
  assert.ok(resetCol1)
  assert.equal(applyChanges(centered, [resetCol1]), doc)
})

test('combineTableChanges orders and merges concurrent cell edit and row insert cleanly', () => {
  const doc = ['| A | B |', '| --- | --- |', '| 1 | 2 |'].join('\n')
  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  const cellChange = buildCellChange(parsed, 1, 0, 'one')
  const insertAbove = buildInsertRowChange(parsed, 1)
  const combined = combineTableChanges(cellChange, insertAbove)
  assert.equal(combined.length, 2)
  assert.ok(combined[0].from <= combined[1].from)

  assert.equal(
    applyChanges(doc, combined),
    ['| A | B |', '| --- | --- |', '|  |  |', '| one | 2 |'].join('\n')
  )
})

test('inserting or deleting columns preserves extra cells in body rows wider than the header', () => {
  const doc = [
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 | extra | extra2 |',
  ].join('\n')

  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  // Insert column at the middle
  const insertMid = buildInsertColumnChange(parsed, 1)
  assert.ok(insertMid)
  assert.equal(
    applyChanges(doc, [insertMid]),
    [
      '| A |  | B |',
      '| --- | --- | --- |',
      '| 1 |  | 2 | extra | extra2 |',
    ].join('\n')
  )

  // Insert column at the end
  const insertEnd = buildInsertColumnChange(parsed, 2)
  assert.ok(insertEnd)
  assert.equal(
    applyChanges(doc, [insertEnd]),
    [
      '| A | B |  |',
      '| --- | --- | --- |',
      '| 1 | 2 |  | extra | extra2 |',
    ].join('\n')
  )

  // Delete column 1 (B)
  const deleteCol = buildDeleteColumnChange(parsed, 1)
  assert.ok(deleteCol)
  assert.equal(
    applyChanges(doc, [deleteCol]),
    [
      '| A |',
      '| --- |',
      '| 1 | extra | extra2 |',
    ].join('\n')
  )
})

test('preserves literal backslashes before pipes across serialization and reparsing', () => {
  const doc = ['| Key | Value |', '| --- | --- |', '| foo | bar |'].join('\n')

  const samples = [
    'a|b',
    'a\\|b',
    'a\\\\|b',
    '\\|',
    '\\\\|',
    '`a\\|b`',
    'C:\\Users\\name',
    '\\*literal\\*',
  ]

  for (const input of samples) {
    const parsed = parseMarkdownTable(doc, 0)
    assert.ok(parsed)

    const change = buildCellChange(parsed, 1, 1, input)
    assert.ok(change, `expected change for ${JSON.stringify(input)}`)
    const updated = applyChanges(doc, [change])

    // Verify Lezer parses this as a 2-column table row
    const tree = markdownLanguage.parser.parse(updated)
    let bodyCells = 0
    tree.iterate({
      enter(node) {
        if (node.name === 'TableRow') {
          let child = node.node.firstChild
          while (child) {
            if (child.name === 'TableCell') bodyCells++
            child = child.nextSibling
          }
        }
      },
    })
    assert.equal(bodyCells, 2, `Lezer should keep 2 cells for ${JSON.stringify(input)}: ${updated}`)

    // Verify lossless round-trip back to the exact user-entered text
    const reparsed = parseMarkdownTable(updated, 0)
    assert.ok(reparsed)
    assert.equal(reparsed.rows[0][1].text, input)
    assert.equal(unescapeTableCell(escapeTableCell(input)), input)
  }
})
