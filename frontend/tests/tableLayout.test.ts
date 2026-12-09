import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMarkdownTable } from '../src/editor/tableModel.ts'
import { computeTableColumnLayout, stripInlineMarkdown } from '../src/editor/tableLayout.ts'

test('stripInlineMarkdown removes markdown syntax while keeping visible text', () => {
  assert.equal(stripInlineMarkdown('**bold** and _italic_'), 'bold and italic')
  assert.equal(
    stripInlineMarkdown('[Docs](https://example.com/very/long/path/that/should/not/inflate/width)'),
    'Docs'
  )
  assert.equal(stripInlineMarkdown('Use `table-layout: fixed` and ~~old~~'), 'Use table-layout: fixed and old')
  assert.equal(stripInlineMarkdown('**[Nested Link](https://example.com/abc)**'), 'Nested Link')
})

test('7-column table gives heavier content columns wider space than lighter columns even with long headers', () => {
  const md = [
    '| ID | Feature | Implementation Status | Description | Owner | Priority Level | Detailed Notes |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Auth | Done | Handles OAuth2 login, PKCE flow, token rotation, and multi-device session revocation when passwords change | Alice | High | Must coordinate with backend key rotation schedule and audit logging pipeline across regions |',
    '| 2 | Sync | WIP | Incremental delta sync with conflict resolution and offline queue replay on reconnect | Bob | Medium | Edge cases around renamed folders and concurrent edits from mobile and desktop clients |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)
  assert.equal(parsed.colCount, 7)

  const layout = computeTableColumnLayout(parsed)
  assert.equal(layout.percentages.length, 7)

  const totalPct = layout.percentages.reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(totalPct - 100) < 0.01, `expected percentages to sum to 100, got ${totalPct}`)

  const [idPct, featurePct, statusPct, descPct, ownerPct, priorityPct, notesPct] = layout.percentages

  // Heavy body columns (Description, Detailed Notes) must be significantly wider than
  // short-content columns, including ones with verbose headers (Implementation Status, Priority Level)
  assert.ok(descPct > statusPct * 1.8, `expected Description (${descPct}%) >> Implementation Status (${statusPct}%)`)
  assert.ok(notesPct > priorityPct * 1.8, `expected Detailed Notes (${notesPct}%) >> Priority Level (${priorityPct}%)`)
  assert.ok(descPct > featurePct * 1.8, `expected Description (${descPct}%) >> Feature (${featurePct}%)`)
  assert.ok(statusPct > idPct, `expected Implementation Status (${statusPct}%) > ID (${idPct}%)`)

  // Even the narrowest column stays above a readable floor at 960px reference width
  const refWidth = Math.max(layout.minTableWidthPx, 960)
  for (let i = 0; i < 7; i++) {
    const px = (layout.percentages[i] / 100) * refWidth
    assert.ok(
      px >= layout.minColumnWidthsPx[i] - 0.5,
      `col ${i} width ${px.toFixed(1)}px fell below min ${layout.minColumnWidthsPx[i]}px`
    )
  }
})

test('columns with equal content receive equal widths in a 7-column table', () => {
  const md = [
    '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 | Col 6 | Col 7 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| Same length text here | Same length text here | Same length text here | Same length text here | Same length text here | Same length text here | Same length text here |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  const layout = computeTableColumnLayout(parsed)
  const expected = 100 / 7
  for (const pct of layout.percentages) {
    assert.ok(Math.abs(pct - expected) < 0.01, `expected ~${expected.toFixed(2)}%, got ${pct}%`)
  }
})

test('column widths scale monotonically with content volume', () => {
  const md = [
    '| A | B | C | D | E |',
    '| --- | --- | --- | --- | --- |',
    '| x | short text | medium length sentence here | a longer paragraph with several words explaining the topic in detail | a very comprehensive description containing multiple sentences and thorough technical explanation of the behavior under edge cases |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  const { percentages } = computeTableColumnLayout(parsed)
  for (let i = 1; i < percentages.length; i++) {
    assert.ok(
      percentages[i] > percentages[i - 1],
      `expected col ${i} (${percentages[i]}%) > col ${i - 1} (${percentages[i - 1]}%)`
    )
  }
})

test('long markdown link URLs do not inflate column width beyond visible link text', () => {
  const md = [
    '| Link | Notes |',
    '| --- | --- |',
    '| [Ref](https://example.com/a/very/long/url/with/many/query/parameters?foo=bar&baz=qux&token=1234567890abcdef) | Detailed explanation of how this component interacts with the surrounding editor state |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  const [linkPct, notesPct] = computeTableColumnLayout(parsed).percentages
  assert.ok(notesPct > linkPct * 2, `expected Notes (${notesPct}%) >> Link (${linkPct}%)`)
})

test('7 heavy columns preserve readable minimums via minTableWidthPx', () => {
  const heavy = 'This column contains substantial multi-sentence technical content that needs comfortable reading width.'
  const md = [
    '| A | B | C | D | E | F | G |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| ${heavy} | ${heavy} | ${heavy} | ${heavy} | ${heavy} | ${heavy} | ${heavy} |`,
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  const layout = computeTableColumnLayout(parsed)
  assert.ok(
    layout.minTableWidthPx >= 7 * 140,
    `expected minTableWidthPx (${layout.minTableWidthPx}) to give each heavy column >= 140px`
  )
})

test('header-only and empty tables still produce valid balanced widths', () => {
  const md = [
    '|  |  |  |',
    '| --- | --- | --- |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  const layout = computeTableColumnLayout(parsed)
  assert.equal(layout.percentages.length, 3)
  for (const pct of layout.percentages) {
    assert.ok(Math.abs(pct - 100 / 3) < 0.01)
  }
})

test('narrow editor pane preserves per-column minimum widths for short and long columns', () => {
  const md = [
    '| ID | Notes |',
    '| --- | --- |',
    '| 1 | This is a very long technical explanation with multiple sentences describing synchronization behavior, conflict resolution, and offline replay edge cases across devices. |',
  ].join('\n')

  const parsed = parseMarkdownTable(md, 0)
  assert.ok(parsed)

  for (const paneWidth of [400, 320, 200]) {
    const layout = computeTableColumnLayout(parsed, paneWidth)
    const renderedTableWidth = Math.max(paneWidth, layout.minTableWidthPx)
    const idWidthPx = (layout.percentages[0] / 100) * renderedTableWidth
    const notesWidthPx = (layout.percentages[1] / 100) * renderedTableWidth

    assert.ok(
      idWidthPx >= layout.minColumnWidthsPx[0] - 0.5,
      `at ${paneWidth}px pane, ID width ${idWidthPx.toFixed(1)}px fell below min ${layout.minColumnWidthsPx[0]}px`
    )
    assert.ok(
      notesWidthPx >= layout.minColumnWidthsPx[1] - 0.5,
      `at ${paneWidth}px pane, Notes width ${notesWidthPx.toFixed(1)}px fell below min ${layout.minColumnWidthsPx[1]}px`
    )
    assert.ok(notesWidthPx > idWidthPx * 2, `expected Notes (${notesWidthPx.toFixed(1)}px) >> ID (${idWidthPx.toFixed(1)}px)`)
  }
})
