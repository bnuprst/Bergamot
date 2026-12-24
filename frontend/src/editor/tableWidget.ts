import { isolateHistory, redo, undo, undoDepth } from '@codemirror/commands'
import { Facet, RangeSetBuilder, StateField, Transaction, type EditorState } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  type Rect,
  WidgetType,
} from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import type { LanguageCode } from '../settings.ts'
import { translate, type MessageKey } from '../i18n/index.ts'
import {
  mapRenderedCellOffsetToDocPos,
  serializeTableRect,
  writeClipboardPayload,
  type PendingCellSnapshot,
} from './clipboardSerializer.ts'
import { computeTableColumnLayout } from './tableLayout.ts'
import {
  applyInlineFormattingToText,
  collectLinkReferenceLabels,
  insertLink,
  toggleBold,
  toggleInlineCode,
  toggleItalic,
  toggleStrikethrough,
} from './formatting.ts'
import {
  appendHighlightedText,
  collectSearchMatches,
  mapRawTableCellMatches,
  searchHighlightRangesEqual,
  searchHighlightsChanged,
  type SearchHighlightRange,
} from './searchHighlight.ts'
import {
  buildCellAndAppendRowChanges,
  buildCellChange,
  buildDeleteColumnChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildInsertRowChange,
  buildSetColumnAlignmentChange,
  combineTableChanges,
  parseMarkdownTable,
  type CellAlign,
  type CellOverride,
  type ParsedCell,
  type ParsedTable,
  type TextChange,
} from './tableModel.ts'

const inlineTokenSource =
  '(`+)([^`]+?)\\1|\\[([^\\]]+)\\]\\(([^)\\s]+)\\)|\\*\\*([^*]+)\\*\\*|(?<!\\w)__([^_]+)__(?!\\w)|~~([^~]+)~~|\\*([^*]+)\\*|(?<!\\w)_([^_]+)_(?!\\w)'

export function appendInlineMarkdown(
  container: HTMLElement,
  text: string,
  matches: readonly SearchHighlightRange[] = [],
  baseOffset = 0
) {
  let lastIndex = 0
  const re = new RegExp(inlineTokenSource, 'g')
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendHighlightedText(
        container,
        text.slice(lastIndex, match.index),
        baseOffset + lastIndex,
        matches
      )
    }

    if (match[2] !== undefined) {
      const code = document.createElement('code')
      code.className = 'cm-live-inline-code'
      appendHighlightedText(code, match[2], baseOffset + match.index + match[1].length, matches)
      container.appendChild(code)
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const a = document.createElement('a')
      a.className = 'cm-live-link'
      const labelStart = baseOffset + match.index + 1
      appendHighlightedText(a, match[3], labelStart, matches)
      const urlStart = labelStart + match[3].length + 2
      const urlEnd = urlStart + match[4].length
      let firstUrlMatch: SearchHighlightRange | null = null
      let selectedUrlMatch: SearchHighlightRange | null = null
      for (const m of matches) {
        if (m.to > urlStart && m.from < urlEnd) {
          if (!firstUrlMatch) firstUrlMatch = m
          if (m.selected) {
            selectedUrlMatch = m
            break
          }
        }
      }
      if (firstUrlMatch) {
        a.classList.add('cm-searchMatch')
        const attrMatch = selectedUrlMatch ?? firstUrlMatch
        if (selectedUrlMatch) a.classList.add('cm-searchMatch-selected')
        a.setAttribute('data-match-from', String(attrMatch.from))
        a.setAttribute('data-match-to', String(attrMatch.to))
      }
      a.title = match[4]
      a.setAttribute('data-href', match[4])
      container.appendChild(a)
    } else if (match[5] !== undefined || match[6] !== undefined) {
      const strong = document.createElement('strong')
      strong.className = 'cm-live-strong'
      appendInlineMarkdown(strong, match[5] ?? match[6], matches, baseOffset + match.index + 2)
      container.appendChild(strong)
    } else if (match[7] !== undefined) {
      const del = document.createElement('del')
      del.className = 'cm-live-strike'
      appendInlineMarkdown(del, match[7], matches, baseOffset + match.index + 2)
      container.appendChild(del)
    } else if (match[8] !== undefined || match[9] !== undefined) {
      const em = document.createElement('em')
      em.className = 'cm-live-em'
      appendInlineMarkdown(em, match[8] ?? match[9], matches, baseOffset + match.index + 1)
      container.appendChild(em)
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    appendHighlightedText(container, text.slice(lastIndex), baseOffset + lastIndex, matches)
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

type IconName =
  | 'plus'
  | 'col-left'
  | 'col-right'
  | 'row-above'
  | 'row-below'
  | 'align-left'
  | 'align-center'
  | 'align-right'
  | 'delete'
  | 'copy'
  | 'copy-md'

const ICON_PATHS: Record<IconName, string[]> = {
  plus: ['M8 3.25v9.5', 'M3.25 8h9.5'],
  'col-left': [
    'M10.5 3h2.25a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H10.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
    'M4.75 5.25v5.5',
    'M2 8h5.5',
  ],
  'col-right': [
    'M3.25 3H5.5a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
    'M11.25 5.25v5.5',
    'M8.5 8H14',
  ],
  'row-above': [
    'M3 10.5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v2.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V10.5Z',
    'M8 2v5.5',
    'M5.25 4.75h5.5',
  ],
  'row-below': [
    'M3 3.25a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1V5.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.25Z',
    'M8 8.5V14',
    'M5.25 11.25h5.5',
  ],
  'align-left': ['M2.5 4h11', 'M2.5 8h7.5', 'M2.5 12h9.5'],
  'align-center': ['M2.5 4h11', 'M4.25 8h7.5', 'M3.25 12h9.5'],
  'align-right': ['M2.5 4h11', 'M6 8h7.5', 'M4 12h9.5'],
  delete: ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7'],
  copy: [
    'M5.5 5.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z',
    'M3.5 10.5H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.5',
  ],
  'copy-md': [
    'M2.5 4.5h11a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z',
    'M4.25 9.5v-3l1.75 1.75L7.75 6.5v3',
    'M11 6.25v3.25',
    'M9.75 8.25 11 9.5l1.25-1.25',
  ],
}

function createIcon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICON_PATHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}

type CellNavTarget = { row: number; col: number } | 'append-row'

function getTransactionChangedRange(tr: Transaction): { from: number; to: number } | null {
  let minFrom = Infinity
  let maxTo = -1
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (fromA < minFrom) minFrom = fromA
    if (toA > maxTo) maxTo = toA
  })
  return maxTo >= 0 ? { from: minFrom, to: maxTo } : null
}

function computeCaretAfterExternalTextChange(oldText: string, newText: string): number {
  let prefix = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++
  }
  let caret = newText.length - suffix
  if (caret > 0 && caret < newText.length) {
    const prevCode = newText.charCodeAt(caret - 1)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      caret++
    }
  }
  return caret
}

export const editorLocaleFacet = Facet.define<LanguageCode, LanguageCode>({
  combine: (values) => values[values.length - 1] ?? 'en',
})

export type ClipboardCopyOutcome = 'copied' | 'plain-fallback' | 'failed'

export const editorClipboardNotifyFacet = Facet.define<
  (outcome: ClipboardCopyOutcome) => void,
  ((outcome: ClipboardCopyOutcome) => void) | null
>({
  combine: (values) => values[values.length - 1] ?? null,
})

export interface TableCellSelection {
  anchorRow: number
  anchorCol: number
  focusRow: number
  focusCol: number
}

export interface ActiveTableState {
  tableFrom: number
  tableTo: number
  cellSelection: {
    startRow: number
    endRow: number
    startCol: number
    endCol: number
  } | null
  pendingCell: PendingCellSnapshot | null
  clearSelection: () => void
  extendSelectionByKey: (key: string) => boolean
}

interface TableDomController {
  wrap: HTMLElement
  source: string
  parsed: ParsedTable
  searchMatches: readonly SearchHighlightRange[]
  locale: LanguageCode
  activeRow: number
  activeCol: number
  cellSelection: TableCellSelection | null
  editing: {
    rowIdx: number
    colIdx: number
    input: HTMLTextAreaElement
    isSyncing: boolean
    getRawText: () => string
    syncFromDoc: (nextText: string, updateCancelBaseline?: boolean) => void
    resizeInput: () => void
    detach: () => void
    finish: (commit: boolean, nextTarget?: CellNavTarget, scrollIntoView?: boolean) => void
  } | null
  positionControls: () => void
  applyColumnLayout: () => void
  applyLocale: (locale: LanguageCode) => void
  clearCellSelection: () => void
  extendCellSelectionByKey: (key: string) => boolean
  docPosAtPoint: (x: number, y: number) => number | null
  refreshSearchHighlights: (scrollSelected: boolean) => void
  coordsAt: (pos: number, side: number) => Rect | null
  cleanup: () => void
}

