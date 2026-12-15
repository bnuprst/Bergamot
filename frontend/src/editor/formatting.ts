import {
  type ChangeSpec,
  EditorSelection,
  EditorState,
  type Extension,
  Facet,
  Prec,
  type SelectionRange,
  type StateCommand,
} from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import type { SyntaxNode, Tree } from '@lezer/common'

const BLOCKED_CONTAINER_NODES = new Set(['FencedCode', 'CodeBlock', 'Table'])
const PROTECTED_INLINE_ALL = new Set(['URL', 'LinkLabel', 'InlineCode'])
const PROTECTED_INLINE_URL_ONLY = new Set(['URL', 'LinkLabel'])
const PROTECTED_LINK_LABEL = new Set(['LinkLabel'])
const URL_OWNER_NODES = new Set(['Link', 'Image', 'Autolink', 'LinkReference'])

function getTreeForSelection(state: EditorState): Tree | null {
  let upto = 0
  for (const range of state.selection.ranges) {
    const lineEnd = state.doc.lineAt(range.to).to
    if (lineEnd > upto) upto = lineEnd
  }
  const tree = ensureSyntaxTree(state, upto, 500)
  if (!tree || tree.length < upto) {
    return null
  }
  return tree
}

function isPosInNodeSet(
  tree: Tree,
  pos: number,
  names: ReadonlySet<string>,
  side: -1 | 1 = 1
): boolean {
  let node: SyntaxNode | null = tree.resolveInner(pos, side)
  while (node) {
    if (names.has(node.name)) {
      return true
    }
    node = node.parent
  }
  return false
}

function isPosInBlockedNode(tree: Tree, pos: number, side: -1 | 1 = 1): boolean {
  return isPosInNodeSet(tree, pos, BLOCKED_CONTAINER_NODES, side)
}

function rangeIntersectsNodeSet(
  tree: Tree,
  from: number,
  to: number,
  names: ReadonlySet<string>
): boolean {
  if (from === to) {
    return isPosInNodeSet(tree, from, names, 1) || isPosInNodeSet(tree, from, names, -1)
  }
  let blocked = false
  tree.iterate({
    from,
    to,
    enter(node) {
      if (names.has(node.name)) {
        blocked = true
        return false
      }
    },
  })
  return blocked || isPosInNodeSet(tree, from, names, 1) || isPosInNodeSet(tree, to, names, -1)
}

function rangeIntersectsBlockedNode(tree: Tree, from: number, to: number): boolean {
  return rangeIntersectsNodeSet(tree, from, to, BLOCKED_CONTAINER_NODES)
}

function rangeViolatesProtectedInline(
  tree: Tree,
  from: number,
  to: number,
  protectedNames: ReadonlySet<string>,
  options?: { allowEnclosingOwnedUrl?: boolean }
): boolean {
  const allowEnclosingOwnedUrl = options?.allowEnclosingOwnedUrl !== false

  const checkNode = (node: SyntaxNode): boolean => {
    if (!protectedNames.has(node.name)) return false
    if (node.name === 'URL' || node.name === 'LinkLabel') {
      const parentName = node.parent?.name ?? ''
      if (parentName === 'LinkReference') {
        // Never allow inline formatting or linking inside a reference definition
        return true
      }
      if (URL_OWNER_NODES.has(parentName)) {
        if (!allowEnclosingOwnedUrl) {
          return true
        }
        const outerFrom = node.parent!.from
        const outerTo = node.parent!.to
        return from === to || !(from <= outerFrom && to >= outerTo)
      }
      // Bare URL: allow only when the selection covers the complete URL
      return from === to || !(from <= node.from && to >= node.to)
    }

    // InlineCode
    return from === to || !(from <= node.from && to >= node.to)
  }

  let violated = false
  if (from < to) {
    tree.iterate({
      from,
      to,
      enter(nodeRef) {
        if (protectedNames.has(nodeRef.name) && checkNode(nodeRef.node)) {
          violated = true
          return false
        }
      },
    })
    if (violated) return true
  }

  const probes: Array<readonly [number, -1 | 1]> =
    from === to
      ? [
          [from, 1],
          [from, -1],
        ]
      : [
          [from, 1],
          [to, -1],
        ]

  for (const [pos, side] of probes) {
    let cur: SyntaxNode | null = tree.resolveInner(pos, side)
    while (cur) {
      if (protectedNames.has(cur.name) && checkNode(cur)) {
        return true
      }
      cur = cur.parent
    }
  }
  return false
}

function isRangeBlocked(
  tree: Tree,
  from: number,
  to: number,
  protectedInlineNames: ReadonlySet<string>,
  options?: { allowEnclosingOwnedUrl?: boolean }
): boolean {
  return (
    rangeIntersectsBlockedNode(tree, from, to) ||
    rangeViolatesProtectedInline(tree, from, to, protectedInlineNames, options)
  )
}

interface InlineFormatSpec {
  marker: string
  nodeName: 'StrongEmphasis' | 'Emphasis' | 'Strikethrough' | 'InlineCode'
  markName: 'EmphasisMark' | 'StrikethroughMark' | 'CodeMark'
}

const INLINE_FORMATS: Record<string, InlineFormatSpec> = {
  bold: { marker: '**', nodeName: 'StrongEmphasis', markName: 'EmphasisMark' },
  italic: { marker: '*', nodeName: 'Emphasis', markName: 'EmphasisMark' },
  strikethrough: { marker: '~~', nodeName: 'Strikethrough', markName: 'StrikethroughMark' },
  code: { marker: '`', nodeName: 'InlineCode', markName: 'CodeMark' },
}

