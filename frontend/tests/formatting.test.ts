import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state'
import { history, undo, redo } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  LIVE_FORMATTING_BINDINGS,
  applyInlineFormattingToText,
  insertLink,
  toggleBlockquote,
  toggleBold,
  toggleBulletList,
  toggleHeading,
  toggleInlineCode,
  toggleItalic,
  toggleOrderedList,
  toggleStrikethrough,
  toggleTaskList,
} from '../src/editor/formatting.ts'

function createState(doc: string, anchor: number, head = anchor, readOnly = false): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.range(anchor, head),
    extensions: [
      history(),
      markdown({ base: markdownLanguage }),
      EditorState.readOnly.of(readOnly),
    ],
  })
}

function runCmd(state: EditorState, cmd: StateCommand): { state: EditorState; handled: boolean } {
  let next = state
  const handled = cmd({
    state,
    dispatch(tr) {
      next = tr.state
    },
  })
  return { state: next, handled }
}

test('toggleBold wraps selection, preserves selection, and toggles off', () => {
  let state = createState('hello world', 6, 11)
  let res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  state = res.state
  assert.equal(state.doc.toString(), 'hello **world**')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'world')

  res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  state = res.state
  assert.equal(state.doc.toString(), 'hello world')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'world')
})

test('toggleBold with no selection inserts paired markers with cursor inside and toggles off', () => {
  let state = createState('hello ', 6)
  let res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  state = res.state
  assert.equal(state.doc.toString(), 'hello ****')
  assert.equal(state.selection.main.head, 8)
  assert.equal(state.selection.main.empty, true)

  // Toggling again on empty paired markers removes them
  res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  state = res.state
  assert.equal(state.doc.toString(), 'hello ')
  assert.equal(state.selection.main.head, 6)
})

test('toggleBold with collapsed cursor inside bold word unwraps it and keeps cursor position', () => {
  const state = createState('hello **world**!', 10) // **wo|rld**
  const res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  assert.equal(res.state.doc.toString(), 'hello world!')
  assert.equal(res.state.selection.main.head, 8) // wo|rld
})

test('toggleItalic, toggleStrikethrough, and toggleInlineCode apply and toggle off', () => {
  // Italic
  let state = createState('hello world', 0, 5)
  state = runCmd(state, toggleItalic).state
  assert.equal(state.doc.toString(), '*hello* world')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'hello')
  state = runCmd(state, toggleItalic).state
  assert.equal(state.doc.toString(), 'hello world')

  // Strikethrough
  state = createState('hello world', 0, 5)
  state = runCmd(state, toggleStrikethrough).state
  assert.equal(state.doc.toString(), '~~hello~~ world')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'hello')
  state = runCmd(state, toggleStrikethrough).state
  assert.equal(state.doc.toString(), 'hello world')

  // Inline code
  state = createState('const x = 1', 6, 7)
  state = runCmd(state, toggleInlineCode).state
  assert.equal(state.doc.toString(), 'const `x` = 1')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'x')
  state = runCmd(state, toggleInlineCode).state
  assert.equal(state.doc.toString(), 'const x = 1')
})

test('toggleInlineCode escapes embedded backticks using double backticks', () => {
  const state = createState('use `foo` here', 4, 9)
  const res = runCmd(state, toggleInlineCode)
  assert.equal(res.handled, true)
  // `foo` is already InlineCode, so first call unwraps it to foo
  assert.equal(res.state.doc.toString(), 'use foo here')

  const raw = createState('say a`b now', 4, 7)
  const wrapped = runCmd(raw, toggleInlineCode)
  assert.equal(wrapped.state.doc.toString(), 'say ``a`b`` now')

  // Padding added for leading/trailing backticks is stripped symmetrically on toggle-off
  let padded = createState('a`b', 0, 2) // "a`"
  padded = runCmd(padded, toggleInlineCode).state
  assert.equal(padded.doc.toString(), '`` a` ``b')
  padded = runCmd(padded, toggleInlineCode).state
  assert.equal(padded.doc.toString(), 'a`b')
})

test('nested bold and italic can be combined and toggled independently in either order', () => {
  let state = createState('hello', 0, 5)
  state = runCmd(state, toggleBold).state
  assert.equal(state.doc.toString(), '**hello**')

  state = runCmd(state, toggleItalic).state
  assert.equal(state.doc.toString(), '***hello***')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'hello')

  // Toggle bold off while keeping italic
  const withoutBold = runCmd(state, toggleBold).state
  assert.equal(withoutBold.doc.toString(), '*hello*')
  assert.equal(
    withoutBold.sliceDoc(withoutBold.selection.main.from, withoutBold.selection.main.to),
    'hello'
  )

  // Toggle italic off while keeping bold
  const withoutItalic = runCmd(state, toggleItalic).state
  assert.equal(withoutItalic.doc.toString(), '**hello**')
  assert.equal(
    withoutItalic.sliceDoc(withoutItalic.selection.main.from, withoutItalic.selection.main.to),
    'hello'
  )
})

