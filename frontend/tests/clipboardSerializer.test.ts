import test from 'node:test'
import assert from 'node:assert/strict'
import { markdownLanguage } from '@codemirror/lang-markdown'
import {
  mapRenderedCellOffsetToDocPos,
  sanitizeHref,
  serializeCopySelection,
} from '../src/editor/clipboardSerializer.ts'
import { parseMarkdownTable } from '../src/editor/tableModel.ts'

test('sanitizeHref allows safe URLs and blocks executable schemes', () => {
  assert.equal(sanitizeHref('https://example.com/path?a=1'), 'https://example.com/path?a=1')
  assert.equal(sanitizeHref('mailto:user@example.com'), 'mailto:user@example.com')
  assert.equal(sanitizeHref('#section-1'), '#section-1')
  assert.equal(sanitizeHref('./notes.md'), './notes.md')
  assert.equal(sanitizeHref('javascript:alert(1)'), null)
  assert.equal(sanitizeHref('JAVASCRIPT:void(0)'), null)
  assert.equal(sanitizeHref('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(sanitizeHref('vbscript:msgbox(1)'), null)
})

test('table-rect serializes full table with headers, alignment, escaped pipes, and TSV plain text', () => {
  const doc = [
    '| Name | Score | Notes |',
    '| :--- | :---: | ---: |',
    '| **Ada** | `100` | a \\| b |',
    '| [Grace](https://example.com) | *98* | ~~old~~ |',
  ].join('\n')

  const payload = serializeCopySelection({
    doc,
    selection: {
      kind: 'table-rect',
      tableFrom: 0,
      tableTo: doc.length,
      startRow: 0,
      endRow: 2,
      startCol: 0,
      endCol: 2,
    },
  })

  assert.ok(payload)
  assert.ok(payload.html.includes('<thead><tr><th style="text-align:left">Name</th><th style="text-align:center">Score</th><th style="text-align:right">Notes</th></tr></thead>'))
  assert.ok(payload.html.includes('<tbody>'))
  assert.ok(payload.html.includes('<td style="text-align:left"><strong>Ada</strong></td>'))
  assert.ok(payload.html.includes('<td style="text-align:center"><code>100</code></td>'))
  assert.ok(payload.html.includes('<td style="text-align:right">a | b</td>'))
  assert.ok(payload.html.includes('<a href="https://example.com">Grace</a>'))
  assert.ok(payload.html.includes('<del>old</del>'))

  // Plain text is TSV for spreadsheet paste
  assert.equal(
    payload.plain,
    'Name\tScore\tNotes\nAda\t100\ta | b\nGrace\t98\told'
  )

  // Markdown preserves escaped pipe and alignments
  assert.ok(payload.markdown.includes('a \\| b'))
  assert.ok(payload.markdown.includes(':---:'))
})

test('table-rect body-only selection never inserts an unselected header', () => {
  const doc = [
    '| H1 | H2 |',
    '| --- | --- |',
    '| R1C1 | R1C2 |',
    '| R2C1 | R2C2 |',
  ].join('\n')

  const payload = serializeCopySelection({
    doc,
    selection: {
      kind: 'table-rect',
      tableFrom: 0,
      tableTo: doc.length,
      startRow: 1,
      endRow: 2,
      startCol: 0,
      endCol: 1,
    },
  })

  assert.ok(payload)
  assert.equal(payload.html.includes('<thead>'), false)
  assert.equal(payload.html.includes('<th'), false)
  assert.equal(
    payload.html,
    '<table><tbody><tr><td>R1C1</td><td>R1C2</td></tr><tr><td>R2C1</td><td>R2C2</td></tr></tbody></table>'
  )
  assert.equal(payload.plain, 'R1C1\tR1C2\nR2C1\tR2C2')
  assert.equal(payload.markdown, '| R1C1 | R1C2 |\n| R2C1 | R2C2 |')
})

test('table-rect includes pending unsaved cell text without mutating document', () => {
  const doc = '| Col A | Col B |\n| --- | --- |\n| old | keep |'
  const payload = serializeCopySelection({
    doc,
    selection: {
      kind: 'table-rect',
      tableFrom: 0,
      tableTo: doc.length,
      startRow: 1,
      endRow: 1,
      startCol: 0,
      endCol: 1,
    },
    pendingCell: {
      tableFrom: 0,
      rowIdx: 1,
      colIdx: 0,
      text: '**unsaved draft**',
    },
  })

  assert.ok(payload)
  assert.equal(
    payload.html,
    '<table><tbody><tr><td><strong>unsaved draft</strong></td><td>keep</td></tr></tbody></table>'
  )
  assert.equal(payload.plain, 'unsaved draft\tkeep')
  assert.equal(payload.markdown, '| **unsaved draft** | keep |')
})

test('linear selection clips partial bold and linked text while retaining enclosing formatting', () => {
  const doc = 'Hello **world** and [click here](https://example.com)!'
  // Select from "orl" inside **world** to "click" inside [click here](...)
  const from = doc.indexOf('orl')
  const to = doc.indexOf('click') + 'click'.length

  const payload = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from, to },
  })

  assert.ok(payload)
  assert.equal(
    payload.html,
    '<p><strong>orld</strong> and <a href="https://example.com">click</a></p>'
  )
  assert.equal(payload.plain, 'orld and click')
})