const controllers = new WeakMap<HTMLElement, TableDomController>()
const viewControllers = new WeakMap<EditorView, Set<TableDomController>>()
let pendingCellFocus: { tableFrom: number; row: number; col: number; scrollIntoView?: boolean } | null = null

export function getActiveTableState(view: EditorView): ActiveTableState | null {
  const set = viewControllers.get(view)
  if (!set) return null
  let editingCtrl: TableDomController | null = null
  for (const ctrl of set) {
    if (ctrl.cellSelection) {
      return {
        tableFrom: ctrl.parsed.from,
        tableTo: ctrl.parsed.to,
        cellSelection: {
          startRow: Math.min(ctrl.cellSelection.anchorRow, ctrl.cellSelection.focusRow),
          endRow: Math.max(ctrl.cellSelection.anchorRow, ctrl.cellSelection.focusRow),
          startCol: Math.min(ctrl.cellSelection.anchorCol, ctrl.cellSelection.focusCol),
          endCol: Math.max(ctrl.cellSelection.anchorCol, ctrl.cellSelection.focusCol),
        },
        pendingCell: ctrl.editing
          ? {
              tableFrom: ctrl.parsed.from,
              rowIdx: ctrl.editing.rowIdx,
              colIdx: ctrl.editing.colIdx,
              text: ctrl.editing.getRawText(),
            }
          : null,
        clearSelection: () => ctrl.clearCellSelection(),
        extendSelectionByKey: (key) => ctrl.extendCellSelectionByKey(key),
      }
    }
    if (ctrl.editing) {
      editingCtrl = ctrl
    }
  }
  if (editingCtrl && editingCtrl.editing) {
    return {
      tableFrom: editingCtrl.parsed.from,
      tableTo: editingCtrl.parsed.to,
      cellSelection: null,
      pendingCell: {
        tableFrom: editingCtrl.parsed.from,
        rowIdx: editingCtrl.editing.rowIdx,
        colIdx: editingCtrl.editing.colIdx,
        text: editingCtrl.editing.getRawText(),
      },
      clearSelection: () => editingCtrl?.clearCellSelection(),
      extendSelectionByKey: (key) => editingCtrl?.extendCellSelectionByKey(key) ?? false,
    }
  }
  return null
}

export function clearAllTableSelections(view: EditorView, except?: TableDomController) {
  const set = viewControllers.get(view)
  if (!set) return
  for (const ctrl of set) {
    if (ctrl !== except) {
      ctrl.clearCellSelection()
    }
  }
}

export function getTableCellDocPosAtPoint(view: EditorView, x: number, y: number): number | null {
  const set = viewControllers.get(view)
  if (!set) return null
  for (const ctrl of set) {
    const pos = ctrl.docPosAtPoint(x, y)
    if (pos !== null) return pos
  }
  return null
}

export class TableWidget extends WidgetType {
  readonly source: string
  readonly from: number
  readonly to: number
  readonly searchMatches: readonly SearchHighlightRange[]
  readonly locale: LanguageCode

  constructor(
    source: string,
    from: number,
    to: number,
    searchMatches: readonly SearchHighlightRange[] = [],
    locale: LanguageCode = 'en'
  ) {
    super()
    this.source = source
    this.from = from
    this.to = to
    this.searchMatches = searchMatches
    this.locale = locale
  }

  eq(other: TableWidget) {
    return (
      other.source === this.source &&
      other.from === this.from &&
      other.to === this.to &&
      other.locale === this.locale &&
      searchHighlightRangesEqual(other.searchMatches, this.searchMatches)
    )
  }

  updateDOM(dom: HTMLElement): boolean {
    const controller = controllers.get(dom)
    if (!controller) return false

    if (this.locale !== controller.locale) {
      controller.applyLocale(this.locale)
    }

    if (!controller.editing) {
      if (
        this.source === controller.source &&
        this.from === controller.parsed.from &&
        this.to === controller.parsed.to
      ) {
        controller.searchMatches = this.searchMatches
        controller.refreshSearchHighlights(true)
        return true
      }
      return false
    }

    const nextParsed = parseMarkdownTable(this.source, this.from)
    if (!nextParsed) return false

    // Keep the DOM (and active cell input caret) alive while typing in a cell
    // as long as the table grid dimensions and column alignments haven't changed.
    if (
      nextParsed.rows.length !== controller.parsed.rows.length ||
      nextParsed.colCount !== controller.parsed.colCount ||
      nextParsed.alignments.some((a, i) => a !== controller.parsed.alignments[i])
    ) {
      return false
    }

    const sourceChanged = this.source !== controller.source
    const matchesChanged = !searchHighlightRangesEqual(controller.searchMatches, this.searchMatches)
    controller.source = this.source
    controller.parsed = nextParsed
    controller.searchMatches = this.searchMatches
    if (!controller.editing.isSyncing && sourceChanged) {
      const { rowIdx, colIdx } = controller.editing
      const nextRow = rowIdx === 0 ? nextParsed.headers : nextParsed.rows[rowIdx - 1]
      const nextCell = nextRow?.[colIdx]
      if (nextCell) {
        controller.editing.syncFromDoc(nextCell.text, true)
      }
      controller.refreshSearchHighlights(false)
      controller.applyColumnLayout()
    } else if (matchesChanged) {
      controller.refreshSearchHighlights(false)
    }
    controller.positionControls()
    return true
  }

  destroy(dom: HTMLElement) {
    const controller = controllers.get(dom)
    controller?.cleanup()
  }

  coordsAt(dom: HTMLElement, pos: number, side: number): Rect | null {
    const controller = controllers.get(dom)
    return controller ? controller.coordsAt(pos, side) : null
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div')
    wrap.className = 'cm-live-table-wrap'

    const initialParsed = parseMarkdownTable(this.source, this.from)
    if (!initialParsed) {
      wrap.textContent = this.source
      return wrap
    }

    const scrollBox = document.createElement('div')
    scrollBox.className = 'cm-live-table-scroll'

    const table = document.createElement('table')
    table.className = 'cm-live-table'

    const colgroup = document.createElement('colgroup')
    const colElements: HTMLTableColElement[] = []
    for (let i = 0; i < initialParsed.colCount; i++) {
      const col = document.createElement('col')
      colgroup.appendChild(col)
      colElements.push(col)
    }
    table.appendChild(colgroup)

    const cellElements: HTMLTableCellElement[][] = []

    let lastMeasuredWidth = 0
    const applyColumnLayout = () => {
      const measuredWidth = scrollBox.clientWidth || wrap.clientWidth || 0
      lastMeasuredWidth = measuredWidth
      const layout = computeTableColumnLayout(
        controller.parsed,
        measuredWidth > 0 ? measuredWidth : undefined
      )
      table.style.minWidth = `${layout.minTableWidthPx}px`
      layout.percentages.forEach((pct, idx) => {
        const colEl = colElements[idx]
        if (colEl) {
          colEl.style.width = `${pct.toFixed(3)}%`
        }
      })
    }

    const controller: TableDomController = {
      wrap,
      source: this.source,
      parsed: initialParsed,
      searchMatches: this.searchMatches,
      locale: this.locale,
      activeRow: 0,
      activeCol: 0,
      cellSelection: null,
      editing: null,
      positionControls: () => {},
      applyColumnLayout,
      applyLocale: () => {},
      clearCellSelection: () => {},
      extendCellSelectionByKey: () => false,
      docPosAtPoint: () => null,
      refreshSearchHighlights: () => {},
      coordsAt: () => null,
      cleanup: () => {},
    }
    controllers.set(wrap, controller)
    let ctrlSet = viewControllers.get(view)
    if (!ctrlSet) {
      ctrlSet = new Set()
      viewControllers.set(view, ctrlSet)
    }
    ctrlSet.add(controller)
    applyColumnLayout()

    const t = (key: MessageKey) => translate(controller.locale, key)

    const getPendingSnapshot = (): PendingCellSnapshot | null => {
      if (!controller.editing) return null
      return {
        tableFrom: controller.parsed.from,
        rowIdx: controller.editing.rowIdx,
        colIdx: controller.editing.colIdx,
        text: controller.editing.getRawText(),
      }
    }

    const notifyCopied = (outcome: ClipboardCopyOutcome) => {
      const cb = view.state.facet(editorClipboardNotifyFacet)
      cb?.(outcome)
    }

    const resolveCellCharOffsetAtPoint = (cellEl: HTMLElement, x: number, y: number): number => {
      const textLen = (cellEl.textContent ?? '').length
      if (textLen === 0) return 0

      if (typeof document !== 'undefined') {
        let hitNode: Node | null = null
        let hitOffset = 0
        const docAny = document as Document & {
          caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node; offset: number } | null
          caretRangeFromPoint?: (px: number, py: number) => Range | null
        }
        if (typeof docAny.caretPositionFromPoint === 'function') {
          const pos = docAny.caretPositionFromPoint(x, y)
          if (pos) {
            hitNode = pos.offsetNode
            hitOffset = pos.offset
          }
        } else if (typeof docAny.caretRangeFromPoint === 'function') {
          const range = docAny.caretRangeFromPoint(x, y)
          if (range) {
            hitNode = range.startContainer
            hitOffset = range.startOffset
          }
        }

        if (hitNode && typeof cellEl.contains === 'function' && cellEl.contains(hitNode)) {
          if (typeof document.createRange === 'function') {
            try {
              const prefixRange = document.createRange()
              prefixRange.selectNodeContents(cellEl)
              prefixRange.setEnd(hitNode, hitOffset)
              return Math.max(0, Math.min(textLen, prefixRange.toString().length))
            } catch {
              // Fall through to proportional estimate
            }
          }
        }
      }

      if (typeof cellEl.getBoundingClientRect === 'function') {
        const rect = cellEl.getBoundingClientRect()
        if (rect.width > 0) {
          const ratio = Math.max(0, Math.min(1, (x - rect.left) / rect.width))
          return Math.round(ratio * textLen)
        }
      }
      return 0
    }