test('inline formatting trims surrounding whitespace in selection to keep Markdown valid', () => {
  const state = createState('hello world ', 5, 12) // " world "
  const res = runCmd(state, toggleBold)
  assert.equal(res.state.doc.toString(), 'hello **world** ')
  assert.equal(res.state.sliceDoc(res.state.selection.main.from, res.state.selection.main.to), 'world')

  // Toggling off when selection includes trailing whitespace unwraps on the first press
  const withTrail = createState('**bold** ', 0, 9)
  const unwrapped = runCmd(withTrail, toggleBold)
  assert.equal(unwrapped.state.doc.toString(), 'bold ')
  assert.equal(unwrapped.state.sliceDoc(unwrapped.state.selection.main.from, unwrapped.state.selection.main.to), 'bold')
})

test('insertLink wraps selection, handles URLs, empty selection, and unwraps existing links', () => {
  // Selected text -> [text](url) with url selected
  let state = createState('visit Bergamot today', 6, 14)
  state = runCmd(state, insertLink).state
  assert.equal(state.doc.toString(), 'visit [Bergamot](url) today')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'url')

  // Selected URL -> [](https://example.com) with cursor inside []
  state = createState('https://example.com', 0, 19)
  state = runCmd(state, insertLink).state
  assert.equal(state.doc.toString(), '[](https://example.com)')
  assert.equal(state.selection.main.head, 1)

  // Toggling again on empty-label link preserves the destination URL
  state = runCmd(state, insertLink).state
  assert.equal(state.doc.toString(), 'https://example.com')

  // Multi-segment empty-label links preserve their destinations on unlink
  const multiUrlLinks = '- [](https://a.test)\n- [](https://b.test)'
  const unlinkedMulti = runCmd(createState(multiUrlLinks, 0, multiUrlLinks.length), insertLink).state
  assert.equal(unlinkedMulti.doc.toString(), '- https://a.test\n- https://b.test')

  // Empty selection -> [](url) with cursor inside []
  state = createState('see ', 4)
  state = runCmd(state, insertLink).state
  assert.equal(state.doc.toString(), 'see [](url)')
  assert.equal(state.selection.main.head, 5)

  // Toggle inside existing link unwraps it
  state = createState('see [Bergamot](https://example.com) now', 8)
  state = runCmd(state, insertLink).state
  assert.equal(state.doc.toString(), 'see Bergamot now')
})

test('toggleHeading applies, switches level, and toggles off headings', () => {
  let state = createState('Title', 2)
  state = runCmd(state, toggleHeading(2)).state
  assert.equal(state.doc.toString(), '## Title')
  assert.equal(state.selection.main.head, 5)

  // Change to H3
  state = runCmd(state, toggleHeading(3)).state
  assert.equal(state.doc.toString(), '### Title')

  // Toggle H3 off
  state = runCmd(state, toggleHeading(3)).state
  assert.equal(state.doc.toString(), 'Title')
})

test('multiline list formatting applies ordered, bullet, task lists and toggles cleanly', () => {
  const doc = 'Alpha\nBeta\nGamma'
  let state = createState(doc, 0, doc.length)

  state = runCmd(state, toggleOrderedList).state
  assert.equal(state.doc.toString(), '1. Alpha\n2. Beta\n3. Gamma')

  // Switch ordered list to bullet list
  state = runCmd(state, toggleBulletList).state
  assert.equal(state.doc.toString(), '- Alpha\n- Beta\n- Gamma')

  // Switch bullet list to task list
  state = runCmd(state, toggleTaskList).state
  assert.equal(state.doc.toString(), '- [ ] Alpha\n- [ ] Beta\n- [ ] Gamma')

  // Toggle task list off
  state = runCmd(state, toggleTaskList).state
  assert.equal(state.doc.toString(), 'Alpha\nBeta\nGamma')
})

test('toggleTaskList preserves completed task states in mixed selections', () => {
  const doc = '- [x] done\nnext'
  let state = createState(doc, 0, doc.length)

  state = runCmd(state, toggleTaskList).state
  assert.equal(state.doc.toString(), '- [x] done\n- [ ] next')

  // Toggling again when all lines are tasks unwraps both cleanly
  state = runCmd(state, toggleTaskList).state
  assert.equal(state.doc.toString(), 'done\nnext')
})

test('toggleBold handles mixed selections containing bold fragments without losing selection', () => {
  let state = createState('**one** two', 0, 11)
  state = runCmd(state, toggleBold).state
  assert.equal(state.doc.toString(), '**one two**')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'one two')

  // Toggling again unwraps the whole selection
  state = runCmd(state, toggleBold).state
  assert.equal(state.doc.toString(), 'one two')
  assert.equal(state.sliceDoc(state.selection.main.from, state.selection.main.to), 'one two')

  // Trailing bold fragment
  let state2 = createState('one **two**', 0, 11)
  state2 = runCmd(state2, toggleBold).state
  assert.equal(state2.doc.toString(), '**one two**')
  assert.equal(state2.sliceDoc(state2.selection.main.from, state2.selection.main.to), 'one two')

  // Multiple separate bold spans in one selection
  let state3 = createState('**one** and **two**', 0, 19)
  state3 = runCmd(state3, toggleBold).state
  assert.equal(state3.doc.toString(), '**one and two**')
  assert.equal(state3.sliceDoc(state3.selection.main.from, state3.selection.main.to), 'one and two')

  state3 = runCmd(state3, toggleBold).state
  assert.equal(state3.doc.toString(), 'one and two')

  // Selecting visible text between outer markers (typical Live Mode selection)
  let state4 = createState('**one** and **two**', 2, 17) // "one** and **two"
  state4 = runCmd(state4, toggleBold).state
  assert.equal(state4.doc.toString(), '**one and two**')
  assert.equal(state4.sliceDoc(state4.selection.main.from, state4.selection.main.to), 'one and two')

  // Selection starting mid-span and extending into plain text
  let state5 = createState('**hello** world', 4, 15) // "llo** world"
  state5 = runCmd(state5, toggleBold).state
  assert.equal(state5.doc.toString(), '**hello world**')
})