test('linear selection handles reverse selection bounds identically', () => {
  const doc = '# Heading\n\nParagraph with *italic* text.'
  const forward = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from: 2, to: doc.length },
  })
  const reverse = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from: doc.length, to: 2 },
  })
  assert.deepEqual(reverse, forward)
})

test('linear cross-block selection: paragraph through table into list in reading order', () => {
  const doc = [
    'Intro paragraph with **bold**.',
    '',
    '| Item | Qty |',
    '| --- | ---: |',
    '| Apples | 3 |',
    '| Pears | 5 |',
    '',
    '- First bullet',
    '- Second bullet',
  ].join('\n')

  const from = doc.indexOf('paragraph')
  const to = doc.indexOf('First bullet') + 'First'.length

  const payload = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from, to },
  })

  assert.ok(payload)
  assert.ok(payload.html.includes('<p>paragraph with <strong>bold</strong>.</p>'))
  assert.ok(payload.html.includes('<table><thead><tr><th>Item</th><th style="text-align:right">Qty</th></tr></thead><tbody><tr><td>Apples</td><td style="text-align:right">3</td></tr><tr><td>Pears</td><td style="text-align:right">5</td></tr></tbody></table>'))
  assert.ok(payload.html.includes('<ul><li>First</li></ul>'))
  assert.equal(payload.html.includes('Second'), false)
  assert.ok(payload.plain.includes('paragraph with bold.'))
  assert.ok(payload.plain.includes('Item\tQty\nApples\t3\nPears\t5'))
  assert.ok(payload.plain.includes('- First'))
})

test('linear selection handles two tables with text between them, list-to-cell, cell-to-paragraph, Unicode, and unsafe HTML/links', () => {
  const doc = [
    '- Запис українською',
    '',
    '| Ключ | Значення |',
    '| --- | --- |',
    '| żółć | [bad](javascript:alert(1)) |',
    '',
    'Between <script>alert(1)</script> tables.',
    '',
    '| X | Y |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    'Closing paragraph.',
  ].join('\n')

  const payload = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from: 0, to: doc.length },
  })

  assert.ok(payload)
  assert.ok(payload.html.includes('Запис українською'))
  assert.ok(payload.html.includes('żółć'))
  // javascript: link stripped to plain text, <script> escaped
  assert.equal(payload.html.includes('javascript:'), false)
  assert.equal(payload.html.includes('<script>'), false)
  assert.ok(payload.html.includes('&lt;script&gt;'))
  assert.ok(payload.html.includes('Closing paragraph.'))

  // List-to-cell range
  const listToCell = serializeCopySelection({
    doc,
    selection: {
      kind: 'linear',
      from: doc.indexOf('Запис'),
      to: doc.indexOf('żółć') + 'żółć'.length,
    },
  })
  assert.ok(listToCell)
  assert.ok(listToCell.html.includes('<ul><li>Запис українською</li></ul>'))
  assert.ok(listToCell.html.includes('<td>żółć</td>'))

  // Cell-to-paragraph range
  const cellToPara = serializeCopySelection({
    doc,
    selection: {
      kind: 'linear',
      from: doc.indexOf('2 |'),
      to: doc.indexOf('Closing') + 'Closing'.length,
    },
  })
  assert.ok(cellToPara)
  assert.ok(cellToPara.html.includes('<tbody><tr><td>2</td></tr></tbody>'))
  assert.equal(cellToPara.html.includes('<thead>'), false)
  assert.ok(cellToPara.html.includes('<p>Closing</p>'))
})