    const renderCellSelection = () => {
      const sel = controller.cellSelection
      const r0 = sel ? Math.min(sel.anchorRow, sel.focusRow) : -1
      const r1 = sel ? Math.max(sel.anchorRow, sel.focusRow) : -1
      const c0 = sel ? Math.min(sel.anchorCol, sel.focusCol) : -1
      const c1 = sel ? Math.max(sel.anchorCol, sel.focusCol) : -1
      wrap.classList.toggle('cm-live-table-has-selection', sel !== null)
      for (let r = 0; r < cellElements.length; r++) {
        const rowEls = cellElements[r]
        if (!rowEls) continue
        for (let c = 0; c < rowEls.length; c++) {
          const selected = sel !== null && r >= r0 && r <= r1 && c >= c0 && c <= c1
          rowEls[c].classList.toggle('cm-live-cell-selected', selected)
        }
      }
    }

    controller.clearCellSelection = () => {
      if (!controller.cellSelection) return
      controller.cellSelection = null
      renderCellSelection()
    }

    const setCellSelection = (anchorRow: number, anchorCol: number, focusRow: number, focusCol: number) => {
      clearAllTableSelections(view, controller)
      const maxRow = Math.max(0, getRowCount() - 1)
      const maxCol = Math.max(0, controller.parsed.colCount - 1)
      controller.cellSelection = {
        anchorRow: Math.max(0, Math.min(maxRow, anchorRow)),
        anchorCol: Math.max(0, Math.min(maxCol, anchorCol)),
        focusRow: Math.max(0, Math.min(maxRow, focusRow)),
        focusCol: Math.max(0, Math.min(maxCol, focusCol)),
      }
      controller.activeRow = controller.cellSelection.focusRow
      controller.activeCol = controller.cellSelection.focusCol
      renderCellSelection()
      controller.positionControls()
    }

    controller.extendCellSelectionByKey = (key: string): boolean => {
      if (!controller.cellSelection) return false
      const { anchorRow, anchorCol, focusRow, focusCol } = controller.cellSelection
      const maxRow = Math.max(0, getRowCount() - 1)
      const maxCol = Math.max(0, controller.parsed.colCount - 1)
      let nextRow = focusRow
      let nextCol = focusCol
      if (key === 'ArrowUp') nextRow = Math.max(0, focusRow - 1)
      else if (key === 'ArrowDown') nextRow = Math.min(maxRow, focusRow + 1)
      else if (key === 'ArrowLeft') nextCol = Math.max(0, focusCol - 1)
      else if (key === 'ArrowRight') nextCol = Math.min(maxCol, focusCol + 1)
      else return false
      setCellSelection(anchorRow, anchorCol, nextRow, nextCol)
      return true
    }