test('toggleBold formats and unwraps multi-paragraph selections independently per paragraph', () => {
  const doc = 'First paragraph\n\nSecond paragraph'
  let state = createState(doc, 0, doc.length)

  state = runCmd(state, toggleBold).state
  assert.equal(state.doc.toString(), '**First paragraph**\n\n**Second paragraph**')

  // Toggling again unwraps both paragraphs cleanly
  state = runCmd(state, toggleBold).state
  assert.equal(state.doc.toString(), doc)

  // Mixed multi-paragraph selection (one already bold, one plain)
  const mixed = '**First paragraph**\n\nSecond paragraph'
  const mixedState = runCmd(createState(mixed, 0, mixed.length), toggleBold).state
  assert.equal(mixedState.doc.toString(), '**First paragraph**\n\n**Second paragraph**')
})

test('toggleBold preserves Markdown block prefixes across list items and headings', () => {
  const listDoc = '- one\n- two'
  let listState = createState(listDoc, 0, listDoc.length)
  listState = runCmd(listState, toggleBold).state
  assert.equal(listState.doc.toString(), '- **one**\n- **two**')

  listState = runCmd(listState, toggleBold).state
  assert.equal(listState.doc.toString(), listDoc)

  const headingDoc = '# Heading\nparagraph'
  let headingState = createState(headingDoc, 0, headingDoc.length)
  headingState = runCmd(headingState, toggleBold).state
  assert.equal(headingState.doc.toString(), '# **Heading**\n**paragraph**')
})

test('toggleBold splits enclosing bold span when toggling a partial selection', () => {
  // Leading word inside bold
  let s1 = createState('**one two**', 2, 5) // "one"
  s1 = runCmd(s1, toggleBold).state
  assert.equal(s1.doc.toString(), 'one **two**')
  assert.equal(s1.sliceDoc(s1.selection.main.from, s1.selection.main.to), 'one')

  // Trailing word inside bold
  let s2 = createState('**one two**', 6, 9) // "two"
  s2 = runCmd(s2, toggleBold).state
  assert.equal(s2.doc.toString(), '**one** two')
  assert.equal(s2.sliceDoc(s2.selection.main.from, s2.selection.main.to), 'two')

  // Middle word inside bold
  let s3 = createState('**one two three**', 6, 9) // "two"
  s3 = runCmd(s3, toggleBold).state
  assert.equal(s3.doc.toString(), '**one** two **three**')
  assert.equal(s3.sliceDoc(s3.selection.main.from, s3.selection.main.to), 'two')

  // Nested emphasis inside bold: toggling bold on "two" preserves italic
  let s4 = createState('**one *two* three**', 7, 10) // "two"
  s4 = runCmd(s4, toggleBold).state
  assert.equal(s4.doc.toString(), '**one** *two* **three**')
  assert.equal(s4.sliceDoc(s4.selection.main.from, s4.selection.main.to), 'two')

  // Partial nested emphasis inside bold: "two" inside "**one *two three* four**"
  let s5 = createState('**one *two three* four**', 7, 10) // "two"
  s5 = runCmd(s5, toggleBold).state
  assert.equal(s5.doc.toString(), '**one** *two* ***three* four**')
  assert.equal(s5.sliceDoc(s5.selection.main.from, s5.selection.main.to), 'two')
})

test('multiple selections inside the same bold span split cleanly without duplicating text', () => {
  const doc = '**one two three**'
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.range(2, 5), // "one"
      EditorSelection.range(10, 15), // "three"
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })

  const res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  assert.equal(res.state.doc.toString(), 'one **two** three')
  assert.equal(res.state.selection.ranges.length, 2)
  assert.equal(
    res.state.sliceDoc(res.state.selection.ranges[0].from, res.state.selection.ranges[0].to),
    'one'
  )
  assert.equal(
    res.state.sliceDoc(res.state.selection.ranges[1].from, res.state.selection.ranges[1].to),
    'three'
  )
})