const ONLY_INLINE_MARKS_RE = /^[*_~`]*$/

function findMatchingInlineNode(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  spec: InlineFormatSpec
): { openFrom: number; openTo: number; closeFrom: number; closeTo: number } | null {
  const doc = state.doc

  const checkAncestor = (startNode: SyntaxNode | null) => {
    let node = startNode
    while (node) {
      if (node.name === spec.nodeName) {
        const marks = node.getChildren(spec.markName)
        if (marks.length >= 2) {
          const openMark = marks[0]
          const closeMark = marks[marks.length - 1]
          let innerFrom = openMark.to
          let innerTo = closeMark.from
          let removeOpenTo = openMark.to
          let removeCloseFrom = closeMark.from

          // CommonMark §6.1: code spans with a single leading & trailing space pad
          // (added to separate embedded backticks) should unwrap symmetrically.
          if (spec.nodeName === 'InlineCode') {
            const rawInner = doc.sliceString(openMark.to, closeMark.from)
            if (
              rawInner.length >= 2 &&
              rawInner.startsWith(' ') &&
              rawInner.endsWith(' ') &&
              rawInner.trim().length > 0
            ) {
              innerFrom = openMark.to + 1
              innerTo = closeMark.from - 1
              removeOpenTo = innerFrom
              removeCloseFrom = innerTo
            }
          }

          if (from === to) {
            // Require cursor strictly inside the node (not immediately outside delimiters)
            if (from > node.from && from < node.to) {
              return {
                openFrom: openMark.from,
                openTo: removeOpenTo,
                closeFrom: removeCloseFrom,
                closeTo: closeMark.to,
              }
            }
          } else {
            const coversInner =
              from >= node.from &&
              to <= node.to &&
              ((from === innerFrom && to === innerTo) ||
                (from === openMark.to && to === closeMark.from) ||
                (from === node.from && to === node.to) ||
                (from >= innerFrom &&
                  to <= innerTo &&
                  ONLY_INLINE_MARKS_RE.test(doc.sliceString(innerFrom, from)) &&
                  ONLY_INLINE_MARKS_RE.test(doc.sliceString(to, innerTo))))
            if (coversInner) {
              return {
                openFrom: openMark.from,
                openTo: removeOpenTo,
                closeFrom: removeCloseFrom,
                closeTo: closeMark.to,
              }
            }
          }
        }
      }
      node = node.parent
    }
    return null
  }

  const fromNode =
    checkAncestor(tree.resolveInner(from, 1)) ??
    checkAncestor(tree.resolveInner(from, -1))
  if (fromNode) return fromNode

  if (to !== from) {
    const mid = Math.floor((from + to) / 2)
    const midNode = checkAncestor(tree.resolveInner(mid, 1))
    if (midNode) return midNode
  }

  // Fallback for empty paired markers (e.g. **|**) or raw markers immediately wrapping selection
  // Only match when the inner text does not contain the marker itself (prevents treating
  // separate spans like "**one** and **two**" as a single enclosing span).
  const m = spec.marker
  const mLen = m.length
  if (
    from >= mLen &&
    to + mLen <= doc.length &&
    doc.sliceString(from - mLen, from) === m &&
    doc.sliceString(to, to + mLen) === m &&
    (from === to || !doc.sliceString(from, to).includes(m))
  ) {
    // For single `*`, avoid falsely matching `**` when toggling italic unless it's `***`
    if (m === '*') {
      const charBefore = from - 2 >= 0 ? doc.sliceString(from - 2, from - 1) : ''
      const charAfter = to + 1 < doc.length ? doc.sliceString(to + 1, to + 2) : ''
      const charBefore2 = from - 3 >= 0 ? doc.sliceString(from - 3, from - 2) : ''
      const charAfter2 = to + 2 < doc.length ? doc.sliceString(to + 2, to + 3) : ''
      const isDoubleOnly = charBefore === '*' && charAfter === '*' && !(charBefore2 === '*' && charAfter2 === '*')
      if (isDoubleOnly) {
        return null
      }
    }
    return {
      openFrom: from - mLen,
      openTo: from,
      closeFrom: to,
      closeTo: to + mLen,
    }
  }

  // Also check if the selection itself starts and ends with the exact marker (for non-empty)
  if (to - from >= mLen * 2) {
    const selected = doc.sliceString(from, to)
    const inner = selected.slice(mLen, selected.length - mLen)
    if (selected.startsWith(m) && selected.endsWith(m) && !inner.includes(m)) {
      if (m === '*' && selected.startsWith('**') && selected.endsWith('**') && !selected.startsWith('***')) {
        return null
      }
      return {
        openFrom: from,
        openTo: from + mLen,
        closeFrom: to - mLen,
        closeTo: to,
      }
    }
  }

  return null
}

const STRUCTURAL_LINE_MARKS = new Set(['HeaderMark', 'ListMark', 'TaskMarker', 'QuoteMark'])

function getLineBlockPrefixEnd(
  state: EditorState,
  tree: Tree,
  line: { from: number; to: number; text: string }
): number {
  let prefixEnd = line.from
  tree.iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (!STRUCTURAL_LINE_MARKS.has(node.name)) return
      if (node.from < prefixEnd || node.to > line.to) return
      // Only treat as a leading block prefix if nothing except whitespace precedes it
      if (state.doc.sliceString(prefixEnd, node.from).trim().length !== 0) return
      prefixEnd = node.to
      while (
        prefixEnd < line.to &&
        (line.text[prefixEnd - line.from] === ' ' || line.text[prefixEnd - line.from] === '\t')
      ) {
        prefixEnd++
      }
    },
  })
  return prefixEnd
}

function splitIntoInlineSegments(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number
): Array<{ from: number; to: number }> {
  const startLine = state.doc.lineAt(from)
  const endLine = state.doc.lineAt(to)
  const segments: Array<{ from: number; to: number }> = []
  let segFrom: number | null = null
  let segTo: number | null = null

  const flush = () => {
    if (segFrom !== null && segTo !== null && segTo > segFrom) {
      segments.push({ from: segFrom, to: segTo })
    }
    segFrom = null
    segTo = null
  }

  for (let n = startLine.number; n <= endLine.number; n++) {
    const line = state.doc.line(n)
    if (line.text.trim().length === 0 || isPosInBlockedNode(tree, line.from, 1)) {
      flush()
      continue
    }

    const prefixEnd = getLineBlockPrefixEnd(state, tree, line)
    const hasBlockPrefix = prefixEnd > line.from
    const sliceFrom = Math.max(from, prefixEnd)
    const sliceTo = Math.min(to, line.to)
    if (sliceTo <= sliceFrom || state.doc.sliceString(sliceFrom, sliceTo).trim().length === 0) {
      if (hasBlockPrefix) flush()
      continue
    }

    if (hasBlockPrefix) {
      // Lines with structural block prefixes (headings, lists, blockquotes) are always
      // formatted independently so we never wrap across block boundaries or swallow prefixes.
      flush()
      segments.push({ from: sliceFrom, to: sliceTo })
    } else {
      if (segFrom === null) {
        segFrom = sliceFrom
      }
      segTo = sliceTo
    }
  }

  flush()
  return segments
}

interface EnclosingPartialNode {
  nodeFrom: number
  nodeTo: number
  openFrom: number
  openTo: number
  closeFrom: number
  closeTo: number
}

const NESTED_INLINE_MARK_BY_NODE: Record<string, string> = {
  Emphasis: 'EmphasisMark',
  StrongEmphasis: 'EmphasisMark',
  Strikethrough: 'StrikethroughMark',
  InlineCode: 'CodeMark',
}

function expandNestedCutout(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  boundFrom: number,
  boundTo: number
): { cutFrom: number; cutTo: number; selShift: number; selLen: number } {
  let cutFrom = from
  let cutTo = to
  const mid = Math.floor((from + to) / 2)
  let node: SyntaxNode | null = tree.resolveInner(mid, 1)

  while (node && node.from >= boundFrom && node.to <= boundTo) {
    const markName = NESTED_INLINE_MARK_BY_NODE[node.name]
    if (markName) {
      const marks = node.getChildren(markName)
      if (marks.length >= 2) {
        const openMark = marks[0]
        const closeMark = marks[marks.length - 1]
        if (
          cutFrom >= openMark.to &&
          cutTo <= closeMark.from &&
          ONLY_INLINE_MARKS_RE.test(state.doc.sliceString(openMark.to, cutFrom)) &&
          ONLY_INLINE_MARKS_RE.test(state.doc.sliceString(cutTo, closeMark.from))
        ) {
          cutFrom = node.from
          cutTo = node.to
        }
      }
    }
    node = node.parent
  }

  return {
    cutFrom,
    cutTo,
    selShift: from - cutFrom,
    selLen: to - from,
  }
}

function findEnclosingPartialInlineNode(
  tree: Tree,
  from: number,
  to: number,
  spec: InlineFormatSpec
): EnclosingPartialNode | null {
  if (from >= to) return null
  const mid = Math.floor((from + to) / 2)
  let node: SyntaxNode | null = tree.resolveInner(mid, 1)
  while (node) {
    if (node.name === spec.nodeName) {
      const marks = node.getChildren(spec.markName)
      if (marks.length >= 2) {
        const openMark = marks[0]
        const closeMark = marks[marks.length - 1]
        if (
          from >= openMark.to &&
          to <= closeMark.from &&
          (from > openMark.to || to < closeMark.from)
        ) {
          return {
            nodeFrom: node.from,
            nodeTo: node.to,
            openFrom: openMark.from,
            openTo: openMark.to,
            closeFrom: closeMark.from,
            closeTo: closeMark.to,
          }
        }
      }
    }
    node = node.parent
  }
  return null
}

function formatPreservedGap(text: string, openMarker: string, closeMarker: string): string {
  if (text.length === 0) return ''
  const leadingWs = text.match(/^\s*/)?.[0] ?? ''
  const trailingWs = text.match(/\s*$/)?.[0] ?? ''
  const core = text.slice(leadingWs.length, text.length - trailingWs.length)
  if (core.length === 0) return text
  return leadingWs + openMarker + core + closeMarker + trailingWs
}

function hasOverlappingChanges(changes: readonly ChangeSpec[]): boolean {
  const normalized: Array<{ from: number; to: number; insertLen: number }> = []
  for (const ch of changes) {
    if (!ch || typeof ch !== 'object' || Array.isArray(ch) || !('from' in ch)) {
      continue
    }
    const from = ch.from
    const to = ch.to ?? from
    const insertLen =
      typeof ch.insert === 'string'
        ? ch.insert.length
        : ch.insert
          ? ch.insert.length
          : 0
    normalized.push({ from, to, insertLen })
  }
  normalized.sort((a, b) => a.from - b.from || a.to - b.to)
  for (let i = 1; i < normalized.length; i++) {
    const prev = normalized[i - 1]
    const curr = normalized[i]
    if (curr.from < prev.to) {
      return true
    }
    if (
      curr.from === prev.from &&
      curr.to === prev.to &&
      (prev.insertLen > 0 || curr.insertLen > 0)
    ) {
      return true
    }
  }
  return false
}

function clampSelectionRanges(
  ranges: readonly SelectionRange[],
  maxPos: number,
  mainIndex: number
): EditorSelection {
  const clamped = ranges.map((r) => {
    const anchor = Math.max(0, Math.min(maxPos, r.anchor))
    const head = Math.max(0, Math.min(maxPos, r.head))
    return EditorSelection.range(anchor, head)
  })
  return EditorSelection.create(
    clamped,
    Math.max(0, Math.min(clamped.length - 1, mainIndex))
  )
}

function validateAndDispatchChanges(
  state: EditorState,
  dispatch: Parameters<StateCommand>[0]['dispatch'],
  changes: readonly ChangeSpec[],
  buildRanges: (changeSet: ReturnType<EditorState['changes']>) => SelectionRange[],
  allowSelectionOnly = false
): boolean {
  if ((changes.length === 0 && !allowSelectionOnly) || hasOverlappingChanges(changes)) {
    return false
  }
  const changeSet = state.changes(changes)
  const rawRanges = buildRanges(changeSet)
  const selection = clampSelectionRanges(
    rawRanges,
    changeSet.newLength,
    state.selection.mainIndex
  )
  dispatch(
    state.update({
      changes: changeSet,
      selection,
      userEvent: 'input.format',
    })
  )
  return true
}

function findPartiallySplitNestedNode(
  tree: Tree,
  cutFrom: number,
  cutTo: number,
  boundFrom: number,
  boundTo: number
): {
  nodeFrom: number
  nodeTo: number
  openFrom: number
  openTo: number
  closeFrom: number
  closeTo: number
} | null {
  const mid = Math.floor((cutFrom + cutTo) / 2)
  let node: SyntaxNode | null = tree.resolveInner(mid, 1)
  while (node && node.from >= boundFrom && node.to <= boundTo) {
    const markName = NESTED_INLINE_MARK_BY_NODE[node.name]
    if (markName) {
      const marks = node.getChildren(markName)
      if (marks.length >= 2) {
        const openMark = marks[0]
        const closeMark = marks[marks.length - 1]
        if (
          cutFrom >= openMark.to &&
          cutTo <= closeMark.from &&
          (cutFrom > openMark.to || cutTo < closeMark.from || cutFrom < cutTo)
        ) {
          return {
            nodeFrom: node.from,
            nodeTo: node.to,
            openFrom: openMark.from,
            openTo: openMark.to,
            closeFrom: closeMark.from,
            closeTo: closeMark.to,
          }
        }
      }
    }
    node = node.parent
  }
  return null
}

function buildGroupedSplitInlineNodeChange(
  state: EditorState,
  tree: Tree,
  partial: EnclosingPartialNode,
  cutouts: Array<{
    rangeIndex: number
    cutFrom: number
    cutTo: number
    selShift: number
    selLen: number
    wasBackward: boolean
  }>
): {
  change: ChangeSpec
  selections: Map<number, { offset: number; len: number; wasBackward: boolean }>
} {
  const openMarker = state.doc.sliceString(partial.openFrom, partial.openTo)
  const closeMarker = state.doc.sliceString(partial.closeFrom, partial.closeTo)
  const sorted = [...cutouts].sort((a, b) => a.cutFrom - b.cutFrom || a.cutTo - b.cutTo)

  // Handle one or more cutouts falling inside the same nested inline node
  // (e.g. "two" or "two" & "three" inside "**one *two three* four**")
  const spanFrom = sorted[0].cutFrom
  const spanTo = sorted[sorted.length - 1].cutTo
  const nested = findPartiallySplitNestedNode(
    tree,
    spanFrom,
    spanTo,
    partial.openTo,
    partial.closeFrom
  )
  if (nested) {
    const nOpen = state.doc.sliceString(nested.openFrom, nested.openTo)
    const nClose = state.doc.sliceString(nested.closeFrom, nested.closeTo)

    const beforeOuter = state.doc.sliceString(partial.openTo, nested.nodeFrom)
    const beforeInner = state.doc.sliceString(nested.openTo, spanFrom)
    const afterInner = state.doc.sliceString(spanTo, nested.closeFrom)
    const afterOuter = state.doc.sliceString(nested.nodeTo, partial.closeFrom)

    const beforeCombined = beforeOuter + formatPreservedGap(beforeInner, nOpen, nClose)
    const beforeFormatted = formatPreservedGap(beforeCombined, openMarker, closeMarker)

    const afterCombined = formatPreservedGap(afterInner, nOpen, nClose) + afterOuter
    const afterFormatted = formatPreservedGap(afterCombined, openMarker, closeMarker)

    const selections = new Map<number, { offset: number; len: number; wasBackward: boolean }>()

    // Build middle section across sorted cutouts inside the nested node
    const allGapsWhitespace = sorted.every((item, idx) => {
      if (idx === 0) return true
      const gapText = state.doc.sliceString(sorted[idx - 1].cutTo, item.cutFrom)
      return gapText.trim().length === 0
    })

    let middle = ''
    if (allGapsWhitespace) {
      const innerSpanText = state.doc.sliceString(spanFrom, spanTo)
      middle = nOpen + innerSpanText + nClose
      for (const item of sorted) {
        selections.set(item.rangeIndex, {
          offset: beforeFormatted.length + nOpen.length + (item.cutFrom - spanFrom) + item.selShift,
          len: item.selLen,
          wasBackward: item.wasBackward,
        })
      }
    } else {
      let cursor = spanFrom
      for (const item of sorted) {
        if (item.cutFrom > cursor) {
          const gapText = state.doc.sliceString(cursor, item.cutFrom)
          const gapInner = formatPreservedGap(gapText, nOpen, nClose)
          middle += formatPreservedGap(gapInner, openMarker, closeMarker)
        }
        const cutText = state.doc.sliceString(item.cutFrom, item.cutTo)
        const offset = beforeFormatted.length + middle.length + nOpen.length + item.selShift
        middle += nOpen + cutText + nClose
        selections.set(item.rangeIndex, {
          offset,
          len: item.selLen,
          wasBackward: item.wasBackward,
        })
        cursor = item.cutTo
      }
    }

    return {
      change: {
        from: partial.nodeFrom,
        to: partial.nodeTo,
        insert: beforeFormatted + middle + afterFormatted,
      },
      selections,
    }
  }

  let inserted = ''
  let cursor = partial.openTo
  const selections = new Map<number, { offset: number; len: number; wasBackward: boolean }>()

  for (const item of sorted) {
    const gapFrom = cursor
    const gapTo = Math.max(cursor, item.cutFrom)
    if (gapTo > gapFrom) {
      inserted += formatPreservedGap(state.doc.sliceString(gapFrom, gapTo), openMarker, closeMarker)
    }
    const cutoutStartOffset = inserted.length
    const actualCutFrom = Math.max(cursor, item.cutFrom)
    const actualCutTo = Math.max(actualCutFrom, item.cutTo)
    inserted += state.doc.sliceString(actualCutFrom, actualCutTo)
    selections.set(item.rangeIndex, {
      offset: cutoutStartOffset + item.selShift,
      len: item.selLen,
      wasBackward: item.wasBackward,
    })
    cursor = actualCutTo
  }

  if (partial.closeFrom > cursor) {
    inserted += formatPreservedGap(
      state.doc.sliceString(cursor, partial.closeFrom),
      openMarker,
      closeMarker
    )
  }

  return {
    change: {
      from: partial.nodeFrom,
      to: partial.nodeTo,
      insert: inserted,
    },
    selections,
  }
}

function chooseInlineCodeMarkers(text: string): { open: string; close: string } {
  let maxRun = 0
  let currentRun = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      currentRun++
      if (currentRun > maxRun) maxRun = currentRun
    } else {
      currentRun = 0
    }
  }
  const fence = '`'.repeat(maxRun + 1)
  if (text.startsWith('`') || text.endsWith('`')) {
    return { open: `${fence} `, close: ` ${fence}` }
  }
  return { open: fence, close: fence }
}