    controller.docPosAtPoint = (x: number, y: number): number | null => {
      if (typeof wrap.getBoundingClientRect !== 'function') return null
      const wrapRect = wrap.getBoundingClientRect()
      if (y < wrapRect.top || y > wrapRect.bottom || x < wrapRect.left || x > wrapRect.right) {
        return null
      }
      for (let r = 0; r < cellElements.length; r++) {
        const rowEls = cellElements[r]
        if (!rowEls) continue
        for (let c = 0; c < rowEls.length; c++) {
          const el = rowEls[c]
          if (typeof el.getBoundingClientRect !== 'function') continue
          const rect = el.getBoundingClientRect()
          if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
            const cell = getCell(r, c)
            if (cell) {
              const charOffset = resolveCellCharOffsetAtPoint(el, x, y)
              return mapRenderedCellOffsetToDocPos(view.state.doc.toString(), cell, charOffset)
            }
          }
        }
      }
      return y < (wrapRect.top + wrapRect.bottom) / 2
        ? controller.parsed.from
        : controller.parsed.to
    }

    const getCell = (rowIdx: number, colIdx: number): ParsedCell | undefined => {
      const row = rowIdx === 0 ? controller.parsed.headers : controller.parsed.rows[rowIdx - 1]
      return row?.[colIdx]
    }

    const getRowCount = () => 1 + controller.parsed.rows.length

    const renderCellContent = (
      el: HTMLTableCellElement,
      text: string,
      cell?: ParsedCell
    ) => {
      el.textContent = ''
      const cellMatches = cell
        ? mapRawTableCellMatches(controller.source, controller.parsed.from, cell, controller.searchMatches)
        : []
      appendInlineMarkdown(el, text, cellMatches)
    }

    const scrollSelectedMatchHorizontallyIntoView = () => {
      if (scrollBox.scrollWidth <= scrollBox.clientWidth) return
      const selectedEl = table.querySelector('.cm-searchMatch-selected')
      if (!selectedEl || typeof selectedEl.getBoundingClientRect !== 'function') return
      const boxRect = scrollBox.getBoundingClientRect()
      const elRect = selectedEl.getBoundingClientRect()
      const pad = 16
      if (elRect.left < boxRect.left + pad) {
        scrollBox.scrollLeft = Math.max(0, scrollBox.scrollLeft - (boxRect.left + pad - elRect.left))
      } else if (elRect.right > boxRect.right - pad) {
        scrollBox.scrollLeft += elRect.right - (boxRect.right - pad)
      }
    }

    const toRect = (el: { getBoundingClientRect: () => DOMRect | Rect }): Rect | null => {
      const r = el.getBoundingClientRect()
      if (r.right - r.left <= 0 && r.bottom - r.top <= 0) return null
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
    }

    controller.coordsAt = (pos: number): Rect | null => {
      const docPos = controller.parsed.from + pos

      const resolveCellRect = (
        cell: ParsedCell,
        cellEl: HTMLTableCellElement
      ): Rect | null => {
        const selectedMatch = controller.searchMatches.find(
          (m) => m.selected && docPos >= m.from && docPos <= m.to
        )
        if (selectedMatch && typeof cellEl.querySelectorAll === 'function') {
          const mapped = mapRawTableCellMatches(
            controller.source,
            controller.parsed.from,
            cell,
            [selectedMatch]
          )[0]
          const selectedEls = cellEl.querySelectorAll('.cm-searchMatch-selected')
          if (mapped && selectedEls.length > 0) {
            const wantFrom = String(mapped.from)
            const wantTo = String(mapped.to)
            let union: Rect | null = null
            for (const el of Array.from(selectedEls)) {
              if (
                typeof el.getAttribute === 'function' &&
                el.getAttribute('data-match-from') === wantFrom &&
                el.getAttribute('data-match-to') === wantTo &&
                typeof el.getBoundingClientRect === 'function'
              ) {
                const r = toRect(el)
                if (!r) continue
                union = union
                  ? {
                      left: Math.min(union.left, r.left),
                      right: Math.max(union.right, r.right),
                      top: Math.min(union.top, r.top),
                      bottom: Math.max(union.bottom, r.bottom),
                    }
                  : r
              }
            }
            if (union) return union
          }
          const fallbackEl = selectedEls[0]
          if (fallbackEl && typeof fallbackEl.getBoundingClientRect === 'function') {
            const rect = toRect(fallbackEl)
            if (rect) return rect
          }
        }
        return toRect(cellEl)
      }

      const checkRow = (
        cells: ParsedCell[],
        rowIdx: number,
        lineFrom: number,
        lineTo: number
      ): Rect | null => {
        if (docPos < lineFrom || docPos > lineTo) return null
        for (let colIdx = 0; colIdx < cells.length; colIdx++) {
          const cell = cells[colIdx]
          if (!cell.synthetic && docPos >= cell.rawFrom && docPos <= cell.rawTo) {
            const cellEl = cellElements[rowIdx]?.[colIdx]
            if (cellEl) return resolveCellRect(cell, cellEl)
          }
        }
        const fallbackEl = cellElements[rowIdx]?.[0]
        return fallbackEl ? toRect(fallbackEl) : null
      }

      const headerRect = checkRow(
        controller.parsed.headers,
        0,
        controller.parsed.headerRow.lineFrom,
        controller.parsed.headerRow.lineTo
      )
      if (headerRect) return headerRect

      for (let i = 0; i < controller.parsed.bodyRows.length; i++) {
        const bodyRow = controller.parsed.bodyRows[i]
        const bodyRect = checkRow(
          controller.parsed.rows[i] ?? [],
          i + 1,
          bodyRow.lineFrom,
          bodyRow.lineTo
        )
        if (bodyRect) return bodyRect
      }

      return null
    }

    controller.refreshSearchHighlights = (scrollSelected: boolean) => {
      for (let rowIdx = 0; rowIdx < cellElements.length; rowIdx++) {
        const rowEls = cellElements[rowIdx]
        if (!rowEls) continue
        for (let colIdx = 0; colIdx < rowEls.length; colIdx++) {
          if (
            controller.editing &&
            controller.editing.rowIdx === rowIdx &&
            controller.editing.colIdx === colIdx
          ) {
            continue
          }
          const cell = getCell(rowIdx, colIdx)
          const el = rowEls[colIdx]
          if (cell && el) {
            renderCellContent(el, cell.text, cell)
          }
        }
      }
      if (scrollSelected) {
        scrollSelectedMatchHorizontallyIntoView()
      }
    }

    const clearDangerPreview = () => {
      for (const row of cellElements) {
        for (const el of row) {
          el.classList.remove('cm-live-cell-danger-preview')
        }
      }
    }

    const previewDangerColumn = (colIdx: number) => {
      clearDangerPreview()
      if (controller.parsed.colCount <= 1) return
      for (const row of cellElements) {
        row[colIdx]?.classList.add('cm-live-cell-danger-preview')
      }
    }

    const previewDangerRow = (rowIdx: number) => {
      clearDangerPreview()
      if (rowIdx < 1) return
      const row = cellElements[rowIdx]
      if (!row) return
      for (const el of row) {
        el.classList.add('cm-live-cell-danger-preview')
      }
    }

    const anchorSelectionInTable = (pos: number) => {
      if (view.state.readOnly || !view.state.selection) return
      const main = view.state.selection.main
      if (main.from >= controller.parsed.from && main.to <= controller.parsed.to) return
      const clamped = Math.max(0, Math.min(view.state.doc.length, pos))
      view.dispatch({
        selection: { anchor: clamped },
        annotations: Transaction.addToHistory.of(false),
      })
    }

    const enterCellEdit = (rowIdx: number, colIdx: number, scrollIntoView = false) => {
      if (view.state.readOnly) return
      const el = cellElements[rowIdx]?.[colIdx]
      const cell = getCell(rowIdx, colIdx)
      if (
        !el ||
        !cell ||
        (controller.editing &&
          controller.editing.rowIdx === rowIdx &&
          controller.editing.colIdx === colIdx)
      ) {
        return
      }

      controller.activeRow = rowIdx
      controller.activeCol = colIdx
      wrap.classList.add('cm-live-table-editing')

      const initialText = cell.text
      const input = document.createElement('textarea')
      input.className = 'cm-live-cell-input'
      input.rows = 1
      input.value = initialText
      input.setAttribute('aria-label', t(rowIdx === 0 ? 'table.editHeaderCell' : 'table.editCell'))

      el.classList.add('cm-live-cell-editing')
      el.textContent = ''
      el.appendChild(input)

      const resizeInput = () => {
        const prevHeight = input.style.height
        input.style.height = 'auto'
        input.style.height = input.scrollHeight > 0 ? `${input.scrollHeight}px` : prevHeight
      }
      resizeInput()
      input.focus({ preventScroll: true })
      input.setSelectionRange(initialText.length, initialText.length)
      if (scrollIntoView) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }

      let finished = false
      let hasDispatchedInSession = false
      let pendingSyncKind: 'type' | 'paste' = 'type'
      let sessionSteps = 0
      let cancelBaselineText = initialText
      let lastEditWasUnsyncedWhitespace = false
      let pendingRedoWhitespace: { value: string; stepsBack: number } | null = null

      const getRawText = () => input.value.replace(/\r?\n/g, ' ')

      const syncFromDoc = (nextText: string, fromExternalUpdate = false) => {
        if (fromExternalUpdate && (!hasDispatchedInSession || sessionSteps <= 0)) {
          cancelBaselineText = nextText
        }
        const prevText = input.value
        if (getRawText() === nextText && prevText === nextText) return
        const caret = computeCaretAfterExternalTextChange(prevText, nextText)
        input.value = nextText
        if (typeof input.setSelectionRange === 'function') {
          input.setSelectionRange(caret, caret)
        }
        resizeInput()
      }

      const syncCurrentValue = (kind: 'type' | 'format' | 'paste' = 'type') => {
        if (view.state.readOnly) return
        const rawText = getRawText()
        const change = buildCellChange(controller.parsed, rowIdx, colIdx, rawText)
        if (!change) {
          const currentCellText = getCell(rowIdx, colIdx)?.text ?? ''
          lastEditWasUnsyncedWhitespace = rawText !== currentCellText
          return
        }
        lastEditWasUnsyncedWhitespace = false
        const annotations =
          kind === 'format' || kind === 'paste'
            ? [isolateHistory.of('full')]
            : !hasDispatchedInSession
              ? [isolateHistory.of('before')]
              : []
        const userEvent =
          kind === 'format'
            ? 'input.format'
            : kind === 'paste'
              ? 'input.paste'
              : 'input.type'
        const depthBefore = undoDepth(view.state)
        const wasFirstInSession = !hasDispatchedInSession
        hasDispatchedInSession = true
        if (controller.editing) {
          controller.editing.isSyncing = true
        }
        try {
          anchorSelectionInTable(change.from)
          view.dispatch({
            changes: change,
            annotations,
            userEvent,
          })
        } finally {
          if (controller.editing) {
            controller.editing.isSyncing = false
          }
        }
        const depthAfter = undoDepth(view.state)
        if (wasFirstInSession || depthAfter !== depthBefore) {
          if (sessionSteps < 0) {
            sessionSteps = 0
          }
          sessionSteps++
        }
      }

      const detach = () => {
        if (finished) return
        finished = true
        if (controller.editing?.detach === detach) {
          controller.editing = null
        }
        el.classList.remove('cm-live-cell-editing')
        wrap.classList.remove('cm-live-table-editing')
        input.removeEventListener('input', onInput)
        input.removeEventListener('blur', onBlur)
        input.removeEventListener('keydown', onKeyDown)
        input.removeEventListener('paste', onPaste)
        if (input.parentNode === el) {
          input.remove()
        }
      }

      const finish = (commit: boolean, nextTarget?: CellNavTarget, scrollIntoView = false) => {
        if (finished) return
        const rawValue = getRawText().trim()
        detach()
        if (view.state.readOnly) {
          const currentCell = getCell(rowIdx, colIdx)
          renderCellContent(el, currentCell?.text ?? initialText, currentCell)
          controller.applyColumnLayout()
          controller.positionControls()
          return
        }

        const tableFrom = controller.parsed.from

        if (nextTarget === 'append-row') {
          const changes = buildCellAndAppendRowChanges(
            controller.parsed,
            rowIdx,
            colIdx,
            commit ? rawValue : cancelBaselineText
          )
          pendingCellFocus = { tableFrom, row: getRowCount(), col: 0, scrollIntoView: true }
          anchorSelectionInTable(changes[0].from)
          view.dispatch({ changes })
          return
        }

        const finalText = commit ? rawValue : cancelBaselineText
        const change = buildCellChange(controller.parsed, rowIdx, colIdx, finalText)
        if (change) {
          if (nextTarget) {
            pendingCellFocus = {
              tableFrom,
              row: nextTarget.row,
              col: nextTarget.col,
              scrollIntoView,
            }
          }
          anchorSelectionInTable(change.from)
          view.dispatch({ changes: change })
          return
        }

        const currentCell = getCell(rowIdx, colIdx)
        renderCellContent(el, currentCell?.text ?? finalText, currentCell)
        controller.applyColumnLayout()
        controller.positionControls()
        if (nextTarget) {
          enterCellEdit(nextTarget.row, nextTarget.col, scrollIntoView)
        }
      }

      const onInput = (e: Event) => {
        pendingRedoWhitespace = null
        const inputType = (e as InputEvent).inputType
        const kind =
          pendingSyncKind === 'paste' || inputType === 'insertFromPaste' ? 'paste' : 'type'
        pendingSyncKind = 'type'
        resizeInput()
        syncCurrentValue(kind)
        controller.positionControls()
      }

      const onBlur = () => {
        finish(true)
      }

      const onPaste = (e: ClipboardEvent) => {
        const rawText = e.clipboardData?.getData('text/plain')
        if (rawText === undefined || !/\r?\n/.test(rawText)) {
          return
        }
        e.preventDefault()
        const sanitized = rawText.replace(/\r?\n/g, ' ')
        let inserted = false
        pendingSyncKind = 'paste'
        try {
          inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, sanitized)
        } catch {
          inserted = false
        }
        if (!inserted) {
          pendingRedoWhitespace = null
          pendingSyncKind = 'type'
          const start = input.selectionStart ?? input.value.length
          const end = input.selectionEnd ?? input.value.length
          input.setRangeText(sanitized, start, end, 'end')
          resizeInput()
          syncCurrentValue('paste')
          controller.positionControls()
        }
      }

      const runHistoryCommand = (cmd: typeof undo) => {
        let handled = false
        cmd({
          state: view.state,
          dispatch(tr) {
            handled = true
            const changedRange = getTransactionChangedRange(tr)
            const staysInTable =
              changedRange !== null &&
              changedRange.from >= controller.parsed.from &&
              changedRange.to <= controller.parsed.to
            if (staysInTable && tr.scrollIntoView) {
              ;(tr as { scrollIntoView: boolean }).scrollIntoView = false
            }
            view.dispatch(tr)
          },
        })
        return handled
      }

      const onKeyDown = (e: KeyboardEvent) => {
        const mod = e.ctrlKey || e.metaKey
        if (mod && !e.altKey) {
          const key = e.key.toLowerCase()
          if (key === 'z' && !e.shiftKey) {
            e.preventDefault()
            e.stopPropagation()
            const currentCellText = getCell(rowIdx, colIdx)?.text ?? ''
            if (lastEditWasUnsyncedWhitespace && getRawText() !== currentCellText) {
              lastEditWasUnsyncedWhitespace = false
              pendingRedoWhitespace = { value: input.value, stepsBack: 0 }
              syncFromDoc(currentCellText)
              controller.positionControls()
              return
            }
            lastEditWasUnsyncedWhitespace = false
            if (hasDispatchedInSession) {
              sessionSteps--
            }
            const undone = runHistoryCommand(undo)
            if (!undone && hasDispatchedInSession) {
              sessionSteps++
            }
            if (undone && pendingRedoWhitespace !== null) {
              pendingRedoWhitespace.stepsBack++
            }
            return
          }
          if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) {
            e.preventDefault()
            e.stopPropagation()
            if (pendingRedoWhitespace !== null && pendingRedoWhitespace.stepsBack === 0) {
              const restored = pendingRedoWhitespace.value
              pendingRedoWhitespace = null
              lastEditWasUnsyncedWhitespace = true
              syncFromDoc(restored)
              controller.positionControls()
              return
            }
            if (hasDispatchedInSession) {
              sessionSteps++
            }
            const redone = runHistoryCommand(redo)
            if (!redone && hasDispatchedInSession) {
              sessionSteps--
            }
            if (redone && pendingRedoWhitespace !== null) {
              pendingRedoWhitespace.stepsBack--
            }
            return
          }
          const formatCmd =
            !e.shiftKey && key === 'b'
              ? toggleBold
              : !e.shiftKey && key === 'i'
                ? toggleItalic
                : e.shiftKey && key === 'x'
                  ? toggleStrikethrough
                  : !e.shiftKey && (e.key === '`' || e.code === 'Backquote')
                    ? toggleInlineCode
                    : e.shiftKey && key === 'k'
                      ? insertLink
                      : null
          if (formatCmd) {
            e.preventDefault()
            e.stopPropagation()
            const start = input.selectionStart ?? 0
            const end = input.selectionEnd ?? start
            const referenceLabels =
              formatCmd !== insertLink && input.value.includes('[') && view.state?.doc
                ? collectLinkReferenceLabels(view.state)
                : undefined
            const formatted = applyInlineFormattingToText(input.value, start, end, formatCmd, {
              referenceLabels,
            })
            if (formatted) {
              pendingRedoWhitespace = null
              input.value = formatted.text
              input.setSelectionRange(formatted.selectionStart, formatted.selectionEnd)
              resizeInput()
              syncCurrentValue('format')
              controller.positionControls()
            }
            return
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          finish(false)
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          e.stopPropagation()
          const nextRow = rowIdx + 1
          if (nextRow < getRowCount()) {
            finish(true, { row: nextRow, col: colIdx }, true)
          } else {
            finish(true)
          }
          return
        }
        if (e.key === 'Tab') {
          e.preventDefault()
          e.stopPropagation()
          const totalCols = controller.parsed.colCount
          if (e.shiftKey) {
            if (colIdx > 0) {
              finish(true, { row: rowIdx, col: colIdx - 1 }, true)
            } else if (rowIdx > 0) {
              finish(true, { row: rowIdx - 1, col: totalCols - 1 }, true)
            } else {
              finish(true)
            }
          } else {
            if (colIdx + 1 < totalCols) {
              finish(true, { row: rowIdx, col: colIdx + 1 }, true)
            } else if (rowIdx + 1 < getRowCount()) {
              finish(true, { row: rowIdx + 1, col: 0 }, true)
            } else {
              finish(true, 'append-row', true)
            }
          }
          return
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          e.stopPropagation()
        }
      }

      controller.editing = {
        rowIdx,
        colIdx,
        input,
        isSyncing: false,
        getRawText,
        syncFromDoc,
        resizeInput,
        detach,
        finish,
      }
      input.addEventListener('input', onInput)
      input.addEventListener('blur', onBlur)
      input.addEventListener('keydown', onKeyDown)
      input.addEventListener('paste', onPaste)
      controller.positionControls()
    }

    const findCellCoords = (target: EventTarget | null): { row: number; col: number } | null => {
      if (!target || typeof (target as HTMLElement).closest !== 'function') return null
      const cellEl = (target as HTMLElement).closest('td, th') as HTMLTableCellElement | null
      if (!cellEl || !table.contains(cellEl)) return null
      const rAttr = cellEl.getAttribute('data-row')
      const cAttr = cellEl.getAttribute('data-col')
      if (rAttr === null || cAttr === null) return null
      return { row: Number(rAttr), col: Number(cAttr) }
    }

    const bindCell = (
      el: HTMLTableCellElement,
      cell: ParsedCell,
      rowIdx: number,
      colIdx: number
    ) => {
      el.setAttribute('data-row', String(rowIdx))
      el.setAttribute('data-col', String(colIdx))
      const align = initialParsed.alignments[colIdx]
      if (align) el.style.textAlign = align
      renderCellContent(el, cell.text, cell)
      el.addEventListener('mouseenter', () => {
        if (controller.editing) return
        if (controller.activeRow !== rowIdx || controller.activeCol !== colIdx) {
          controller.activeRow = rowIdx
          controller.activeCol = colIdx
          clearDangerPreview()
          controller.positionControls()
        }
      })
      el.addEventListener('mousedown', (e) => {
        if (typeof e.button === 'number' && e.button !== 0) return
        if (
          controller.editing &&
          controller.editing.rowIdx === rowIdx &&
          controller.editing.colIdx === colIdx
        ) {
          if (e.target !== controller.editing.input) {
            e.preventDefault()
            e.stopPropagation()
            controller.editing.input.focus({ preventScroll: true })
          }
          return
        }
        e.preventDefault()
        e.stopPropagation()

        // Shift+Click extends rectangular table selection
        if (e.shiftKey) {
          if (controller.editing) {
            controller.editing.finish(true)
          }
          const anchorRow = controller.cellSelection?.anchorRow ?? controller.activeRow
          const anchorCol = controller.cellSelection?.anchorCol ?? controller.activeCol
          setCellSelection(anchorRow, anchorCol, rowIdx, colIdx)
          view.focus()
          return
        }

        // Preserve immediate edit behavior in non-browser/synthetic unit test environments
        if (
          typeof e.clientX !== 'number' ||
          typeof window === 'undefined' ||
          typeof window.addEventListener !== 'function'
        ) {
          controller.clearCellSelection()
          if (controller.editing) {
            controller.editing.finish(true, { row: rowIdx, col: colIdx })
          } else {
            enterCellEdit(rowIdx, colIdx)
          }
          return
        }

        const startX = e.clientX
        const startY = e.clientY
        const startCell = getCell(rowIdx, colIdx)
        let dragging = false
        let crossBlockAnchor: number | null = null

        const onMouseMove = (moveEvent: MouseEvent) => {
          const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY)
          const hovered = findCellCoords(moveEvent.target)
          if (!dragging && dist < 5 && (!hovered || (hovered.row === rowIdx && hovered.col === colIdx))) {
            return
          }
          if (!dragging) {
            dragging = true
            if (controller.editing) {
              controller.editing.finish(true)
            }
          }

          if (hovered && crossBlockAnchor === null) {
            setCellSelection(rowIdx, colIdx, hovered.row, hovered.col)
            return
          }

          // Pointer left the table: transition to a linear CodeMirror selection across blocks
          if (crossBlockAnchor === null) {
            if (startCell) {
              const startOffset = resolveCellCharOffsetAtPoint(el, startX, startY)
              crossBlockAnchor = mapRenderedCellOffsetToDocPos(
                view.state.doc.toString(),
                startCell,
                startOffset
              )
            } else {
              crossBlockAnchor = controller.parsed.from
            }
            controller.clearCellSelection()
          }
          let headPos = getTableCellDocPosAtPoint(view, moveEvent.clientX, moveEvent.clientY)
          if (headPos === null) {
            headPos = view.posAtCoords({ x: moveEvent.clientX, y: moveEvent.clientY })
          }
          if (headPos !== null) {
            view.dispatch({
              selection: { anchor: crossBlockAnchor, head: headPos },
              annotations: Transaction.addToHistory.of(false),
            })
          }
        }

        const onMouseUp = () => {
          window.removeEventListener('mousemove', onMouseMove)
          window.removeEventListener('mouseup', onMouseUp)
          if (!dragging) {
            controller.clearCellSelection()
            if (controller.editing) {
              controller.editing.finish(true, { row: rowIdx, col: colIdx })
            } else {
              enterCellEdit(rowIdx, colIdx)
            }
          } else {
            view.focus()
          }
        }

        window.addEventListener('mousemove', onMouseMove)
        window.addEventListener('mouseup', onMouseUp)
      })
    }

    const thead = document.createElement('thead')
    const headTr = document.createElement('tr')
    const headEls: HTMLTableCellElement[] = []
    initialParsed.headers.forEach((cell, colIdx) => {
      const th = document.createElement('th')
      bindCell(th, cell, 0, colIdx)
      headTr.appendChild(th)
      headEls.push(th)
    })
    cellElements.push(headEls)
    thead.appendChild(headTr)
    table.appendChild(thead)

    if (initialParsed.rows.length > 0) {
      const tbody = document.createElement('tbody')
      initialParsed.rows.forEach((row, bodyRowIdx) => {
        const tr = document.createElement('tr')
        const rowEls: HTMLTableCellElement[] = []
        const rowIdx = bodyRowIdx + 1
        row.forEach((cell, colIdx) => {
          const td = document.createElement('td')
          bindCell(td, cell, rowIdx, colIdx)
          tr.appendChild(td)
          rowEls.push(td)
        })
        cellElements.push(rowEls)
        tbody.appendChild(tr)
      })
      table.appendChild(tbody)
    }

    scrollBox.appendChild(table)
    wrap.appendChild(scrollBox)

    // Helper for Zettlr-style structural edits that preserve active cell edits atomically
    const runStructuralAction = (
      buildChanges: (parsed: ParsedTable, editingSnapshot?: CellOverride) => TextChange[],
      getNextFocus: (parsed: ParsedTable, editingSnapshot?: CellOverride) => {
        row: number
        col: number
      } | null
    ) => {
      if (view.state.readOnly) return
      clearDangerPreview()
      const editingSnapshot: CellOverride | undefined = controller.editing
        ? {
            rowIdx: controller.editing.rowIdx,
            colIdx: controller.editing.colIdx,
            text: controller.editing.getRawText(),
          }
        : undefined

      const changes = buildChanges(controller.parsed, editingSnapshot)
      if (changes.length === 0) return

      const nextFocus = getNextFocus(controller.parsed, editingSnapshot)
      const tableFrom = controller.parsed.from

      if (controller.editing) {
        controller.editing.detach()
      }

      if (nextFocus) {
        pendingCellFocus = {
          tableFrom,
          row: nextFocus.row,
          col: nextFocus.col,
          scrollIntoView: true,
        }
      }

      anchorSelectionInTable(changes[0].from)
      view.dispatch({ changes })
    }

    const localizedControls: Array<{ el: HTMLElement; key: MessageKey; setTitle?: boolean }> = []
    const registerLocalized = (el: HTMLElement, key: MessageKey, setTitle = true) => {
      localizedControls.push({ el, key, setTitle })
      const label = t(key)
      el.setAttribute('aria-label', label)
      if (setTitle) {
        el.title = label
      }
    }

    controller.applyLocale = (nextLocale: LanguageCode) => {
      controller.locale = nextLocale
      for (const item of localizedControls) {
        const label = translate(nextLocale, item.key)
        item.el.setAttribute('aria-label', label)
        if (item.setTitle) {
          item.el.title = label
        }
      }
      if (controller.editing) {
        controller.editing.input.setAttribute(
          'aria-label',
          translate(
            nextLocale,
            controller.editing.rowIdx === 0 ? 'table.editHeaderCell' : 'table.editCell'
          )
        )
      }
    }

    const createControlButton = (
      icon: IconName,
      labelKey: MessageKey,
      onAction: () => void,
      className = 'cm-live-table-btn'
    ): HTMLButtonElement => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.tabIndex = 0
      btn.className = className
      registerLocalized(btn, labelKey, true)
      btn.appendChild(createIcon(icon))
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (btn.disabled) return
        onAction()
      })
      return btn
    }

    const createSeparator = () => {
      const sep = document.createElement('span')
      sep.className = 'cm-live-table-sep'
      sep.setAttribute('aria-hidden', 'true')
      return sep
    }

    // Top edge bar: column controls (insert left/right, alignment, delete column)
    const topBar = document.createElement('div')
    topBar.className = 'cm-live-table-bar cm-live-table-bar-top'
    topBar.setAttribute('role', 'toolbar')
    registerLocalized(topBar, 'table.columnControls', false)

    const insertColLeftBtn = createControlButton('col-left', 'table.insertColLeft', () => {
      const col = controller.activeCol
      runStructuralAction(
        (parsed, snap) => {
          const ch = buildInsertColumnChange(parsed, col, snap)
          return ch ? [ch] : []
        },
        (_parsed, snap) => ({ row: snap ? snap.rowIdx : controller.activeRow, col })
      )
    })

    const insertColRightBtn = createControlButton('col-right', 'table.insertColRight', () => {
      const col = controller.activeCol + 1
      runStructuralAction(
        (parsed, snap) => {
          const ch = buildInsertColumnChange(parsed, col, snap)
          return ch ? [ch] : []
        },
        (_parsed, snap) => ({ row: snap ? snap.rowIdx : controller.activeRow, col })
      )
    })

    const makeAlignButton = (icon: IconName, align: Exclude<CellAlign, null>, labelKey: MessageKey) =>
      createControlButton(icon, labelKey, () => {
        const col = controller.activeCol
        runStructuralAction(
          (parsed, snap) => {
            const current = parsed.alignments[col] ?? null
            const nextAlign: CellAlign = current === align ? null : align
            const alignChange = buildSetColumnAlignmentChange(parsed, col, nextAlign)
            if (!alignChange) return []
            const cellChange = snap
              ? buildCellChange(parsed, snap.rowIdx, snap.colIdx, snap.text)
              : null
            return combineTableChanges(cellChange, alignChange)
          },
          (_parsed, snap) => (snap ? { row: snap.rowIdx, col: snap.colIdx } : null)
        )
      })

    const alignLeftBtn = makeAlignButton('align-left', 'left', 'table.alignLeft')
    const alignCenterBtn = makeAlignButton('align-center', 'center', 'table.alignCenter')
    const alignRightBtn = makeAlignButton('align-right', 'right', 'table.alignRight')

    const deleteColBtn = createControlButton(
      'delete',
      'table.deleteCol',
      () => {
        const col = controller.activeCol
        runStructuralAction(
          (parsed, snap) => {
            const safeSnap = snap && snap.colIdx !== col ? snap : undefined
            const ch = buildDeleteColumnChange(parsed, col, safeSnap)
            return ch ? [ch] : []
          },
          (parsed, snap) =>
            snap ? { row: snap.rowIdx, col: Math.min(col, parsed.colCount - 2) } : null
        )
      },
      'cm-live-table-btn cm-live-table-btn-danger'
    )
    deleteColBtn.addEventListener('mouseenter', () => previewDangerColumn(controller.activeCol))
    deleteColBtn.addEventListener('mouseleave', clearDangerPreview)

    const copyTableBtn = createControlButton('copy', 'table.copyTable', () => {
      const payload = serializeTableRect(
        controller.parsed,
        0,
        controller.parsed.rows.length,
        0,
        controller.parsed.colCount - 1,
        getPendingSnapshot()
      )
      void writeClipboardPayload(payload, 'formatted').then((res) => {
        notifyCopied(res.ok ? (res.plainFallback ? 'plain-fallback' : 'copied') : 'failed')
      })
    })

    const copyTableMdBtn = createControlButton('copy-md', 'table.copyAsMarkdown', () => {
      const payload = serializeTableRect(
        controller.parsed,
        0,
        controller.parsed.rows.length,
        0,
        controller.parsed.colCount - 1,
        getPendingSnapshot()
      )
      void writeClipboardPayload(payload, 'markdown').then((res) => {
        notifyCopied(res.ok ? 'copied' : 'failed')
      })
    })

    topBar.append(
      insertColLeftBtn,
      insertColRightBtn,
      createSeparator(),
      alignLeftBtn,
      alignCenterBtn,
      alignRightBtn,
      createSeparator(),
      copyTableBtn,
      copyTableMdBtn,
      createSeparator(),
      deleteColBtn
    )

    // Left edge bar: row controls (insert above, delete row, insert below)
    const leftBar = document.createElement('div')
    leftBar.className = 'cm-live-table-bar cm-live-table-bar-left'
    leftBar.setAttribute('role', 'toolbar')
    registerLocalized(leftBar, 'table.rowControls', false)

    const insertRowAboveBtn = createControlButton('row-above', 'table.insertRowAbove', () => {
      const targetRow = controller.activeRow
      if (targetRow < 1) return
      runStructuralAction(
        (parsed, snap) => {
          const insertChange = buildInsertRowChange(parsed, targetRow)
          if (!insertChange) return []
          const cellChange = snap
            ? buildCellChange(parsed, snap.rowIdx, snap.colIdx, snap.text)
            : null
          return combineTableChanges(cellChange, insertChange)
        },
        (_parsed, snap) => ({ row: targetRow, col: snap ? snap.colIdx : controller.activeCol })
      )
    })

    const deleteRowBtn = createControlButton(
      'delete',
      'table.deleteRow',
      () => {
        const targetRow = controller.activeRow
        if (targetRow < 1) return
        runStructuralAction(
          (parsed, snap) => {
            const deleteChange = buildDeleteRowChange(parsed, targetRow)
            if (!deleteChange) return []
            const cellChange =
              snap && snap.rowIdx !== targetRow
                ? buildCellChange(parsed, snap.rowIdx, snap.colIdx, snap.text)
                : null
            return combineTableChanges(cellChange, deleteChange)
          },
          (parsed, snap) => {
            if (!snap) return null
            const remainingMaxRow = Math.max(0, parsed.rows.length - 1)
            return { row: Math.min(targetRow, remainingMaxRow), col: snap.colIdx }
          }
        )
      },
      'cm-live-table-btn cm-live-table-btn-danger'
    )
    deleteRowBtn.addEventListener('mouseenter', () => previewDangerRow(controller.activeRow))
    deleteRowBtn.addEventListener('mouseleave', clearDangerPreview)

    const insertRowBelowBtn = createControlButton('row-below', 'table.insertRowBelow', () => {
      const targetRow = controller.activeRow + 1
      runStructuralAction(
        (parsed, snap) => {
          const insertChange = buildInsertRowChange(parsed, targetRow)
          if (!insertChange) return []
          const cellChange = snap
            ? buildCellChange(parsed, snap.rowIdx, snap.colIdx, snap.text)
            : null
          return combineTableChanges(cellChange, insertChange)
        },
        (_parsed, snap) => ({ row: targetRow, col: snap ? snap.colIdx : controller.activeCol })
      )
    })

    const copyRowBtn = createControlButton('copy', 'table.copyRow', () => {
      const targetRow = controller.activeRow
      const payload = serializeTableRect(
        controller.parsed,
        targetRow,
        targetRow,
        0,
        controller.parsed.colCount - 1,
        getPendingSnapshot()
      )
      void writeClipboardPayload(payload, 'formatted').then((res) => {
        notifyCopied(res.ok ? (res.plainFallback ? 'plain-fallback' : 'copied') : 'failed')
      })
    })

    leftBar.append(insertRowAboveBtn, copyRowBtn, deleteRowBtn, insertRowBelowBtn)

    // Right edge quick "+" button: append column at end of table
    const addColEndBtn = createControlButton(
      'plus',
      'table.addCol',
      () => {
        runStructuralAction(
          (parsed, snap) => {
            const ch = buildInsertColumnChange(parsed, parsed.colCount, snap)
            return ch ? [ch] : []
          },
          (parsed, snap) => ({ row: snap ? snap.rowIdx : 0, col: parsed.colCount })
        )
      },
      'cm-live-table-edge-add cm-live-table-edge-add-right'
    )

    // Bottom edge quick "+" button: append row at end of table
    const addRowEndBtn = createControlButton(
      'plus',
      'table.addRow',
      () => {
        runStructuralAction(
          (parsed, snap) => {
            const insertChange = buildInsertRowChange(parsed, parsed.rows.length + 1)
            if (!insertChange) return []
            const cellChange = snap
              ? buildCellChange(parsed, snap.rowIdx, snap.colIdx, snap.text)
              : null
            return combineTableChanges(cellChange, insertChange)
          },
          (parsed) => ({ row: parsed.rows.length + 1, col: 0 })
        )
      },
      'cm-live-table-edge-add cm-live-table-edge-add-bottom'
    )

    wrap.append(topBar, leftBar, addColEndBtn, addRowEndBtn)

    const positionControls = () => {
      const rowIdx = Math.min(controller.activeRow, Math.max(0, cellElements.length - 1))
      const colIdx = Math.min(controller.activeCol, Math.max(0, controller.parsed.colCount - 1))
      controller.activeRow = rowIdx
      controller.activeCol = colIdx

      const cellEl = cellElements[rowIdx]?.[colIdx]
      if (!cellEl) return

      const wrapRect = wrap.getBoundingClientRect()
      const cellRect = cellEl.getBoundingClientRect()
      if (wrapRect.width > 0 && cellRect.width > 0) {
        const colCenterX = cellRect.left - wrapRect.left + cellRect.width / 2
        const topWidth = topBar.offsetWidth || 184
        const maxLeft = Math.max(0, wrapRect.width - topWidth)
        const clampedLeft = Math.max(0, Math.min(maxLeft, colCenterX - topWidth / 2))
        topBar.style.left = `${Math.round(clampedLeft)}px`

        const rowCenterY = cellRect.top - wrapRect.top + cellRect.height / 2
        const leftHeight = leftBar.offsetHeight || 72
        leftBar.style.top = `${Math.round(rowCenterY - leftHeight / 2)}px`
      }

      const align = controller.parsed.alignments[colIdx] ?? null
      alignLeftBtn.classList.toggle('is-active', align === 'left')
      alignLeftBtn.setAttribute('aria-pressed', String(align === 'left'))
      alignCenterBtn.classList.toggle('is-active', align === 'center')
      alignCenterBtn.setAttribute('aria-pressed', String(align === 'center'))
      alignRightBtn.classList.toggle('is-active', align === 'right')
      alignRightBtn.setAttribute('aria-pressed', String(align === 'right'))

      deleteColBtn.disabled = controller.parsed.colCount <= 1
      insertRowAboveBtn.disabled = rowIdx === 0
      deleteRowBtn.disabled = rowIdx === 0
    }

    controller.positionControls = positionControls

    const onScroll = () => positionControls()
    const onWrapEnter = () => positionControls()
    const onWrapLeave = () => clearDangerPreview()

    scrollBox.addEventListener('scroll', onScroll, { passive: true })
    wrap.addEventListener('mouseenter', onWrapEnter)
    wrap.addEventListener('mouseleave', onWrapLeave)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        const nextWidth = scrollBox.clientWidth || wrap.clientWidth || 0
        if (nextWidth > 0 && nextWidth !== lastMeasuredWidth) {
          applyColumnLayout()
        }
        controller.editing?.resizeInput()
        positionControls()
      })
      resizeObserver.observe(scrollBox)
      resizeObserver.observe(table)
    }

    let destroyed = false
    controller.cleanup = () => {
      destroyed = true
      controller.clearCellSelection()
      viewControllers.get(view)?.delete(controller)
      controller.editing?.detach()
      scrollBox.removeEventListener('scroll', onScroll)
      wrap.removeEventListener('mouseenter', onWrapEnter)
      wrap.removeEventListener('mouseleave', onWrapLeave)
      resizeObserver?.disconnect()
      resizeObserver = null
    }

    if (pendingCellFocus && pendingCellFocus.tableFrom === this.from) {
      const target = pendingCellFocus
      pendingCellFocus = null
      requestAnimationFrame(() => {
        if (destroyed || wrap.closest?.('[inert]')) return
        applyColumnLayout()
        enterCellEdit(target.row, target.col, target.scrollIntoView === true)
      })
    } else if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(() => {
        if (destroyed) return
        applyColumnLayout()
        positionControls()
        if (!controller.editing && controller.searchMatches.some((m) => m.selected)) {
          scrollSelectedMatchHorizontallyIntoView()
        }
      })
    } else if (controller.searchMatches.some((m) => m.selected)) {
      scrollSelectedMatchHorizontallyIntoView()
    }

    return wrap
  }

  ignoreEvent(event?: Event) {
    if (!event) return true
    if (event.type === 'copy' || event.type === 'contextmenu') {
      const target = event.target as HTMLElement | null
      if (target && typeof target.closest === 'function' && target.closest('.cm-live-cell-input')) {
        return true
      }
      return false
    }
    return true
  }
}