test('ordered lists with parentheses and multi-item links preserve block structure', () => {
  const parenList = '1) one\n2) two'
  let s1 = createState(parenList, 0, parenList.length)
  s1 = runCmd(s1, toggleBold).state
  assert.equal(s1.doc.toString(), '1) **one**\n2) **two**')

  const bulletList = '- one\n- two'
  let s2 = createState(bulletList, 0, bulletList.length)
  s2 = runCmd(s2, insertLink).state
  assert.equal(s2.doc.toString(), '- [one](url)\n- [two](url)')

  // Mixed list with an existing link preserves the existing link without nesting
  const mixedLinks = '- [one](a)\n- two'
  let s3 = createState(mixedLinks, 0, mixedLinks.length)
  s3 = runCmd(s3, insertLink).state
  assert.equal(s3.doc.toString(), '- [one](a)\n- [two](url)')

  // Converting a URL selected with trailing whitespace preserves the space
  const urlWithSpace = 'https://example.com next'
  let s4 = createState(urlWithSpace, 0, 20) // "https://example.com "
  s4 = runCmd(s4, insertLink).state
  assert.equal(s4.doc.toString(), '[](https://example.com) next')
})

test('overlapping multi-selections across formatting boundaries bail out cleanly without duplicating text or throwing', () => {
  const doc = '**one two** three'
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.range(2, 5), // "one"
      EditorSelection.range(6, 17), // "two** three"
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })

  const res = runCmd(state, toggleBold)
  assert.equal(res.handled, false)
  assert.equal(res.state.doc.toString(), doc)
})

test('multiple selections inside nested emphasis unbold both words cleanly', () => {
  const doc = '**one *two three* four**'
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.range(7, 10), // "two"
      EditorSelection.range(11, 16), // "three"
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })

  const res = runCmd(state, toggleBold)
  assert.equal(res.handled, true)
  assert.equal(res.state.doc.toString(), '**one** *two three* **four**')
})

test('multiple selections inside the same link unwrap once without duplicating text', () => {
  const doc = '[one two](url)'
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.range(1, 4), // "one"
      EditorSelection.range(5, 8), // "two"
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })

  const res = runCmd(state, insertLink)
  assert.equal(res.handled, true)
  assert.equal(res.state.doc.toString(), 'one two')
  assert.equal(res.state.selection.ranges.length, 2)
  assert.equal(
    res.state.sliceDoc(res.state.selection.ranges[0].from, res.state.selection.ranges[0].to),
    'one'
  )
  assert.equal(
    res.state.sliceDoc(res.state.selection.ranges[1].from, res.state.selection.ranges[1].to),
    'two'
  )
})