function buildInlineWrapChange(
  state: EditorState,
  tree: Tree,
  wrapFrom: number,
  wrapTo: number,
  spec: InlineFormatSpec
): {
  changes: ChangeSpec[]
  effFrom: number
  effTo: number
  openLen: number
  innerLen: number
} {
  let effFrom = wrapFrom
  let effTo = wrapTo
  let needsOpen = true
  let needsClose = true
  const marksToRemove: Array<{ from: number; to: number }> = []

  if (spec.nodeName !== 'InlineCode') {
    // Expand boundary if selection starts right inside an opening mark or ends right inside a closing mark
    const checkStartNode = (startNode: SyntaxNode | null) => {
      let node = startNode
      while (node) {
        if (node.name === spec.nodeName && node.from < effFrom && node.to <= effTo) {
          const marks = node.getChildren(spec.markName)
          if (marks.length >= 2 && effFrom <= marks[0].to) {
            effFrom = node.from
            break
          }
        }
        node = node.parent
      }
    }
    const checkEndNode = (endNode: SyntaxNode | null) => {
      let node = endNode
      while (node) {
        if (node.name === spec.nodeName && node.to > effTo && node.from >= effFrom) {
          const marks = node.getChildren(spec.markName)
          if (marks.length >= 2 && effTo >= marks[marks.length - 1].from) {
            effTo = node.to
            break
          }
        }
        node = node.parent
      }
    }
    checkStartNode(tree.resolveInner(effFrom, 1))
    checkStartNode(tree.resolveInner(effFrom, -1))
    checkEndNode(tree.resolveInner(effTo, -1))
    checkEndNode(tree.resolveInner(effTo, 1))

    // Collect marks of same-format nodes intersecting [effFrom, effTo]
    tree.iterate({
      from: effFrom,
      to: effTo,
      enter(node) {
        if (node.name !== spec.nodeName) return
        const marks = node.node.getChildren(spec.markName)
        if (marks.length < 2) return
        const openMark = marks[0]
        const closeMark = marks[marks.length - 1]

        if (node.from >= effFrom && node.to <= effTo) {
          // Fully inside selection: strip both marks
          marksToRemove.push({ from: openMark.from, to: openMark.to })
          marksToRemove.push({ from: closeMark.from, to: closeMark.to })
        } else if (node.from < effFrom && node.to <= effTo) {
          // Format already open before effFrom: keep it open and strip its inner closeMark
          needsOpen = false
          marksToRemove.push({ from: closeMark.from, to: closeMark.to })
        } else if (node.from >= effFrom && node.to > effTo) {
          // Format continues past effTo: strip its inner openMark and keep closing at node.to
          needsClose = false
          marksToRemove.push({ from: openMark.from, to: openMark.to })
        }
      },
    })
  }

  const innerText = state.doc.sliceString(effFrom, effTo)
  const { open, close } =
    spec.nodeName === 'InlineCode'
      ? chooseInlineCodeMarkers(innerText)
      : { open: spec.marker, close: spec.marker }

  const openStr = needsOpen ? open : ''
  const closeStr = needsClose ? close : ''

  if (marksToRemove.length > 0) {
    marksToRemove.sort((a, b) => a.from - b.from || a.to - b.to)
    let cleanedInner = ''
    let cursor = effFrom
    for (const span of marksToRemove) {
      const spanFrom = Math.max(span.from, effFrom)
      const spanTo = Math.min(span.to, effTo)
      if (spanFrom >= cursor && spanTo > spanFrom) {
        cleanedInner += state.doc.sliceString(cursor, spanFrom)
        cursor = spanTo
      }
    }
    cleanedInner += state.doc.sliceString(cursor, effTo)
    return {
      changes: [{ from: effFrom, to: effTo, insert: openStr + cleanedInner + closeStr }],
      effFrom,
      effTo,
      openLen: openStr.length,
      innerLen: cleanedInner.length,
    }
  }

  return {
    changes: [
      ...(openStr ? [{ from: effFrom, to: effFrom, insert: openStr }] : []),
      ...(closeStr ? [{ from: effTo, to: effTo, insert: closeStr }] : []),
    ],
    effFrom,
    effTo,
    openLen: openStr.length,
    innerLen: effTo - effFrom,
  }
}

