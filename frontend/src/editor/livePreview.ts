import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { tablePreviewField, tablePreviewTheme } from './tableWidget'

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number
  ) {
    super()
  }

  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.pos === this.pos
  }

  toDOM(view: EditorView) {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.checked = this.checked
    input.className = 'cm-live-checkbox'
    input.setAttribute('aria-label', 'Toggle task')
    input.addEventListener('mousedown', (e) => {
      e.preventDefault()
      const next = this.checked ? '[ ]' : '[x]'
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: next },
      })
    })
    return input
  }

  ignoreEvent() {
    return true
  }
}

class HorizontalRuleWidget extends WidgetType {
  eq() {
    return true
  }

  toDOM() {
    const hr = document.createElement('div')
    hr.className = 'cm-live-hr'
    return hr
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true
  }

  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-live-bullet'
    span.textContent = '•'
    return span
  }
}

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true
    }
  }
  return false
}

function lineHasSelection(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos)
  return selectionTouches(state, line.from, line.to)
}

interface PendingDeco {
  from: number
  to: number
  deco: Decoration
}

const hideDeco = Decoration.replace({})
const strongDeco = Decoration.mark({ class: 'cm-live-strong' })
const emDeco = Decoration.mark({ class: 'cm-live-em' })
const strikeDeco = Decoration.mark({ class: 'cm-live-strike' })
const inlineCodeDeco = Decoration.mark({ class: 'cm-live-inline-code' })
const tagDeco = Decoration.mark({ class: 'cm-live-tag' })
const quoteLineDeco = Decoration.line({ class: 'cm-live-blockquote' })
const codeBlockLineDeco = Decoration.line({ class: 'cm-live-codeblock' })
const codeFenceLineDeco = Decoration.line({ class: 'cm-live-codefence' })
const headingLineDecos: Record<number, Decoration> = {
  1: Decoration.line({ class: 'cm-live-h1' }),
  2: Decoration.line({ class: 'cm-live-h2' }),
  3: Decoration.line({ class: 'cm-live-h3' }),
  4: Decoration.line({ class: 'cm-live-h4' }),
  5: Decoration.line({ class: 'cm-live-h5' }),
  6: Decoration.line({ class: 'cm-live-h6' }),
}