test('large document serialization handles offscreen tables without mutating state', () => {
  const filler = Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1} with **bold ${i + 1}**.`).join('\n\n')
  const doc = [
    '# Top',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    filler,
    '',
    '| C | D |',
    '| --- | --- |',
    '| 3 | 4 |',
  ].join('\n')

  const snapshot = doc
  const payload = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from: 0, to: doc.length },
  })

  assert.equal(doc, snapshot)
  assert.ok(payload)
  assert.ok(payload.html.includes('<h1>Top</h1>'))
  assert.ok(payload.html.includes('<td>1</td>'))
  assert.ok(payload.html.includes('<td>4</td>'))
  assert.ok(payload.plain.includes('Paragraph 120 with bold 120.'))
})

test('serializeCopySelection ignores an incomplete syntax tree and still serializes full range', () => {
  const doc = [
    '# First section',
    '',
    'Early paragraph.',
    '',
    '| Col 1 | Col 2 |',
    '| --- | --- |',
    '| Alpha | Beta |',
    '',
    'Tail paragraph well past partial tree end.',
  ].join('\n')

  // Simulate CodeMirror passing a viewport-truncated tree covering only the first 25 chars
  const partialTree = markdownLanguage.parser.parse(doc.slice(0, 25))
  assert.ok(partialTree.length < doc.length)

  const payload = serializeCopySelection({
    doc,
    selection: { kind: 'linear', from: 0, to: doc.length },
    tree: partialTree,
  })

  assert.ok(payload)
  assert.ok(payload.html.includes('<h1>First section</h1>'))
  assert.ok(payload.html.includes('<td>Alpha</td>'))
  assert.ok(payload.html.includes('<p>Tail paragraph well past partial tree end.</p>'))
  assert.ok(payload.plain.includes('Tail paragraph well past partial tree end.'))
})

test('mapRenderedCellOffsetToDocPos maps rendered character offsets accurately across inline syntax and escaped pipes', () => {
  const doc = '| **hello** world | a \\| b | [link](https://example.com) |' + '\n| --- | --- | --- |'
  const parsed = parseMarkdownTable(doc, 0)
  assert.ok(parsed)

  // Cell 0: "**hello** world" -> rendered "hello world"
  const c0 = parsed.headers[0]
  // Offset 2 -> 'l' in "**hello**"
  const posL = mapRenderedCellOffsetToDocPos(doc, c0, 2)
  assert.equal(doc[posL], 'l')
  // Offset 6 -> 'w' in "world"
  const posW = mapRenderedCellOffsetToDocPos(doc, c0, 6)
  assert.equal(doc[posW], 'w')

  // Cell 1: "a \\| b" -> rendered "a | b"
  const c1 = parsed.headers[1]
  // Offset 4 -> 'b'
  const posB = mapRenderedCellOffsetToDocPos(doc, c1, 4)
  assert.equal(doc[posB], 'b')

  // Cell 2: "[link](https://example.com)" -> rendered "link"
  const c2 = parsed.headers[2]
  // Offset 1 -> 'i' in "link"
  const posI = mapRenderedCellOffsetToDocPos(doc, c2, 1)
  assert.equal(doc[posI], 'i')
})