function findAdjacentInlineNodeCursorTarget(
  tree: Tree,
  pos: number,
  spec: InlineFormatSpec
): number | null {
  const check = (startNode: SyntaxNode | null): number | null => {
    let node = startNode
    while (node) {
      if (node.name === spec.nodeName) {
        const marks = node.getChildren(spec.markName)
        if (marks.length >= 2) {
          const openMark = marks[0]
          const closeMark = marks[marks.length - 1]
          if (pos === node.to) {
            return closeMark.from
          }
          if (pos === node.from) {
            return openMark.to
          }
        }
      }
      node = node.parent
    }
    return null
  }
  return check(tree.resolveInner(pos, -1)) ?? check(tree.resolveInner(pos, 1))
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

const EMPTY_REF_LABELS: ReadonlySet<string> = new Set()

const externalReferenceLabelsFacet = Facet.define<ReadonlySet<string>, ReadonlySet<string>>({
  combine(values) {
    if (values.length === 0) return EMPTY_REF_LABELS
    const merged = new Set<string>()
    for (const set of values) {
      for (const label of set) {
        const normalized = normalizeRefLabel(label)
        if (normalized) merged.add(normalized)
      }
    }
    return merged
  },
})

export function collectLinkReferenceLabels(state: EditorState): Set<string> {
  const labels = new Set<string>()
  if (!state.doc.toString().includes(']:')) {
    return labels
  }
  const fullTree =
    ensureSyntaxTree(state, state.doc.length, Infinity) ??
    markdownLanguage.parser.parse(state.doc.toString())

  fullTree.iterate({
    enter(nodeRef) {
      if (nodeRef.name === 'LinkReference') {
        const labelNode = nodeRef.node.getChild('LinkLabel')
        if (labelNode && labelNode.to - labelNode.from >= 2) {
          const raw = state.doc.sliceString(labelNode.from + 1, labelNode.to - 1)
          const normalized = normalizeRefLabel(raw)
          if (normalized) {
            labels.add(normalized)
          }
        }
        return false
      }
      if (
        nodeRef.name === 'Paragraph' ||
        nodeRef.name === 'FencedCode' ||
        nodeRef.name === 'CodeBlock' ||
        nodeRef.name === 'Table' ||
        nodeRef.name === 'HTMLBlock'
      ) {
        return false
      }
    },
  })
  return labels
}

interface ExpandableRefLink {
  key: string
  change: ChangeSpec
}

function findExpandableReferenceLink(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  getDocRefLabels: () => ReadonlySet<string>
): ExpandableRefLink | null {
  const check = (startNode: SyntaxNode | null): ExpandableRefLink | null => {
    let node = startNode
    while (node) {
      if (node.name === 'Link') {
        const marks = node.getChildren('LinkMark')
        if (marks.length === 2) {
          const openBracket = marks[0]
          const closeBracket = marks[1]
          if (from >= openBracket.to && to <= closeBracket.from) {
            const rawLabel = state.doc.sliceString(openBracket.to, closeBracket.from)
            if (rawLabel.trim().length === 0) return null

            const linkLabel = node.getChild('LinkLabel')
            if (linkLabel) {
              // Collapsed reference link: `[id][]`
              if (
                linkLabel.from === closeBracket.to &&
                state.doc.sliceString(linkLabel.from, linkLabel.to) === '[]'
              ) {
                return {
                  key: `${node.from}:${node.to}`,
                  change: { from: linkLabel.from, to: linkLabel.to, insert: `[${rawLabel}]` },
                }
              }
              return null
            }

            // Shortcut reference link: `[id]` with a matching LinkReference definition
            if (!node.getChild('URL') && closeBracket.to === node.to) {
              const normalized = normalizeRefLabel(rawLabel)
              const hasRef =
                normalized.length > 0 &&
                (state.facet(externalReferenceLabelsFacet).has(normalized) ||
                  getDocRefLabels().has(normalized))
              if (hasRef) {
                return {
                  key: `${node.from}:${node.to}`,
                  change: { from: closeBracket.to, to: closeBracket.to, insert: `[${rawLabel}]` },
                }
              }
            }
          }
        }
        return null
      }
      node = node.parent
    }
    return null
  }

  return check(tree.resolveInner(from, 1)) ?? check(tree.resolveInner(from, -1))
}

function createInlineToggleCommand(spec: InlineFormatSpec): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const tree = getTreeForSelection(state)
    if (!tree) return false
    const changes: ChangeSpec[] = []
    const nextRanges: Array<{
      anchor: number
      head: number
      range: SelectionRange
      customSelection?: (changesDesc: { mapPos: (pos: number, assoc?: number) => number }) => SelectionRange
    }> = []
    const unwrappedKeys = new Set<string>()
    const expandedRefLinks = new Set<string>()
    let cachedDocRefLabels: ReadonlySet<string> | null = null
    const getDocRefLabels = () => {
      if (cachedDocRefLabels === null) {
        cachedDocRefLabels = collectLinkReferenceLabels(state)
      }
      return cachedDocRefLabels
    }
    const maybeExpandRefLink = (from: number, to: number) => {
      const expandable = findExpandableReferenceLink(state, tree, from, to, getDocRefLabels)
      if (expandable && !expandedRefLinks.has(expandable.key)) {
        expandedRefLinks.add(expandable.key)
        changes.push(expandable.change)
      }
    }
    const partialGroups = new Map<
      string,
      {
        partial: EnclosingPartialNode
        items: Array<{
          rangeIndex: number
          cutFrom: number
          cutTo: number
          selShift: number
          selLen: number
          wasBackward: boolean
        }>
      }
    >()

    const protectedInline =
      spec.nodeName === 'InlineCode' ? PROTECTED_INLINE_URL_ONLY : PROTECTED_INLINE_ALL

    let anyModified = false

    for (const range of state.selection.ranges) {
      if (isRangeBlocked(tree, range.from, range.to, protectedInline)) {
        nextRanges.push({ anchor: range.anchor, head: range.head, range })
        continue
      }

      const match = findMatchingInlineNode(state, tree, range.from, range.to, spec)
      if (match) {
        anyModified = true
        const matchKey = `${match.openFrom}:${match.closeTo}`
        if (!unwrappedKeys.has(matchKey)) {
          unwrappedKeys.add(matchKey)
          changes.push(
            { from: match.openFrom, to: match.openTo, insert: '' },
            { from: match.closeFrom, to: match.closeTo, insert: '' }
          )
          maybeExpandRefLink(match.openFrom, match.closeTo)
        }
        const wasBackward = range.anchor > range.head
        const origFrom = range.from
        const origTo = range.to
        nextRanges.push({
          anchor: range.anchor,
          head: range.head,
          range,
          customSelection: (changeDesc) => {
            if (origFrom === origTo) {
              const clamped = Math.min(Math.max(origFrom, match.openTo), match.closeFrom)
              const mapped = changeDesc.mapPos(clamped)
              return EditorSelection.cursor(mapped)
            }
            const innerFrom = Math.max(origFrom, match.openTo)
            const innerTo = Math.min(origTo, match.closeFrom)
            const mappedFrom = changeDesc.mapPos(innerFrom)
            const mappedTo = changeDesc.mapPos(innerTo)
            return wasBackward
              ? EditorSelection.range(mappedTo, mappedFrom)
              : EditorSelection.range(mappedFrom, mappedTo)
          },
        })
        continue
      }

      if (range.empty) {
        const adjacentTarget = findAdjacentInlineNodeCursorTarget(tree, range.from, spec)
        if (adjacentTarget !== null) {
          anyModified = true
          nextRanges.push({
            anchor: adjacentTarget,
            head: adjacentTarget,
            range,
            customSelection: (changeDesc) =>
              EditorSelection.cursor(changeDesc.mapPos(adjacentTarget)),
          })
          continue
        }
        anyModified = true
        const marker = spec.marker
        const pos = range.from
        changes.push({ from: pos, to: pos, insert: marker + marker })
        maybeExpandRefLink(pos, pos)
        nextRanges.push({
          anchor: pos,
          head: pos,
          range,
          customSelection: (changeDesc) => {
            const start = changeDesc.mapPos(pos, -1)
            return EditorSelection.cursor(start + marker.length)
          },
        })
      } else {
        const segments = splitIntoInlineSegments(state, tree, range.from, range.to).filter(
          (seg) => !isRangeBlocked(tree, seg.from, seg.to, protectedInline)
        )
        if (segments.length === 0) {
          nextRanges.push({ anchor: range.anchor, head: range.head, range })
          continue
        }

        // Multi-block / multi-paragraph selection: format or unwrap each segment independently
        if (segments.length > 1) {
          const matches = segments.map((seg) =>
            findMatchingInlineNode(state, tree, seg.from, seg.to, spec)
          )
          const allFormatted = matches.every((m) => m !== null)
          anyModified = true
          const wasBackward = range.anchor > range.head

          if (allFormatted) {
            for (const m of matches) {
              if (!m) continue
              changes.push(
                { from: m.openFrom, to: m.openTo, insert: '' },
                { from: m.closeFrom, to: m.closeTo, insert: '' }
              )
              maybeExpandRefLink(m.openFrom, m.closeTo)
            }
            const firstMatch = matches[0]!
            const lastMatch = matches[matches.length - 1]!
            const innerStart = Math.max(segments[0].from, firstMatch.openTo)
            const innerEnd = Math.min(segments[segments.length - 1].to, lastMatch.closeFrom)
            nextRanges.push({
              anchor: range.anchor,
              head: range.head,
              range,
              customSelection: (changeDesc) => {
                const mappedFrom = changeDesc.mapPos(innerStart)
                const mappedTo = changeDesc.mapPos(innerEnd)
                return wasBackward
                  ? EditorSelection.range(mappedTo, mappedFrom)
                  : EditorSelection.range(mappedFrom, mappedTo)
              },
            })
          } else {
            let firstWrapFrom: number | null = null
            let lastWrapTo: number | null = null
            for (let i = 0; i < segments.length; i++) {
              const seg = segments[i]
              if (matches[i]) {
                if (firstWrapFrom === null) firstWrapFrom = seg.from
                lastWrapTo = seg.to
                continue
              }
              const segText = state.doc.sliceString(seg.from, seg.to)
              const leadingWs = segText.match(/^\s*/)?.[0].length ?? 0
              const trailingWs = segText.match(/\s*$/)?.[0].length ?? 0
              const hasNonWs = leadingWs + trailingWs < segText.length
              const wrapFrom = hasNonWs ? seg.from + leadingWs : seg.from
              const wrapTo = hasNonWs ? seg.to - trailingWs : seg.to
              const wrapped = buildInlineWrapChange(state, tree, wrapFrom, wrapTo, spec)

              if (firstWrapFrom === null) firstWrapFrom = wrapped.effFrom
              lastWrapTo = wrapped.effTo
              changes.push(...wrapped.changes)
              maybeExpandRefLink(wrapped.effFrom, wrapped.effTo)
            }

            const selFrom = firstWrapFrom ?? range.from
            const selTo = lastWrapTo ?? range.to
            nextRanges.push({
              anchor: range.anchor,
              head: range.head,
              range,
              customSelection: (changeDesc) => {
                const mappedFrom = changeDesc.mapPos(selFrom, -1)
                const mappedTo = changeDesc.mapPos(selTo, 1)
                return wasBackward
                  ? EditorSelection.range(mappedTo, mappedFrom)
                  : EditorSelection.range(mappedFrom, mappedTo)
              },
            })
          }
          continue
        }

        anyModified = true
        const seg = segments[0]
        const selectedText = state.doc.sliceString(seg.from, seg.to)
        const leadingWs = selectedText.match(/^\s*/)?.[0].length ?? 0
        const trailingWs = selectedText.match(/\s*$/)?.[0].length ?? 0
        const hasNonWs = leadingWs + trailingWs < selectedText.length
        const wrapFrom = hasNonWs ? seg.from + leadingWs : seg.from
        const wrapTo = hasNonWs ? seg.to - trailingWs : seg.to

        // If the trimmed segment matches an existing inline format (e.g. "- **one**" or "**bold** "), unwrap it
        const segMatch =
          wrapFrom !== range.from || wrapTo !== range.to
            ? findMatchingInlineNode(state, tree, wrapFrom, wrapTo, spec)
            : null
        const wasBackward = range.anchor > range.head
        if (segMatch) {
          changes.push(
            { from: segMatch.openFrom, to: segMatch.openTo, insert: '' },
            { from: segMatch.closeFrom, to: segMatch.closeTo, insert: '' }
          )
          maybeExpandRefLink(segMatch.openFrom, segMatch.closeTo)
          nextRanges.push({
            anchor: range.anchor,
            head: range.head,
            range,
            customSelection: (changeDesc) => {
              const innerFrom = Math.max(wrapFrom, segMatch.openTo)
              const innerTo = Math.min(wrapTo, segMatch.closeFrom)
              const mappedFrom = changeDesc.mapPos(innerFrom)
              const mappedTo = changeDesc.mapPos(innerTo)
              return wasBackward
                ? EditorSelection.range(mappedTo, mappedFrom)
                : EditorSelection.range(mappedFrom, mappedTo)
            },
          })
          continue
        }

        // If selection is a partial slice strictly inside an enclosing format node
        // (e.g. "one" inside "**one two**"), group by enclosing node so multiple
        // selections inside the same node generate a single non-overlapping replacement.
        const partial = findEnclosingPartialInlineNode(tree, wrapFrom, wrapTo, spec)
        if (partial) {
          const expanded = expandNestedCutout(
            state,
            tree,
            wrapFrom,
            wrapTo,
            partial.openTo,
            partial.closeFrom
          )
          const key = `${partial.nodeFrom}:${partial.nodeTo}`
          let group = partialGroups.get(key)
          if (!group) {
            group = { partial, items: [] }
            partialGroups.set(key, group)
          }
          const rangeIndex = nextRanges.length
          nextRanges.push({ anchor: range.anchor, head: range.head, range })
          group.items.push({
            rangeIndex,
            cutFrom: expanded.cutFrom,
            cutTo: expanded.cutTo,
            selShift: expanded.selShift,
            selLen: expanded.selLen,
            wasBackward,
          })
          continue
        }

        const wrapped = buildInlineWrapChange(state, tree, wrapFrom, wrapTo, spec)
        changes.push(...wrapped.changes)
        maybeExpandRefLink(wrapped.effFrom, wrapped.effTo)

        nextRanges.push({
          anchor: range.anchor,
          head: range.head,
          range,
          customSelection: (changeDesc) => {
            const start = changeDesc.mapPos(wrapped.effFrom, -1) + wrapped.openLen
            const end = start + wrapped.innerLen
            return wasBackward
              ? EditorSelection.range(end, start)
              : EditorSelection.range(start, end)
          },
        })
      }
    }

    for (const group of partialGroups.values()) {
      const { change, selections } = buildGroupedSplitInlineNodeChange(
        state,
        tree,
        group.partial,
        group.items
      )
      changes.push(change)
      maybeExpandRefLink(group.partial.nodeFrom, group.partial.nodeTo)
      for (const [rangeIndex, sel] of selections.entries()) {
        nextRanges[rangeIndex].customSelection = (changeDesc) => {
          const start = changeDesc.mapPos(group.partial.nodeFrom, -1) + sel.offset
          const end = start + sel.len
          return sel.wasBackward
            ? EditorSelection.range(end, start)
            : EditorSelection.range(start, end)
        }
      }
    }

    if (!anyModified) return false

    return validateAndDispatchChanges(
      state,
      dispatch,
      changes,
      (changeSet) =>
        nextRanges.map((entry) =>
          entry.customSelection
            ? entry.customSelection(changeSet)
            : EditorSelection.range(
                changeSet.mapPos(entry.anchor),
                changeSet.mapPos(entry.head)
              )
        ),
      true
    )
  }
}