function stripInlineSyntax(md: string): string {
  return md
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*~`]/g, '')
}

test('invariants: inline formatting never duplicates/loses user text, never overlaps, and preserves block prefixes', () => {
  const cases: Array<{ doc: string; ranges: Array<[number, number]>; expectedPrefixes: string[] }> = [
    { doc: '**one two three**', ranges: [[2, 5], [10, 15]], expectedPrefixes: [''] },
    { doc: '**one *two three* four**', ranges: [[7, 10]], expectedPrefixes: [''] },
    { doc: '**one** and **two**', ranges: [[0, 19]], expectedPrefixes: [''] },
    { doc: '**one** and **two**', ranges: [[2, 17]], expectedPrefixes: [''] },
    { doc: '- one\n- two', ranges: [[0, 11]], expectedPrefixes: ['- ', '- '] },
    { doc: '1) one\n2) two', ranges: [[0, 13]], expectedPrefixes: ['1) ', '2) '] },
    { doc: '# Heading\n> quote\n- [x] done', ranges: [[0, 28]], expectedPrefixes: ['# ', '> ', '- [x] '] },
    { doc: '[one two](a)', ranges: [[1, 4], [5, 8]], expectedPrefixes: [''] },
    { doc: '- [one](a)\n- two', ranges: [[0, 16]], expectedPrefixes: ['- ', '- '] },
  ]

  const commands: StateCommand[] = [toggleBold, toggleItalic, toggleStrikethrough, insertLink]

  for (const tc of cases) {
    const baselinePlain = stripInlineSyntax(tc.doc)
    for (const cmd of commands) {
      const state = EditorState.create({
        doc: tc.doc,
        selection: EditorSelection.create(
          tc.ranges.map(([a, b]) => EditorSelection.range(a, b))
        ),
        extensions: [
          EditorState.allowMultipleSelections.of(true),
          markdown({ base: markdownLanguage }),
        ],
      })

      const res = runCmd(state, cmd)
      const nextDoc = res.state.doc.toString()

      // Invariant 1: Never duplicates or drops user-authored plain text
      assert.equal(
        stripInlineSyntax(nextDoc),
        baselinePlain,
        `plain text changed for doc=${JSON.stringify(tc.doc)} -> ${JSON.stringify(nextDoc)}`
      )

      // Invariant 2: Unrelated Markdown block prefixes are preserved
      const nextLines = nextDoc.split('\n')
      assert.equal(nextLines.length, tc.expectedPrefixes.length)
      for (let i = 0; i < tc.expectedPrefixes.length; i++) {
        if (tc.expectedPrefixes[i]) {
          assert.ok(
            nextLines[i].startsWith(tc.expectedPrefixes[i]),
            `line ${i} lost prefix ${JSON.stringify(tc.expectedPrefixes[i])}: ${JSON.stringify(nextLines[i])}`
          )
        }
      }
    }
  }
})

test('inline formatting protects link destinations and inline code while allowing link labels', () => {
  // Link destination URL is protected from bold/italic/strikethrough/code
  const linkDoc = '[one](https://site.test)'
  const urlStart = linkDoc.indexOf('site')
  const urlState = createState(linkDoc, urlStart, urlStart + 4)
  assert.equal(runCmd(urlState, toggleBold).handled, false)
  assert.equal(runCmd(urlState, toggleItalic).handled, false)
  assert.equal(runCmd(urlState, toggleStrikethrough).handled, false)
  assert.equal(runCmd(urlState, toggleInlineCode).handled, false)
  assert.equal(runCmd(urlState, toggleBold).state.doc.toString(), linkDoc)

  // Link label CAN still be formatted
  const labelState = createState(linkDoc, 1, 4) // "one"
  assert.equal(runCmd(labelState, toggleBold).state.doc.toString(), '[**one**](https://site.test)')

  // Image URLs, autolinks, and reference definitions are protected from both bold and insertLink
  const imgDoc = '![alt](https://example.com)'
  const imgUrlStart = imgDoc.indexOf('https://')
  assert.equal(runCmd(createState(imgDoc, imgUrlStart, imgUrlStart + 19), toggleBold).handled, false)
  assert.equal(runCmd(createState(imgDoc, imgUrlStart, imgUrlStart + 19), insertLink).handled, false)

  const autoDoc = '<https://example.com>'
  assert.equal(runCmd(createState(autoDoc, 1, 20), toggleBold).handled, false)
  assert.equal(runCmd(createState(autoDoc, 1, 20), insertLink).handled, false)
  // Enclosing the full autolink is allowed for bold
  assert.equal(runCmd(createState(autoDoc, 0, autoDoc.length), toggleBold).state.doc.toString(), '**<https://example.com>**')

  const refDoc = '[id]: https://example.com'
  const refUrlStart = refDoc.indexOf('https://')
  assert.equal(runCmd(createState(refDoc, refUrlStart, refDoc.length), toggleBold).handled, false)
  assert.equal(runCmd(createState(refDoc, refUrlStart, refDoc.length), insertLink).handled, false)
  // Reference identifier in definition is also protected
  assert.equal(runCmd(createState(refDoc, 1, 3), toggleBold).handled, false)
  assert.equal(runCmd(createState(refDoc, 1, 3), insertLink).handled, false)

  // Reference-style link identifier is protected, while visible text can still be formatted
  const refLinkDoc = '[see][id]'
  assert.equal(runCmd(createState(refLinkDoc, 6, 8), toggleBold).handled, false) // "id"
  assert.equal(runCmd(createState(refLinkDoc, 1, 4), toggleBold).state.doc.toString(), '[**see**][id]')

  // Partial selections and collapsed cursors inside a bare URL are protected from insertLink
  const bareUrl = 'https://example.com'
  assert.equal(runCmd(createState(bareUrl, 8, 15), insertLink).handled, false) // "example"
  assert.equal(runCmd(createState(bareUrl, 10), insertLink).handled, false) // cursor inside URL

  // Collapsed cursor immediately outside bold extends the existing span so typing produces valid Markdown
  const afterBold = createState('**bold**', 8)
  const afterBoldRes = runCmd(afterBold, toggleBold)
  assert.equal(afterBoldRes.handled, true)
  const afterTyping = afterBoldRes.state.update({
    changes: { from: afterBoldRes.state.selection.main.head, insert: 'more' },
  }).state
  assert.equal(afterTyping.doc.toString(), '**boldmore**')

  const afterLink = createState('[one](url) next', 10) // "[one](url)| next"
  const afterLinkRes = runCmd(afterLink, insertLink)
  assert.equal(afterLinkRes.state.doc.toString(), '[one](url)[](url) next')

  // Inline code contents are protected from bold/italic/strikethrough/link, but inline-code toggle still unwraps
  const codeDoc = '`const x = 1`'
  const codeWordState = createState(codeDoc, 1, 6) // "const"
  assert.equal(runCmd(codeWordState, toggleBold).handled, false)
  assert.equal(runCmd(codeWordState, toggleItalic).handled, false)
  assert.equal(runCmd(codeWordState, toggleStrikethrough).handled, false)
  assert.equal(runCmd(codeWordState, insertLink).handled, false)
  assert.equal(runCmd(createState(codeDoc, 1, 12), toggleInlineCode).state.doc.toString(), 'const x = 1')

  // Passages enclosing complete links or inline code CAN be formatted without corrupting them
  const linkPassage = 'See [documentation](https://example.com) today.'
  const boldLinkPassage = runCmd(createState(linkPassage, 0, linkPassage.length), toggleBold).state
  assert.equal(boldLinkPassage.doc.toString(), '**See [documentation](https://example.com) today.**')

  const codePassage = 'Use `npm install` to install dependencies.'
  const boldCodePassage = runCmd(createState(codePassage, 0, codePassage.length), toggleBold).state
  assert.equal(boldCodePassage.doc.toString(), '**Use `npm install` to install dependencies.**')
})

test('formatting protections hold in large documents with fenced code blocks near the end', () => {
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n\n'.repeat(13500)
  const doc = `${filler}\`\`\`js\nconst target = 42\n\`\`\`\n`
  const targetStart = doc.lastIndexOf('target')
  const state = createState(doc, targetStart, targetStart + 6)

  const res = runCmd(state, toggleBold)
  assert.equal(res.handled, false)
  assert.equal(res.state.doc.toString(), doc)
})

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('randomized multi-selection property test never throws, never duplicates/drops text, and keeps selections in bounds', () => {
  const rand = mulberry32(42)
  const corpus = [
    '**one two** three',
    '**one *two three* four**',
    '**one** and **two**',
    '~~strike~~ and *italic* and `code`',
    '[one two](https://example.com) next',
    '- one\n- **two**\n- [three](a)',
    '1) alpha\n2) beta\n\n# Heading\n> quote',
  ]
  const commands: StateCommand[] = [
    toggleBold,
    toggleItalic,
    toggleStrikethrough,
    toggleInlineCode,
    insertLink,
  ]

  for (let trial = 0; trial < 200; trial++) {
    const doc = corpus[Math.floor(rand() * corpus.length)]
    const rangeCount = rand() < 0.4 ? 1 : rand() < 0.8 ? 2 : 3
    const points: number[] = []
    for (let i = 0; i < rangeCount * 2; i++) {
      points.push(Math.floor(rand() * (doc.length + 1)))
    }
    points.sort((a, b) => a - b)

    const ranges: ReturnType<typeof EditorSelection.range>[] = []
    for (let i = 0; i < points.length; i += 2) {
      const from = points[i]
      const to = points[i + 1]
      // Keep ranges strictly non-overlapping as CodeMirror requires
      if (ranges.length > 0 && from <= ranges[ranges.length - 1].to) continue
      ranges.push(rand() < 0.2 ? EditorSelection.range(to, from) : EditorSelection.range(from, to))
    }
    if (ranges.length === 0) continue

    const cmd = commands[Math.floor(rand() * commands.length)]
    const state = EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        markdown({ base: markdownLanguage }),
      ],
    })

    const res = runCmd(state, cmd)
    const nextDoc = res.state.doc.toString()

    // Invariant 1: All selection positions remain within document bounds
    for (const r of res.state.selection.ranges) {
      assert.ok(r.from >= 0 && r.to <= nextDoc.length, `selection out of bounds on trial ${trial}`)
    }

    // Invariant 2: User-authored characters (including whitespace for bold/italic/strike) are never duplicated or dropped
    if (cmd === insertLink) {
      const stripLinks = (s: string) =>
        s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*~`]/g, '')
      assert.equal(
        stripLinks(nextDoc),
        stripLinks(doc),
        `trial ${trial} (insertLink) altered text: ${JSON.stringify(doc)} -> ${JSON.stringify(nextDoc)}`
      )
    } else if (cmd === toggleInlineCode) {
      const stripCodeMarks = (s: string) => s.replace(/[*~`\s]/g, '')
      assert.equal(
        stripCodeMarks(nextDoc),
        stripCodeMarks(doc),
        `trial ${trial} (toggleInlineCode) altered text: ${JSON.stringify(doc)} -> ${JSON.stringify(nextDoc)}`
      )
    } else {
      const stripEmphasisMarks = (s: string) => s.replace(/[*~]/g, '')
      assert.equal(
        stripEmphasisMarks(nextDoc),
        stripEmphasisMarks(doc),
        `trial ${trial} altered text/whitespace: ${JSON.stringify(doc)} -> ${JSON.stringify(nextDoc)}`
      )
    }
  }
})

