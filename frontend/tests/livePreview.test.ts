import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  buildLivePreviewDecorations,
  CodeLangWidget,
  livePreviewTheme,
} from '../src/editor/livePreview.ts'

interface CollectedDeco {
  from: number
  to: number
  className?: string
  widget?: unknown
  isReplace: boolean
}

function collectDecorations(doc: string, selectionAnchor = doc.length): CollectedDeco[] {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(selectionAnchor),
    extensions: [markdown({ base: markdownLanguage })],
  })
  const tree = ensureSyntaxTree(state, doc.length, 1000) ?? undefined
  const decos = buildLivePreviewDecorations(state, [{ from: 0, to: doc.length }], tree)
  const result: CollectedDeco[] = []
  decos.between(0, doc.length, (from, to, value) => {
    const spec = value.spec as {
      class?: string
      widget?: unknown
      inclusive?: boolean
    }
    const isLine = from === to && typeof spec.class === 'string' && !('widget' in spec)
    result.push({
      from,
      to,
      className: spec.class,
      widget: spec.widget,
      isReplace: !isLine && (to > from || 'widget' in spec) && !spec.class,
    })
  })
  return result
}

test('fenced code block without language hides opening and closing ``` fences in live mode', () => {
  const doc = ['Intro', '', '```', 'plain text', '```', '', 'Outro'].join('\n')
  const decos = collectDecorations(doc, 0)

  const openFenceFrom = doc.indexOf('```')
  const openFenceTo = openFenceFrom + 3
  const closeFenceFrom = doc.lastIndexOf('```')
  const closeFenceTo = closeFenceFrom + 3

  const openReplace = decos.find((d) => d.isReplace && d.from === openFenceFrom && d.to === openFenceTo)
  assert.ok(openReplace, 'expected opening ``` fence to be hidden')
  assert.equal(openReplace.widget, undefined, 'plain text block should not render a language header widget')

  const closeReplace = decos.find((d) => d.isReplace && d.from === closeFenceFrom && d.to === closeFenceTo)
  assert.ok(closeReplace, 'expected closing ``` fence to be hidden')
  assert.equal(closeReplace.widget, undefined)

  assert.ok(decos.some((d) => d.from === openFenceFrom && d.className === 'cm-live-codefence-hidden-top'))
  assert.ok(decos.some((d) => d.from === closeFenceFrom && d.className === 'cm-live-codefence-hidden-bottom'))
})

test('fenced code block with language replaces opening fence with language header and hides closing fence', () => {
  const doc = ['Intro', '', '```typescript', 'const x = 1', '```', '', 'Outro'].join('\n')
  const decos = collectDecorations(doc, 0)

  const openFenceFrom = doc.indexOf('```typescript')
  const openFenceTo = openFenceFrom + '```typescript'.length
  const closeFenceFrom = doc.lastIndexOf('```')
  const closeFenceTo = closeFenceFrom + 3

  const openReplace = decos.find((d) => d.isReplace && d.from === openFenceFrom && d.to === openFenceTo)
  assert.ok(openReplace, 'expected opening fence line to be replaced with language header')
  assert.ok(openReplace.widget instanceof CodeLangWidget)
  assert.equal(openReplace.widget.language, 'typescript')

  const closeReplace = decos.find((d) => d.isReplace && d.from === closeFenceFrom && d.to === closeFenceTo)
  assert.ok(closeReplace, 'expected closing ``` fence to be hidden')

  assert.ok(decos.some((d) => d.from === openFenceFrom && d.className === 'cm-live-codefence-header'))
})

test('placing cursor on a code fence line reveals raw ``` syntax for editing', () => {
  const doc = ['```ts', 'const x = 1', '```'].join('\n')
  const openLineCursor = 2
  const decosOnOpen = collectDecorations(doc, openLineCursor)

  const openFenceFrom = 0
  const closeFenceFrom = doc.lastIndexOf('```')

  assert.equal(
    decosOnOpen.find((d) => d.isReplace && d.from === openFenceFrom),
    undefined,
    'opening fence should be visible when cursor is on opening fence line'
  )
  assert.ok(
    decosOnOpen.find((d) => d.isReplace && d.from === closeFenceFrom),
    'closing fence should remain hidden when cursor is on opening fence line'
  )
})

test('blockquoted fenced code block hides fences without overlapping QuoteMark decorations', () => {
  const doc = ['Intro', '', '> ```js', '> alert(1)', '> ```'].join('\n')
  // Should not throw RangeSetBuilder overlap errors
  const decos = collectDecorations(doc, 0)

  const openMarkFrom = doc.indexOf('```js')
  const openReplace = decos.find((d) => d.isReplace && d.from === openMarkFrom)
  assert.ok(openReplace)
  assert.ok(openReplace.widget instanceof CodeLangWidget)
  assert.equal(openReplace.widget.language, 'js')
})

test('inline code and code block themes use translucent backgrounds so selection layer stays visible', () => {
  const rulesText = JSON.stringify(livePreviewTheme)

  const inlineCodeMatch = rulesText.match(/\.cm-live-inline-code\s*\{[^}]*\}/)
  assert.ok(inlineCodeMatch, 'expected .cm-live-inline-code rule in livePreviewTheme')
  assert.doesNotMatch(
    inlineCodeMatch[0],
    /var\(--bg-elevated\)/,
    'inline code must not use opaque --bg-elevated which hides .cm-selectionLayer'
  )
  assert.match(inlineCodeMatch[0], /transparent/)

  const codeBlockMatch = rulesText.match(/\.cm-live-codeblock\s*\{[^}]*\}/)
  assert.ok(codeBlockMatch, 'expected .cm-live-codeblock rule in livePreviewTheme')
  assert.doesNotMatch(
    codeBlockMatch[0],
    /var\(--bg-elevated\)/,
    'code block must not use opaque --bg-elevated which hides .cm-selectionLayer'
  )
  assert.match(codeBlockMatch[0], /transparent/)
})