export const toggleBold: StateCommand = createInlineToggleCommand(INLINE_FORMATS.bold)
export const toggleItalic: StateCommand = createInlineToggleCommand(INLINE_FORMATS.italic)
export const toggleStrikethrough: StateCommand = createInlineToggleCommand(
  INLINE_FORMATS.strikethrough
)
export const toggleInlineCode: StateCommand = createInlineToggleCommand(INLINE_FORMATS.code)

const URL_RE = /^https?:\/\/\S+$/i

interface EnclosingLinkNode {
  nodeFrom: number
  nodeTo: number
  labelFrom: number
  labelTo: number
  urlFrom: number | null
  urlTo: number | null
}

function findEnclosingLink(
  tree: Tree,
  from: number,
  to: number
): EnclosingLinkNode | null {
  const check = (startNode: SyntaxNode | null) => {
    let node = startNode
    while (node) {
      if (node.name === 'Link') {
        const marks = node.getChildren('LinkMark')
        if (marks.length >= 2) {
          const openBracket = marks[0]
          const closeBracket = marks[1]
          const urlNode = node.getChild('URL')
          const inside =
            from === to
              ? from > node.from && from < node.to
              : from >= node.from && to <= node.to
          if (inside) {
            return {
              nodeFrom: node.from,
              nodeTo: node.to,
              labelFrom: openBracket.to,
              labelTo: closeBracket.from,
              urlFrom: urlNode ? urlNode.from : null,
              urlTo: urlNode ? urlNode.to : null,
            }
          }
        }
      }
      node = node.parent
    }
    return null
  }
  return check(tree.resolveInner(from, 1)) ?? check(tree.resolveInner(from, -1))
}