const inlineTagRe = /(?:^|[\s(])(#[A-Za-z][A-Za-z0-9_/-]{0,48})/g

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view
  const decos: PendingDeco[] = []
  const fencedRanges: Array<{ from: number; to: number }> = []
  const decoratedLines = new Set<string>()

  const addLineDeco = (lineFrom: number, key: string, deco: Decoration) => {
    const id = `${lineFrom}:${key}`
    if (decoratedLines.has(id)) return
    decoratedLines.add(id)
    decos.push({ from: lineFrom, to: lineFrom, deco })
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name
        const active = selectionTouches(state, node.from, node.to)

        // Tables are always rendered by the block TableWidget in Live mode
        if (name === 'Table') {
          fencedRanges.push({ from: node.from, to: node.to })
          return false
        }

        // ATX Headings (# .. ######)
        if (name.startsWith('ATXHeading')) {
          const level = Number(name.slice('ATXHeading'.length))
          const line = state.doc.lineAt(node.from)
          if (headingLineDecos[level]) {
            addLineDeco(line.from, `h${level}`, headingLineDecos[level])
          }
          const lineActive = lineHasSelection(state, node.from)
          if (!lineActive) {
            const mark = node.node.getChild('HeaderMark')
            if (mark) {
              const afterMark =
                state.doc.sliceString(mark.to, mark.to + 1) === ' ' ? mark.to + 1 : mark.to
              decos.push({ from: mark.from, to: afterMark, deco: hideDeco })
            }
          }
          return
        }

        // Strong (**bold**)
        if (name === 'StrongEmphasis') {
          decos.push({ from: node.from, to: node.to, deco: strongDeco })
          if (!active) {
            const marks = node.node.getChildren('EmphasisMark')
            for (const m of marks) {
              decos.push({ from: m.from, to: m.to, deco: hideDeco })
            }
          }
          return
        }

        // Emphasis (*italic*)
        if (name === 'Emphasis') {
          decos.push({ from: node.from, to: node.to, deco: emDeco })
          if (!active) {
            const marks = node.node.getChildren('EmphasisMark')
            for (const m of marks) {
              decos.push({ from: m.from, to: m.to, deco: hideDeco })
            }
          }
          return
        }

        // Strikethrough (~~strike~~)
        if (name === 'Strikethrough') {
          decos.push({ from: node.from, to: node.to, deco: strikeDeco })
          if (!active) {
            const marks = node.node.getChildren('StrikethroughMark')
            for (const m of marks) {
              decos.push({ from: m.from, to: m.to, deco: hideDeco })
            }
          }
          return
        }

        // Inline code (`code`)
        if (name === 'InlineCode') {
          decos.push({ from: node.from, to: node.to, deco: inlineCodeDeco })
          if (!active) {
            const marks = node.node.getChildren('CodeMark')
            for (const m of marks) {
              decos.push({ from: m.from, to: m.to, deco: hideDeco })
            }
          }
          return
        }

        // Links ([label](url))
        if (name === 'Link') {
          const urlNode = node.node.getChild('URL')
          const url = urlNode ? state.doc.sliceString(urlNode.from, urlNode.to) : ''
          const linkMarks = node.node.getChildren('LinkMark')
          if (!active && linkMarks.length >= 2) {
            const openBracket = linkMarks[0]
            const closeBracket = linkMarks[1]
            decos.push({ from: openBracket.from, to: openBracket.to, deco: hideDeco })
            decos.push({
              from: openBracket.to,
              to: closeBracket.from,
              deco: Decoration.mark({
                class: 'cm-live-link',
                attributes: url ? { title: url, 'data-href': url } : {},
              }),
            })
            decos.push({ from: closeBracket.from, to: node.to, deco: hideDeco })
          }
          return
        }

        // Blockquotes (> quote)
        if (name === 'Blockquote') {
          let linePos = state.doc.lineAt(node.from).from
          const endPos = node.to
          while (linePos <= endPos) {
            const line = state.doc.lineAt(linePos)
            addLineDeco(line.from, 'quote', quoteLineDeco)
            if (line.to >= state.doc.length) break
            linePos = line.to + 1
          }
          return
        }

        if (name === 'QuoteMark') {
          if (!lineHasSelection(state, node.from)) {
            const after =
              state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to
            decos.push({ from: node.from, to: after, deco: hideDeco })
          }
          return
        }

        // Horizontal Rule (---)
        if (name === 'HorizontalRule') {
          if (!lineHasSelection(state, node.from)) {
            decos.push({
              from: node.from,
              to: node.to,
              deco: Decoration.replace({ widget: new HorizontalRuleWidget() }),
            })
          }
          return
        }

        // Task list checkboxes (- [ ] / - [x])
        if (name === 'TaskMarker') {
          const text = state.doc.sliceString(node.from, node.to)
          const checked = text.toLowerCase() === '[x]'
          decos.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({ widget: new CheckboxWidget(checked, node.from) }),
          })
          return
        }

        // Bullet list marker (- / *)
        if (name === 'ListMark') {
          const markText = state.doc.sliceString(node.from, node.to)
          if (
            (markText === '-' || markText === '*' || markText === '+') &&
            !lineHasSelection(state, node.from)
          ) {
            const rest = state.doc.sliceString(node.to, node.to + 4)
            if (/^\s\[[ xX]\]/.test(rest)) {
              decos.push({ from: node.from, to: node.to + 1, deco: hideDeco })
            } else {
              decos.push({
                from: node.from,
                to: node.to,
                deco: Decoration.replace({ widget: new BulletWidget() }),
              })
            }
          }
          return
        }

        // Fenced code blocks
        if (name === 'FencedCode') {
          fencedRanges.push({ from: node.from, to: node.to })
          let linePos = state.doc.lineAt(node.from).from
          const firstLineFrom = linePos
          const lastLineFrom = state.doc.lineAt(node.to).from
          while (linePos <= node.to) {
            const line = state.doc.lineAt(linePos)
            addLineDeco(line.from, 'codeblock', codeBlockLineDeco)
            if (line.from === firstLineFrom || line.from === lastLineFrom) {
              addLineDeco(line.from, 'codefence', codeFenceLineDeco)
            }
            if (line.to >= state.doc.length) break
            linePos = line.to + 1
          }
        }
      },
    })

    // Highlight inline #tags outside fenced code blocks and tables
    const slice = state.doc.sliceString(from, to)
    inlineTagRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = inlineTagRe.exec(slice)) !== null) {
      const full = match[0]
      const tag = match[1]
      const start = from + match.index + (full.length - tag.length)
      const end = start + tag.length
      const inCode = fencedRanges.some((r) => start >= r.from && end <= r.to)
      if (!inCode) {
        decos.push({ from: start, to: end, deco: tagDeco })
      }
    }
  }

  decos.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to)

  const builder = new RangeSetBuilder<Decoration>()
  for (const d of decos) {
    builder.add(d.from, d.to, d.deco)
  }
  return builder.finish()
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view)
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.decorations = buildDecorations(update.view)
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
)

