import { Prec, Transaction, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { translate } from '../i18n/index.ts'
import {
  serializeCopySelection,
  writeClipboardPayload,
  type ClipboardPayload,
} from './clipboardSerializer.ts'
import {
  clearAllTableSelections,
  editorClipboardNotifyFacet,
  editorLocaleFacet,
  getActiveTableState,
  getTableCellDocPosAtPoint,
} from './tableWidget.ts'

function isInsideCellInput(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).closest !== 'function') return false
  return Boolean((target as HTMLElement).closest('.cm-live-cell-input'))
}

export function buildCurrentLiveCopyPayload(view: EditorView): ClipboardPayload | null {
  const tableState = getActiveTableState(view)
  const doc = view.state.doc.toString()

  if (tableState?.cellSelection) {
    return serializeCopySelection({
      doc,
      selection: {
        kind: 'table-rect',
        tableFrom: tableState.tableFrom,
        tableTo: tableState.tableTo,
        startRow: tableState.cellSelection.startRow,
        endRow: tableState.cellSelection.endRow,
        startCol: tableState.cellSelection.startCol,
        endCol: tableState.cellSelection.endCol,
      },
      pendingCell: tableState.pendingCell,
    })
  }

  const nonEmptyRanges = view.state.selection.ranges
    .filter((r) => !r.empty)
    .slice()
    .sort((a, b) => a.from - b.from)

  if (nonEmptyRanges.length === 0) return null

  const maxTo = nonEmptyRanges[nonEmptyRanges.length - 1].to
  const ensured = ensureSyntaxTree(view.state, maxTo, 150)
  const tree =
    ensured && ensured.length >= maxTo
      ? ensured
      : markdownLanguage.parser.parse(doc)

  if (nonEmptyRanges.length === 1) {
    const r = nonEmptyRanges[0]
    return serializeCopySelection({
      doc,
      selection: { kind: 'linear', from: r.from, to: r.to },
      pendingCell: tableState?.pendingCell ?? null,
      tree,
    })
  }

  const payloads: ClipboardPayload[] = []
  for (const r of nonEmptyRanges) {
    const part = serializeCopySelection({
      doc,
      selection: { kind: 'linear', from: r.from, to: r.to },
      pendingCell: tableState?.pendingCell ?? null,
      tree,
    })
    if (part) {
      payloads.push(part)
    }
  }

  if (payloads.length === 0) return null
  return {
    html: payloads.map((p) => p.html).join('\n'),
    plain: payloads.map((p) => p.plain).join('\n'),
    markdown: payloads.map((p) => p.markdown).join('\n'),
  }
}

let activeContextMenu: HTMLElement | null = null

export function closeCopyContextMenu() {
  if (activeContextMenu) {
    activeContextMenu.remove()
    activeContextMenu = null
  }
}