function getUnwrappedLinkText(state: EditorState, link: EnclosingLinkNode): string {
  const label = state.doc.sliceString(link.labelFrom, link.labelTo)
  if (label.length > 0) return label
  if (link.urlFrom !== null && link.urlTo !== null) {
    return state.doc.sliceString(link.urlFrom, link.urlTo)
  }
  return ''
}

function rangeIntersectsLink(tree: Tree, from: number, to: number): boolean {
  let found = false
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name === 'Link') {
        found = true
        return false
      }
    },
  })
  return found || findEnclosingLink(tree, from, to) !== null
}

export const insertLink: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  const tree = getTreeForSelection(state)
  if (!tree) return false
  const changes: ChangeSpec[] = []
  const rangeBuilders: Array<
    (changeDesc: { mapPos: (pos: number, assoc?: number) => number }) => SelectionRange
  > = []
  const unwrappedLinks = new Set<string>()

  let anyModified = false

  const linkProtectionOptions = {
    allowEnclosingOwnedUrl: false,
  }

  for (const range of state.selection.ranges) {
    if (
      rangeIntersectsBlockedNode(tree, range.from, range.to) ||
      rangeViolatesProtectedInline(tree, range.from, range.to, PROTECTED_LINK_LABEL, {
        allowEnclosingOwnedUrl: true,
      })
    ) {
      rangeBuilders.push((changeDesc) =>
        EditorSelection.range(changeDesc.mapPos(range.anchor), changeDesc.mapPos(range.head))
      )
      continue
    }

    const link = findEnclosingLink(tree, range.from, range.to)
    if (link) {
      anyModified = true
      const replacement = getUnwrappedLinkText(state, link)
      const linkKey = `${link.nodeFrom}:${link.nodeTo}`
      if (!unwrappedLinks.has(linkKey)) {
        unwrappedLinks.add(linkKey)
        changes.push({ from: link.nodeFrom, to: link.nodeTo, insert: replacement })
      }
      const origFrom = link.nodeFrom
      const hasLabel = link.labelTo > link.labelFrom
      const relStart = hasLabel
        ? Math.max(0, Math.min(replacement.length, range.from - link.labelFrom))
        : 0
      const relEnd = hasLabel
        ? Math.max(relStart, Math.min(replacement.length, range.to - link.labelFrom))
        : replacement.length
      const wasBackward = range.anchor > range.head
      rangeBuilders.push((changeDesc) => {
        const start = changeDesc.mapPos(origFrom, -1)
        if (range.empty) {
          return EditorSelection.cursor(start + (hasLabel ? relStart : replacement.length))
        }
        return wasBackward
          ? EditorSelection.range(start + relEnd, start + relStart)
          : EditorSelection.range(start + relStart, start + relEnd)
      })
      continue
    }

    if (range.empty) {
      if (
        isRangeBlocked(tree, range.from, range.to, PROTECTED_INLINE_ALL, linkProtectionOptions)
      ) {
        rangeBuilders.push((changeDesc) =>
          EditorSelection.range(changeDesc.mapPos(range.anchor), changeDesc.mapPos(range.head))
        )
        continue
      }
      anyModified = true
      const pos = range.from
      changes.push({ from: pos, to: pos, insert: '[](url)' })
      rangeBuilders.push((changeDesc) => {
        const start = changeDesc.mapPos(pos, -1)
        return EditorSelection.cursor(start + 1)
      })
    } else {
      const segments = splitIntoInlineSegments(state, tree, range.from, range.to).filter(
        (seg) =>
          !rangeIntersectsBlockedNode(tree, seg.from, seg.to) &&
          !rangeViolatesProtectedInline(tree, seg.from, seg.to, PROTECTED_LINK_LABEL, {
            allowEnclosingOwnedUrl: true,
          })
      )
      if (segments.length === 0) {
        rangeBuilders.push((changeDesc) =>
          EditorSelection.range(changeDesc.mapPos(range.anchor), changeDesc.mapPos(range.head))
        )
        continue
      }

      // Check whether segments already contain or are links so we never create nested links
      const segmentLinks = segments.map((seg) => findEnclosingLink(tree, seg.from, seg.to))
      const allAreLinks = segmentLinks.every((l) => l !== null)

      if (allAreLinks) {
        anyModified = true
        for (const segLink of segmentLinks) {
          if (!segLink) continue
          const linkKey = `${segLink.nodeFrom}:${segLink.nodeTo}`
          if (!unwrappedLinks.has(linkKey)) {
            unwrappedLinks.add(linkKey)
            const replacement = getUnwrappedLinkText(state, segLink)
            changes.push({ from: segLink.nodeFrom, to: segLink.nodeTo, insert: replacement })
          }
        }
        rangeBuilders.push((changeDesc) =>
          EditorSelection.range(changeDesc.mapPos(range.anchor), changeDesc.mapPos(range.head))
        )
        continue
      }

      const unlinkedSegments = segments.filter(
        (seg, idx) =>
          segmentLinks[idx] === null &&
          !rangeIntersectsLink(tree, seg.from, seg.to) &&
          !isRangeBlocked(tree, seg.from, seg.to, PROTECTED_INLINE_ALL, linkProtectionOptions)
      )
      if (unlinkedSegments.length === 0) {
        rangeBuilders.push((changeDesc) =>
          EditorSelection.range(changeDesc.mapPos(range.anchor), changeDesc.mapPos(range.head))
        )
        continue
      }

      anyModified = true
      const trimmedSegments = unlinkedSegments.map((seg) => {
        const raw = state.doc.sliceString(seg.from, seg.to)
        const leadingWs = raw.match(/^\s*/)?.[0].length ?? 0
        const trailingWs = raw.match(/\s*$/)?.[0].length ?? 0
        const hasNonWs = leadingWs + trailingWs < raw.length
        const from = hasNonWs ? seg.from + leadingWs : seg.from
        const to = hasNonWs ? seg.to - trailingWs : seg.to
        return { from, to, text: state.doc.sliceString(from, to) }
      })

      for (const seg of trimmedSegments) {
        if (URL_RE.test(seg.text)) {
          changes.push({ from: seg.from, to: seg.to, insert: `[](${seg.text})` })
        } else {
          changes.push({ from: seg.from, to: seg.to, insert: `[${seg.text}](url)` })
        }
      }

      const firstSeg = trimmedSegments[0]
      rangeBuilders.push((changeDesc) => {
        const start = changeDesc.mapPos(firstSeg.from, -1)
        if (URL_RE.test(firstSeg.text)) {
          return EditorSelection.cursor(start + 1)
        }
        const urlStart = start + 1 + firstSeg.text.length + 2
        return EditorSelection.range(urlStart, urlStart + 3)
      })
    }
  }

  if (!anyModified) return false

  return validateAndDispatchChanges(state, dispatch, changes, (changeSet) =>
    rangeBuilders.map((build) => build(changeSet))
  )
}