function buildTableDecorations(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const locale = state.facet(editorLocaleFacet)
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'Table') return
      const source = state.doc.sliceString(node.from, node.to)
      if (!parseMarkdownTable(source, node.from)) return false
      const searchMatches = collectSearchMatches(state, node.from, node.to)
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new TableWidget(source, node.from, node.to, searchMatches, locale),
          block: true,
        })
      )
      return false
    },
  })
  return builder.finish()
}

export const tablePreviewField = StateField.define<DecorationSet>({
  create(state) {
    return buildTableDecorations(state)
  },
  update(decos, tr) {
    if (
      tr.docChanged ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.state.facet(editorLocaleFacet) !== tr.startState.facet(editorLocaleFacet) ||
      searchHighlightsChanged(tr.startState, tr.state, tr.selection != null)
    ) {
      return buildTableDecorations(tr.state)
    }
    return decos
  },
  provide: (f) => EditorView.decorations.from(f),
})

export const tablePreviewTheme = EditorView.baseTheme({
  '.cm-live-table-wrap': {
    position: 'relative',
    margin: '0',
    padding: '20px 0',
    overflow: 'visible',
  },
  '.cm-live-table-scroll': {
    overflowX: 'auto',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    backgroundColor: 'var(--bg)',
  },
  '.cm-live-table': {
    width: '100%',
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    fontSize: '0.92em',
    lineHeight: '1.55',
    whiteSpace: 'normal',
    wordBreak: 'normal',
    overflowWrap: 'break-word',
    cursor: 'text',
  },
  '.cm-live-table th': {
    textAlign: 'left',
    fontWeight: '600',
    color: 'var(--text)',
    backgroundColor: 'var(--bg-elevated)',
    padding: '8px 12px',
    borderBottom: '1px solid var(--border)',
    borderRight: '1px solid var(--border)',
    verticalAlign: 'top',
    whiteSpace: 'normal',
  },
  '.cm-live-table td': {
    padding: '8px 12px',
    borderBottom: '1px solid var(--border)',
    borderRight: '1px solid var(--border)',
    verticalAlign: 'top',
    color: 'var(--text)',
  },
  '.cm-live-table th:last-child, .cm-live-table td:last-child': {
    borderRight: 'none',
  },
  '.cm-live-table tbody tr:last-child td': {
    borderBottom: 'none',
  },
  '.cm-live-table tbody tr:hover': {
    backgroundColor: 'var(--bg-hover)',
  },
  '.cm-live-table .cm-live-cell-editing': {
    outline: '2px solid var(--accent)',
    outlineOffset: '-2px',
    backgroundColor: 'var(--bg-active)',
  },
  '.cm-live-table .cm-live-cell-selected': {
    backgroundColor: 'var(--accent-soft) !important',
    outline: '1px solid var(--accent)',
    outlineOffset: '-1px',
  },
  '.cm-live-table .cm-live-cell-input': {
    display: 'block',
    width: '100%',
    minHeight: '1.55em',
    padding: '0',
    margin: '0',
    border: 'none',
    outline: 'none',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    lineHeight: 'inherit',
    letterSpacing: 'inherit',
    textAlign: 'inherit',
    resize: 'none',
    overflow: 'hidden',
    caretColor: 'var(--accent)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'normal',
    overflowWrap: 'break-word',
  },
  '.cm-live-table .cm-live-cell-danger-preview': {
    backgroundColor: 'color-mix(in srgb, var(--danger) 15%, transparent) !important',
  },
  '.cm-live-table .cm-live-inline-code': {
    wordBreak: 'break-word',
  },
  '.cm-live-table .cm-searchMatch': {
    borderRadius: '2px',
  },
  '&dark .cm-live-table .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgba(114, 161, 255, 0.55)',
    outline: '1px solid #72a1ff',
  },
  '&light .cm-live-table .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgba(255, 106, 0, 0.45)',
    outline: '1px solid #ff6a00',
  },

  // Zettlr-style floating edge controls
  '.cm-live-table-bar, .cm-live-table-edge-add': {
    position: 'absolute',
    zIndex: '20',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.18)',
    opacity: '0',
    pointerEvents: 'none',
    transition: 'opacity 0.14s ease, border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease',
    userSelect: 'none',
  },
  '.cm-live-table-wrap:hover .cm-live-table-bar, .cm-live-table-wrap:hover .cm-live-table-edge-add, .cm-live-table-wrap:focus-within .cm-live-table-bar, .cm-live-table-wrap:focus-within .cm-live-table-edge-add, .cm-live-table-wrap.cm-live-table-editing .cm-live-table-bar, .cm-live-table-wrap.cm-live-table-editing .cm-live-table-edge-add':
    {
      opacity: '1',
      pointerEvents: 'auto',
    },
  '.cm-live-table-bar-top': {
    top: '-12px',
    left: '0px',
    padding: '2px',
    gap: '1px',
  },
  // Invisible hover bridges so moving from table to edge controls never breaks :hover
  '.cm-live-table-bar-top::after': {
    content: '""',
    position: 'absolute',
    left: '-4px',
    right: '-4px',
    bottom: '-8px',
    height: '8px',
  },
  '.cm-live-table-bar-left': {
    left: '-32px',
    top: '0px',
    flexDirection: 'column',
    padding: '2px',
    gap: '1px',
  },
  '.cm-live-table-bar-left::after': {
    content: '""',
    position: 'absolute',
    top: '-4px',
    bottom: '-4px',
    right: '-8px',
    width: '8px',
  },
  '.cm-live-table-edge-add': {
    color: 'var(--text-muted)',
    padding: '0',
    cursor: 'pointer',
  },
  '.cm-live-table-edge-add-right': {
    right: '-28px',
    top: '50%',
    transform: 'translateY(-50%)',
    width: '22px',
    height: '32px',
  },
  '.cm-live-table-edge-add-right::after': {
    content: '""',
    position: 'absolute',
    top: '-6px',
    bottom: '-6px',
    left: '-8px',
    width: '8px',
  },
  '.cm-live-table-edge-add-bottom': {
    bottom: '-4px',
    left: '50%',
    transform: 'translateX(-50%)',
    width: '36px',
    height: '20px',
  },
  '.cm-live-table-edge-add-bottom::after': {
    content: '""',
    position: 'absolute',
    left: '-6px',
    right: '-6px',
    top: '-8px',
    height: '8px',
  },
  '.cm-live-table-btn': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    padding: '0',
    border: 'none',
    borderRadius: '4px',
    backgroundColor: 'transparent',
    color: 'var(--text-muted)',
    cursor: 'pointer',
    transition: 'background-color 0.1s ease, color 0.1s ease',
  },
  '.cm-live-table-btn:hover:not(:disabled)': {
    backgroundColor: 'var(--bg-hover)',
    color: 'var(--text)',
  },
  '.cm-live-table-edge-add:hover:not(:disabled)': {
    backgroundColor: 'var(--bg-hover)',
    borderColor: 'var(--accent)',
    color: 'var(--accent)',
  },
  '.cm-live-table-btn.is-active': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent)',
  },
  '.cm-live-table-btn-danger:hover:not(:disabled)': {
    backgroundColor: 'color-mix(in srgb, var(--danger) 16%, transparent)',
    color: 'var(--danger)',
  },
  '.cm-live-table-btn:disabled': {
    opacity: '0.32',
    cursor: 'not-allowed',
  },
  '.cm-live-table-sep': {
    width: '1px',
    height: '14px',
    backgroundColor: 'var(--border)',
    margin: '0 2px',
  },
})