const livePreviewTheme = EditorView.baseTheme({
  '.cm-live-h1': {
    fontSize: '1.95em',
    fontWeight: '700',
    lineHeight: '1.3',
    paddingTop: '14px',
    paddingBottom: '6px',
    letterSpacing: '-0.02em',
  },
  '.cm-live-h2': {
    fontSize: '1.5em',
    fontWeight: '700',
    lineHeight: '1.35',
    paddingTop: '12px',
    paddingBottom: '4px',
    letterSpacing: '-0.015em',
  },
  '.cm-live-h3': {
    fontSize: '1.25em',
    fontWeight: '650',
    lineHeight: '1.4',
    paddingTop: '8px',
    paddingBottom: '2px',
  },
  '.cm-live-h4': {
    fontSize: '1.1em',
    fontWeight: '650',
    paddingTop: '6px',
  },
  '.cm-live-h5, .cm-live-h6': {
    fontSize: '1em',
    fontWeight: '600',
    color: 'var(--text-muted)',
  },
  '.cm-live-strong': {
    fontWeight: '700',
  },
  '.cm-live-em': {
    fontStyle: 'italic',
  },
  '.cm-live-strike': {
    textDecoration: 'line-through',
    opacity: '0.68',
  },
  '.cm-live-inline-code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.88em',
    backgroundColor: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    padding: '1px 5px',
  },
  '.cm-live-link': {
    color: 'var(--accent)',
    textDecoration: 'underline',
    textUnderlineOffset: '3px',
    cursor: 'pointer',
  },
  '.cm-live-blockquote': {
    borderLeft: '3px solid var(--accent)',
    paddingLeft: '14px !important',
    color: 'var(--text-muted)',
    fontStyle: 'italic',
  },
  '.cm-live-hr': {
    display: 'inline-block',
    width: '100%',
    height: '1px',
    backgroundColor: 'var(--border)',
    verticalAlign: 'middle',
    margin: '10px 0',
  },
  '.cm-live-checkbox': {
    width: '15px',
    height: '15px',
    accentColor: 'var(--accent)',
    verticalAlign: 'middle',
    marginRight: '4px',
    cursor: 'pointer',
  },
  '.cm-live-bullet': {
    color: 'var(--accent)',
    fontWeight: '700',
    marginRight: '2px',
  },
  '.cm-live-codeblock': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.9em',
    backgroundColor: 'var(--bg-elevated)',
    paddingLeft: '14px !important',
    paddingRight: '14px !important',
  },
  '.cm-live-codefence': {
    color: 'var(--text-faint)',
    fontSize: '0.82em',
  },
  '.cm-live-tag': {
    color: 'var(--accent)',
    backgroundColor: 'var(--accent-soft)',
    borderRadius: '999px',
    padding: '1px 7px',
    fontSize: '0.88em',
    fontWeight: '500',
  },
})

export function livePreviewExtension(): Extension {
  return [tablePreviewField, livePreviewPlugin, livePreviewTheme, tablePreviewTheme]
}