test('toggleBlockquote adds and removes > prefix across multiple lines', () => {
  const doc = 'Line 1\nLine 2'
  let state = createState(doc, 0, doc.length)

  state = runCmd(state, toggleBlockquote).state
  assert.equal(state.doc.toString(), '> Line 1\n> Line 2')

  state = runCmd(state, toggleBlockquote).state
  assert.equal(state.doc.toString(), 'Line 1\nLine 2')
})

test('formatting commands are single undoable operations', () => {
  const doc = 'One\nTwo\nThree'
  let state = createState(doc, 0, doc.length)

  state = runCmd(state, toggleBulletList).state
  assert.equal(state.doc.toString(), '- One\n- Two\n- Three')

  state = runCmd(state, undo).state
  assert.equal(state.doc.toString(), doc)

  state = runCmd(state, redo).state
  assert.equal(state.doc.toString(), '- One\n- Two\n- Three')
})

test('formatting commands do not transform inside fenced code blocks or tables', () => {
  const codeDoc = '```js\nconst x = 1\n```'
  const codeStart = codeDoc.indexOf('const')
  const codeState = createState(codeDoc, codeStart, codeStart + 5)

  assert.equal(runCmd(codeState, toggleBold).handled, false)
  assert.equal(runCmd(codeState, toggleHeading(1)).handled, false)
  assert.equal(runCmd(codeState, toggleBulletList).handled, false)
  assert.equal(runCmd(codeState, insertLink).handled, false)

  const tableDoc = '| A | B |\n| --- | --- |\n| one | two |'
  const cellStart = tableDoc.indexOf('one')
  const tableState = createState(tableDoc, cellStart, cellStart + 3)

  assert.equal(runCmd(tableState, toggleBold).handled, false)
  assert.equal(runCmd(tableState, toggleBlockquote).handled, false)
  assert.equal(runCmd(tableState, insertLink).handled, false)
})