function collectSelectedLineNumbers(state: EditorState, tree: Tree): number[] {
  const lineNumbers = new Set<number>()
  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from)
    let endLine = state.doc.lineAt(range.to)
    if (!range.empty && range.to === endLine.from && endLine.number > startLine.number) {
      endLine = state.doc.line(endLine.number - 1)
    }
    for (let n = startLine.number; n <= endLine.number; n++) {
      const line = state.doc.line(n)
      if (!isPosInBlockedNode(tree, line.from, 1)) {
        lineNumbers.add(n)
      }
    }
  }
  return Array.from(lineNumbers).sort((a, b) => a - b)
}

function dispatchLineChanges(state: EditorState, dispatch: Parameters<StateCommand>[0]['dispatch'], changes: ChangeSpec[]): boolean {
  if (changes.length === 0) return false
  const changeSet = state.changes(changes)
  const selection = EditorSelection.create(
    state.selection.ranges.map((range) => {
      if (range.empty) {
        return EditorSelection.cursor(changeSet.mapPos(range.head, 1))
      }
      return EditorSelection.range(
        changeSet.mapPos(range.anchor, 1),
        changeSet.mapPos(range.head, 1)
      )
    }),
    state.selection.mainIndex
  )
  dispatch(
    state.update({
      changes: changeSet,
      selection,
      userEvent: 'input.format',
    })
  )
  return true
}