function openCopyContextMenu(
  view: EditorView,
  x: number,
  y: number,
  payload: ClipboardPayload
) {
  closeCopyContextMenu()
  if (typeof document === 'undefined' || !document.body) return

  const locale = view.state.facet(editorLocaleFacet)
  const notify = view.state.facet(editorClipboardNotifyFacet)

  const menu = document.createElement('div')
  menu.className = 'cm-live-copy-menu'
  menu.setAttribute('role', 'menu')

  const menuWidth = 180
  const menuHeight = 76
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : x + menuWidth + 8
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : y + menuHeight + 8
  const left = Math.max(8, Math.min(x, vw - menuWidth - 8))
  const top = Math.max(8, Math.min(y, vh - menuHeight - 8))
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`

  const addItem = (label: string, mode: 'formatted' | 'markdown') => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'cm-live-copy-menu-item'
    btn.setAttribute('role', 'menuitem')
    btn.textContent = label
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      closeCopyContextMenu()
      void writeClipboardPayload(payload, mode).then((res) => {
        notify?.(
          res.ok
            ? res.plainFallback
              ? 'plain-fallback'
              : 'copied'
            : 'failed'
        )
      })
    })
    menu.appendChild(btn)
  }

  addItem(translate(locale, 'table.copySelection'), 'formatted')
  addItem(translate(locale, 'table.copyAsMarkdown'), 'markdown')

  document.body.appendChild(menu)
  activeContextMenu = menu

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onDismiss = (e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      if (e.type === 'mousedown' && typeof menu.contains === 'function' && menu.contains(e.target as Node)) return
      closeCopyContextMenu()
      window.removeEventListener('mousedown', onDismiss, true)
      window.removeEventListener('keydown', onDismiss, true)
      window.removeEventListener('blur', onDismiss)
    }
    window.addEventListener('mousedown', onDismiss, true)
    window.addEventListener('keydown', onDismiss, true)
    window.addEventListener('blur', onDismiss)
  }
}

export function handleLiveCopyEvent(event: ClipboardEvent, view: EditorView): boolean {
  if (isInsideCellInput(event.target)) {
    return false
  }
  const payload = buildCurrentLiveCopyPayload(view)
  if (!payload) return false
  if (event.clipboardData) {
    event.preventDefault()
    event.clipboardData.setData('text/html', payload.html)
    event.clipboardData.setData('text/plain', payload.plain)
    return true
  }
  return false
}

export function handleLiveContextMenuEvent(event: MouseEvent, view: EditorView): boolean {
  if (isInsideCellInput(event.target)) return false
  // Only replace the native context menu for rectangular table cell selections,
  // where the browser has no native DOM selection. For normal linear selections,
  // keep native Cut/Copy/Paste (native Copy still fires our `copy` handler).
  const tableState = getActiveTableState(view)
  if (!tableState?.cellSelection) return false
  const payload = buildCurrentLiveCopyPayload(view)
  if (!payload) return false
  event.preventDefault()
  openCopyContextMenu(view, event.clientX, event.clientY, payload)
  return true
}

/**
 * Live Mode formatted clipboard extension.
 *
 * - Intercepts `copy` events in Live Mode (never inside active cell textareas) and writes
 *   both `text/html` and `text/plain` synchronously from editor state.
 * - Clears any active rectangular table selection whenever the document or editor selection changes.
 * - Supports multi-range selections, `Mod-Shift-c` for "Copy as Markdown", and a custom
 *   context menu for rectangular table selections (preserving native Cut/Copy/Paste elsewhere).
 * - Bridges pointer drag selection from surrounding document blocks across table widgets.
 */
export function liveCopyExtension(): Extension {
  return [
    EditorView.updateListener.of((update) => {
      if (update.selectionSet || update.docChanged) {
        clearAllTableSelections(update.view)
      }
    }),
    Prec.high(
      EditorView.domEventHandlers({
      copy(event, view) {
        return handleLiveCopyEvent(event, view)
      },

      keydown(event, view) {
        if (isInsideCellInput(event.target)) {
          return false
        }
        const tableState = getActiveTableState(view)

        if (event.key === 'Escape' && tableState?.cellSelection) {
          event.preventDefault()
          tableState.clearSelection()
          return true
        }

        if (
          event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          tableState?.cellSelection &&
          (event.key === 'ArrowUp' ||
            event.key === 'ArrowDown' ||
            event.key === 'ArrowLeft' ||
            event.key === 'ArrowRight')
        ) {
          if (tableState.extendSelectionByKey(event.key)) {
            event.preventDefault()
            return true
          }
        }

        const mod = event.ctrlKey || event.metaKey
        if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
          if (tableState?.cellSelection) {
            tableState.clearSelection()
          }
          return false
        }

        if (
          !event.shiftKey &&
          !mod &&
          !event.altKey &&
          tableState?.cellSelection &&
          (event.key === 'ArrowUp' ||
            event.key === 'ArrowDown' ||
            event.key === 'ArrowLeft' ||
            event.key === 'ArrowRight' ||
            event.key === 'Home' ||
            event.key === 'End' ||
            event.key === 'PageUp' ||
            event.key === 'PageDown')
        ) {
          tableState.clearSelection()
          return false
        }

        if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c') {
          const payload = buildCurrentLiveCopyPayload(view)
          if (!payload) return false
          event.preventDefault()
          const notify = view.state.facet(editorClipboardNotifyFacet)
          void writeClipboardPayload(payload, 'markdown').then((res) => {
            notify?.(res.ok ? 'copied' : 'failed')
          })
          return true
        }

        return false
      },

      mousedown(event, view) {
        if (event.button !== 0) return false
        if (
          event.target &&
          typeof (event.target as HTMLElement).closest === 'function' &&
          (event.target as HTMLElement).closest('.cm-live-table-wrap')
        ) {
          return false
        }
        clearAllTableSelections(view)

        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
          return false
        }

        const anchorPos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (anchorPos === null) return false

        const onMouseMove = (moveEvent: MouseEvent) => {
          if ((moveEvent.buttons & 1) === 0) {
            onMouseUp()
            return
          }
          const tablePos = getTableCellDocPosAtPoint(view, moveEvent.clientX, moveEvent.clientY)
          if (tablePos !== null) {
            view.dispatch({
              selection: { anchor: anchorPos, head: tablePos },
              annotations: Transaction.addToHistory.of(false),
            })
          }
        }

        const onMouseUp = () => {
          window.removeEventListener('mousemove', onMouseMove)
          window.removeEventListener('mouseup', onMouseUp)
        }

        window.addEventListener('mousemove', onMouseMove)
        window.addEventListener('mouseup', onMouseUp)
        return false
      },

      contextmenu(event, view) {
        return handleLiveContextMenuEvent(event, view)
      },
    })
    ),
  ]
}