test('formatting commands are no-ops in readOnly state', () => {
  const state = createState('hello', 0, 5, true)
  assert.equal(runCmd(state, toggleBold).handled, false)
  assert.equal(runCmd(state, toggleHeading(1)).handled, false)
})

test('keymap binds all required shortcuts and leaves Mod-k reserved for search', () => {
  const keys = new Set<string>(LIVE_FORMATTING_BINDINGS.map((b) => b.key))
  const expected = [
    'Mod-b',
    'Mod-i',
    'Mod-Shift-x',
    'Mod-`',
    'Mod-Shift-k',
    'Mod-Alt-1',
    'Mod-Alt-2',
    'Mod-Alt-3',
    'Mod-Alt-4',
    'Mod-Alt-5',
    'Mod-Alt-6',
    'Mod-Shift-7',
    'Mod-Shift-8',
    'Mod-Shift-9',
    'Mod-Shift-.',
  ]
  for (const key of expected) {
    assert.ok(keys.has(key), `missing keybinding ${key}`)
  }
  assert.equal(keys.has('Mod-k'), false, 'Mod-k must remain reserved for search')
})

test('applyInlineFormattingToText supports bold, italic, strikethrough, code, and links for table cells', () => {
  const bold = applyInlineFormattingToText('cell value', 0, 4, toggleBold)
  assert.deepEqual(bold, { text: '**cell** value', selectionStart: 2, selectionEnd: 6 })

  const unbold = applyInlineFormattingToText(
    bold!.text,
    bold!.selectionStart,
    bold!.selectionEnd,
    toggleBold
  )
  assert.deepEqual(unbold, { text: 'cell value', selectionStart: 0, selectionEnd: 4 })

  const italic = applyInlineFormattingToText('hello', 0, 5, toggleItalic)
  assert.deepEqual(italic, { text: '*hello*', selectionStart: 1, selectionEnd: 6 })

  const strike = applyInlineFormattingToText('old', 0, 3, toggleStrikethrough)
  assert.deepEqual(strike, { text: '~~old~~', selectionStart: 2, selectionEnd: 5 })

  const code = applyInlineFormattingToText('x = 1', 0, 5, toggleInlineCode)
  assert.deepEqual(code, { text: '`x = 1`', selectionStart: 1, selectionEnd: 6 })

  const link = applyInlineFormattingToText('docs', 0, 4, insertLink)
  assert.deepEqual(link, { text: '[docs](url)', selectionStart: 7, selectionEnd: 10 })
})

test('insertLink protects LinkLabel reference identifiers before unlinking', () => {
  const refLinkDoc = '[see][id]'

  // Selecting or placing cursor inside reference identifier `id` must NOT unlink
  assert.equal(runCmd(createState(refLinkDoc, 6, 8), insertLink).handled, false) // "id"
  assert.equal(runCmd(createState(refLinkDoc, 7), insertLink).handled, false) // cursor in "id"
  assert.equal(runCmd(createState(refLinkDoc, 5, 9), insertLink).handled, false) // "[id]"
  assert.equal(runCmd(createState(refLinkDoc, 5), insertLink).handled, false) // "[see]|[id]"
  assert.equal(runCmd(createState(refLinkDoc, 3, 7), insertLink).handled, false) // "e][i"
  assert.equal(runCmd(createState(refLinkDoc, 6, 8), insertLink).state.doc.toString(), refLinkDoc)

  // Selecting or placing cursor inside visible label `see`, or enclosing the full link, still unlinks
  assert.equal(runCmd(createState(refLinkDoc, 1, 4), insertLink).state.doc.toString(), 'see')
  assert.equal(runCmd(createState(refLinkDoc, 2), insertLink).state.doc.toString(), 'see')
  assert.equal(runCmd(createState(refLinkDoc, 0, refLinkDoc.length), insertLink).state.doc.toString(), 'see')

  // Collapsed reference link empty `[]` identifier is also protected from cursor inside `[]`
  const collapsedDoc = '[id][]'
  assert.equal(runCmd(createState(collapsedDoc, 5), insertLink).handled, false)
  assert.equal(runCmd(createState(collapsedDoc, 1, 3), insertLink).state.doc.toString(), 'id')

  // Prefixed selection cutting into LinkLabel must NOT unlink
  const listRefDoc = '- [see][id]'
  assert.equal(runCmd(createState(listRefDoc, 0, 10), insertLink).handled, false)
  assert.equal(runCmd(createState(listRefDoc, 0, listRefDoc.length), insertLink).state.doc.toString(), '- see')
})