const HEADING_PREFIX_RE = /^(\s*)(#{1,6})\s+/

export function toggleHeading(level: 1 | 2 | 3 | 4 | 5 | 6): StateCommand {
  const hashes = '#'.repeat(level)
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const tree = getTreeForSelection(state)
    if (!tree) return false
    const lineNums = collectSelectedLineNumbers(state, tree)
    if (lineNums.length === 0) return false

    const targetLines = lineNums.map((n) => state.doc.line(n))
    const nonEmptyLines = targetLines.filter((l) => l.text.trim().length > 0)
    const linesToCheck = nonEmptyLines.length > 0 ? nonEmptyLines : targetLines

    const allSameLevel = linesToCheck.every((line) => {
      const m = line.text.match(HEADING_PREFIX_RE)
      return m !== null && m[2].length === level
    })

    const changes: ChangeSpec[] = []
    for (const line of targetLines) {
      if (nonEmptyLines.length > 0 && line.text.trim().length === 0) continue
      const m = line.text.match(HEADING_PREFIX_RE)
      if (allSameLevel) {
        if (m) {
          changes.push({
            from: line.from + m[1].length,
            to: line.from + m[0].length,
            insert: '',
          })
        }
      } else if (m) {
        changes.push({
          from: line.from + m[1].length,
          to: line.from + m[0].length,
          insert: `${hashes} `,
        })
      } else {
        const indent = line.text.match(/^\s*/)?.[0].length ?? 0
        changes.push({
          from: line.from + indent,
          to: line.from + indent,
          insert: `${hashes} `,
        })
      }
    }

    return dispatchLineChanges(state, dispatch, changes)
  }
}

const TASK_LIST_RE = /^(\s*)([-*+])\s+\[[ xX]\]\s+/
const BULLET_LIST_RE = /^(\s*)([-*+])\s+/
const ORDERED_LIST_RE = /^(\s*)(\d+)\.\s+/
const BLOCKQUOTE_RE = /^(\s*)>\s?/

type ListKind = 'ordered' | 'bullet' | 'task'

function createListToggleCommand(kind: ListKind): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const tree = getTreeForSelection(state)
    if (!tree) return false
    const lineNums = collectSelectedLineNumbers(state, tree)
    if (lineNums.length === 0) return false

    const targetLines = lineNums.map((n) => state.doc.line(n))
    const nonEmptyLines = targetLines.filter((l) => l.text.trim().length > 0)
    const linesToCheck = nonEmptyLines.length > 0 ? nonEmptyLines : targetLines

    const isMatchingKind = (text: string): boolean => {
      if (kind === 'task') return TASK_LIST_RE.test(text)
      if (kind === 'bullet') return BULLET_LIST_RE.test(text) && !TASK_LIST_RE.test(text)
      return ORDERED_LIST_RE.test(text)
    }

    const allMatch = linesToCheck.every((l) => isMatchingKind(l.text))
    const changes: ChangeSpec[] = []
    let itemIndex = 1

    for (const line of targetLines) {
      if (nonEmptyLines.length > 0 && line.text.trim().length === 0) continue

      const taskMatch = line.text.match(TASK_LIST_RE)
      const bulletMatch = !taskMatch ? line.text.match(BULLET_LIST_RE) : null
      const orderedMatch = line.text.match(ORDERED_LIST_RE)
      const existingMatch = taskMatch ?? bulletMatch ?? orderedMatch

      if (allMatch) {
        if (existingMatch) {
          changes.push({
            from: line.from + existingMatch[1].length,
            to: line.from + existingMatch[0].length,
            insert: '',
          })
        }
      } else {
        // Preserve existing task checkbox states (e.g. - [x] done) on mixed selections
        if (kind === 'task' && taskMatch) {
          continue
        }
        const prefix =
          kind === 'ordered' ? `${itemIndex++}. ` : kind === 'task' ? '- [ ] ' : '- '
        if (existingMatch) {
          changes.push({
            from: line.from + existingMatch[1].length,
            to: line.from + existingMatch[0].length,
            insert: prefix,
          })
        } else {
          const indent = line.text.match(/^\s*/)?.[0].length ?? 0
          changes.push({
            from: line.from + indent,
            to: line.from + indent,
            insert: prefix,
          })
        }
      }
    }

    return dispatchLineChanges(state, dispatch, changes)
  }
}

export const toggleOrderedList: StateCommand = createListToggleCommand('ordered')
export const toggleBulletList: StateCommand = createListToggleCommand('bullet')
export const toggleTaskList: StateCommand = createListToggleCommand('task')

export const toggleBlockquote: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  const tree = getTreeForSelection(state)
  if (!tree) return false
  const lineNums = collectSelectedLineNumbers(state, tree)
  if (lineNums.length === 0) return false

  const targetLines = lineNums.map((n) => state.doc.line(n))
  const nonEmptyLines = targetLines.filter((l) => l.text.trim().length > 0)
  const linesToCheck = nonEmptyLines.length > 0 ? nonEmptyLines : targetLines

  const allQuoted = linesToCheck.every((l) => BLOCKQUOTE_RE.test(l.text))
  const changes: ChangeSpec[] = []

  for (const line of targetLines) {
    const m = line.text.match(BLOCKQUOTE_RE)
    if (allQuoted) {
      if (m) {
        changes.push({
          from: line.from + m[1].length,
          to: line.from + m[0].length,
          insert: '',
        })
      }
    } else {
      const indent = line.text.match(/^\s*/)?.[0].length ?? 0
      changes.push({
        from: line.from + indent,
        to: line.from + indent,
        insert: '> ',
      })
    }
  }

  return dispatchLineChanges(state, dispatch, changes)
}

export const LIVE_FORMATTING_BINDINGS = [
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-Shift-x', run: toggleStrikethrough },
  { key: 'Mod-`', run: toggleInlineCode },
  { key: 'Mod-Shift-k', run: insertLink },
  { key: 'Mod-Alt-1', run: toggleHeading(1) },
  { key: 'Mod-Alt-2', run: toggleHeading(2) },
  { key: 'Mod-Alt-3', run: toggleHeading(3) },
  { key: 'Mod-Alt-4', run: toggleHeading(4) },
  { key: 'Mod-Alt-5', run: toggleHeading(5) },
  { key: 'Mod-Alt-6', run: toggleHeading(6) },
  { key: 'Mod-Shift-7', run: toggleOrderedList },
  { key: 'Mod-Shift-8', run: toggleBulletList },
  { key: 'Mod-Shift-9', run: toggleTaskList },
  { key: 'Mod-Shift-.', run: toggleBlockquote },
] as const

export function applyInlineFormattingToText(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  command: StateCommand,
  options?: { referenceLabels?: ReadonlySet<string> }
): { text: string; selectionStart: number; selectionEnd: number } | null {
  const from = Math.max(0, Math.min(text.length, selectionStart))
  const to = Math.max(0, Math.min(text.length, selectionEnd))
  const extensions: Extension[] = [markdown({ base: markdownLanguage })]
  if (options?.referenceLabels && options.referenceLabels.size > 0) {
    extensions.push(externalReferenceLabelsFacet.of(options.referenceLabels))
  }
  const state = EditorState.create({
    doc: text,
    selection: EditorSelection.range(from, to),
    extensions,
  })
  let nextState = state
  const handled = command({
    state,
    dispatch(tr) {
      nextState = tr.state
    },
  })
  if (!handled) return null
  return {
    text: nextState.doc.toString(),
    selectionStart: nextState.selection.main.from,
    selectionEnd: nextState.selection.main.to,
  }
}

export function liveFormattingKeymap(): Extension {
  return Prec.high(keymap.of([...LIVE_FORMATTING_BINDINGS]))
}