test('inline formatting expands collapsed and shortcut reference links to preserve reference definitions', () => {
  // Collapsed reference link: `[id][]` -> `[**id**][id]`
  const collapsed = '[id][]'
  const boldCollapsed = runCmd(createState(collapsed, 1, 3), toggleBold)
  assert.equal(boldCollapsed.handled, true)
  assert.equal(boldCollapsed.state.doc.toString(), '[**id**][id]')
  assert.equal(
    boldCollapsed.state.sliceDoc(boldCollapsed.state.selection.main.from, boldCollapsed.state.selection.main.to),
    'id'
  )

  assert.equal(runCmd(createState(collapsed, 1, 3), toggleItalic).state.doc.toString(), '[*id*][id]')
  assert.equal(runCmd(createState(collapsed, 1, 3), toggleStrikethrough).state.doc.toString(), '[~~id~~][id]')
  assert.equal(runCmd(createState(collapsed, 1, 3), toggleInlineCode).state.doc.toString(), '[`id`][id]')

  // Partial selection inside collapsed reference link preserves original reference label
  const partialCollapsed = '[my link][]'
  assert.equal(
    runCmd(createState(partialCollapsed, 4, 8), toggleBold).state.doc.toString(),
    '[my **link**][my link]'
  )

  // Collapsed cursor inside collapsed reference link also expands
  assert.equal(
    runCmd(createState('[id][]', 2), toggleBold).state.doc.toString(),
    '[i****d][id]'
  )

  // Multiple selections inside the same collapsed reference link expand only once
  const multiCollapsedState = EditorState.create({
    doc: '[one two][]',
    selection: EditorSelection.create([
      EditorSelection.range(1, 4),
      EditorSelection.range(5, 8),
    ]),
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      markdown({ base: markdownLanguage }),
    ],
  })
  assert.equal(
    runCmd(multiCollapsedState, toggleBold).state.doc.toString(),
    '[**one** **two**][one two]'
  )

  // Shortcut reference link with matching reference definition expands into explicit form
  const shortcutDoc = 'See [id] for details.\n\n[ID]: https://example.com'
  const idFrom = shortcutDoc.indexOf('id')
  const boldShortcut = runCmd(createState(shortcutDoc, idFrom, idFrom + 2), toggleBold)
  assert.equal(boldShortcut.handled, true)
  assert.equal(
    boldShortcut.state.doc.toString(),
    'See [**id**][id] for details.\n\n[ID]: https://example.com'
  )

  // Multiline reference definition also counts as a matching reference
  const multilineRefDoc = '[my link]\n\n[my  link]:\n  https://example.com'
  assert.equal(
    runCmd(createState(multilineRefDoc, 4, 8), toggleItalic).state.doc.toString(),
    '[my *link*][my link]\n\n[my  link]:\n  https://example.com'
  )

  // Plain bracketed text without a matching reference definition is NOT expanded
  const plainBracketDoc = 'Status: [TODO] later'
  const todoFrom = plainBracketDoc.indexOf('TODO')
  assert.equal(
    runCmd(createState(plainBracketDoc, todoFrom, todoFrom + 4), toggleBold).state.doc.toString(),
    'Status: [**TODO**] later'
  )

  // Reference definition inside a fenced code block does NOT count
  const fencedRefDoc = '[TODO]\n\n```md\n[TODO]: https://example.com\n```'
  assert.equal(
    runCmd(createState(fencedRefDoc, 1, 5), toggleBold).state.doc.toString(),
    '[**TODO**]\n\n```md\n[TODO]: https://example.com\n```'
  )

  // Valid LinkReference definitions inside lists ARE recognized via syntax tree
  const listRefDefDoc = '[id]\n\n- [id]: https://example.com'
  assert.equal(
    runCmd(createState(listRefDefDoc, 1, 3), toggleBold).state.doc.toString(),
    '[**id**][id]\n\n- [id]: https://example.com'
  )
  const orderedListRefDefDoc = '[id]\n\n1. [id]: https://example.com'
  assert.equal(
    runCmd(createState(orderedListRefDefDoc, 1, 3), toggleBold).state.doc.toString(),
    '[**id**][id]\n\n1. [id]: https://example.com'
  )

  // Definitions inside HTML comments or paragraph continuations are NOT real LinkReference nodes
  const htmlCommentRefDoc = '[id]\n\n<!--\n[id]: https://example.com\n-->'
  assert.equal(
    runCmd(createState(htmlCommentRefDoc, 1, 3), toggleBold).state.doc.toString(),
    '[**id**]\n\n<!--\n[id]: https://example.com\n-->'
  )
  const paragraphContinuationRefDoc = '[id]\n\nsome text\n[id]: https://example.com'
  assert.equal(
    runCmd(createState(paragraphContinuationRefDoc, 1, 3), toggleBold).state.doc.toString(),
    '[**id**]\n\nsome text\n[id]: https://example.com'
  )

  // Wrapping the ENTIRE link from outside preserves the reference without expanding
  assert.equal(
    runCmd(createState('[id][]', 0, 6), toggleBold).state.doc.toString(),
    '**[id][]**'
  )
  assert.equal(
    runCmd(createState('[id]\n\n[id]: https://example.com', 0, 4), toggleBold).state.doc.toString(),
    '**[id]**\n\n[id]: https://example.com'
  )
})

test('shortcut reference preservation works in large (~2.2 MB) documents without timing out', () => {
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n\n'.repeat(38000)
  const doc = `[id]\n\n${filler}[id]: https://example.com\n`
  const res = runCmd(createState(doc, 1, 3), toggleBold)
  assert.equal(res.handled, true)
  assert.ok(res.state.doc.toString().startsWith('[**id**][id]\n\n'))
})
