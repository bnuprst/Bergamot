import { CharCategory, type EditorState, type Text } from '@codemirror/state'
import { getSearchQuery, searchPanelOpen, type SearchQuery } from '@codemirror/search'
import type { ParsedCell } from './tableModel.ts'

export interface SearchHighlightRange {
  from: number
  to: number
  selected: boolean
}

interface RawMatchRange {
  from: number
  to: number
}

interface DocRegexCacheEntry {
  query: SearchQuery
  matches: readonly RawMatchRange[]
  stickyRe?: RegExp | null
}

const SEARCH_BOUNDARY_MARGIN = 250
const regexMatchesByDoc = new WeakMap<Text, DocRegexCacheEntry>()
const fullDocTextByDoc = new WeakMap<Text, string>()

function getFullDocText(doc: Text): string {
  let text = fullDocTextByDoc.get(doc)
  if (text === undefined) {
    text = doc.toString()
    fullDocTextByDoc.set(doc, text)
  }
  return text
}

function getStickyRegExp(doc: Text, query: SearchQuery): RegExp | null {
  const cached = regexMatchesByDoc.get(doc)
  if (cached && cached.query.eq(query) && cached.stickyRe !== undefined) {
    return cached.stickyRe
  }
  let re: RegExp | null = null
  try {
    re = new RegExp(query.search, query.caseSensitive ? 'muy' : 'muyi')
  } catch {
    re = null
  }
  if (cached && cached.query.eq(query)) {
    cached.stickyRe = re
  }
  return re
}

/**
 * Returns the lowest index `i` in sorted, non-overlapping `matches` where
 * `matches[i].to > pos`, or `matches.length` if none.
 */
function lowerBoundByTo(matches: readonly RawMatchRange[], pos: number): number {
  let lo = 0
  let hi = matches.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (matches[mid].to <= pos) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

/**
 * Returns true if any range in sorted, non-overlapping `matches` overlaps
 * `[from, to)` in O(log M) time.
 */
export function hasOverlappingSearchMatch(
  matches: readonly SearchHighlightRange[],
  from: number,
  to: number
): boolean {
  if (matches.length === 0 || from >= to) return false
  const idx = lowerBoundByTo(matches, from)
  return idx < matches.length && matches[idx].from < to
}

/**
 * Slices all ranges in sorted, non-overlapping `matches` that overlap
 * `[from, to)` in O(log M + K) time.
 */
export function sliceOverlappingSearchMatches(
  matches: readonly SearchHighlightRange[],
  from: number,
  to: number
): SearchHighlightRange[] {
  if (matches.length === 0 || from >= to) return []
  const startIdx = lowerBoundByTo(matches, from)
  if (startIdx >= matches.length || matches[startIdx].from >= to) return []

  const result: SearchHighlightRange[] = []
  for (let i = startIdx; i < matches.length && matches[i].from < to; i++) {
    result.push(matches[i])
  }
  return result
}

function getFullDocRegexRawMatches(doc: Text, query: SearchQuery): readonly RawMatchRange[] {
  const cached = regexMatchesByDoc.get(doc)
  if (cached && cached.query.eq(query)) return cached.matches

  const matches: RawMatchRange[] = []
  try {
    const cursor = query.getCursor(doc, 0, doc.length)
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const m = next.value
      if (m.to <= m.from) continue
      matches.push({ from: m.from, to: m.to })
    }
  } catch {
    return []
  }

  regexMatchesByDoc.set(doc, { query, matches })
  return matches
}

function isWholeWordRange(state: EditorState, from: number, to: number): boolean {
  const doc = state.doc
  if (from > 0) {
    const categorizer = state.charCategorizer(from)
    const before = doc.sliceString(Math.max(0, from - 2), from)
    const at = doc.sliceString(from, Math.min(doc.length, from + 2))
    const prevChar = Array.from(before).pop() ?? ''
    const startChar = Array.from(at)[0] ?? ''
    if (
      prevChar &&
      startChar &&
      categorizer(prevChar) === CharCategory.Word &&
      categorizer(startChar) === CharCategory.Word
    ) {
      return false
    }
  }
  if (to < doc.length) {
    const categorizer = state.charCategorizer(to)
    const before = doc.sliceString(Math.max(0, to - 2), to)
    const after = doc.sliceString(to, Math.min(doc.length, to + 2))
    const endChar = Array.from(before).pop() ?? ''
    const nextChar = Array.from(after)[0] ?? ''
    if (
      endChar &&
      nextChar &&
      categorizer(endChar) === CharCategory.Word &&
      categorizer(nextChar) === CharCategory.Word
    ) {
      return false
    }
  }
  return true
}

function isSelectionQueryMatch(
  state: EditorState,
  query: SearchQuery,
  rFrom: number,
  rTo: number
): boolean {
  if (rTo <= rFrom) return false
  try {
    if (!query.regexp) {
      // Bound strictly to [rFrom, rTo] so unmatched selections never scan to EOF;
      // check wholeWord separately against surrounding document characters in O(1).
      const cur = query.getCursor(state.doc, rFrom, rTo)
      const first = cur.next()
      if (first.done || first.value.from !== rFrom || first.value.to !== rTo) {
        return false
      }
      return !query.wholeWord || isWholeWordRange(state, rFrom, rTo)
    }

    // For regex queries, use a cached sticky (`y`) RegExp over the cached full
    // document string so anchors (^, $), word boundaries (\b), and arbitrarily
    // long lookarounds ((?<=...), (?![\s\S]*END)) see full document context
    // while failing in O(1) at rFrom when unmatched.
    const re = getStickyRegExp(state.doc, query)
    if (!re) return false
    const docText = getFullDocText(state.doc)
    re.lastIndex = rFrom
    const match = re.exec(docText)
    if (!match || match.index !== rFrom || match[0].length !== rTo - rFrom) {
      return false
    }
    if (query.wholeWord && !isWholeWordRange(state, rFrom, rTo)) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Ensures any selected range overlapping `[from, to)` that is itself a valid
 * query match (e.g. an overlapping occurrence selected by `findPrevious` such
 * as the second `ana` in `banana`) is included as `selected: true`, replacing
 * any unselected match it overlaps while keeping matches sorted and disjoint.
 */
function mergeOverlappingSelectedMatches(
  state: EditorState,
  query: SearchQuery,
  from: number,
  to: number,
  matches: SearchHighlightRange[]
): SearchHighlightRange[] {
  let extraSelected: SearchHighlightRange[] | null = null
  for (const r of state.selection.ranges) {
    if (r.to <= r.from || r.to <= from || r.from >= to) continue
    const idx = lowerBoundByTo(matches, r.from)
    if (idx < matches.length && matches[idx].from === r.from && matches[idx].to === r.to) {
      continue
    }
    if (isSelectionQueryMatch(state, query, r.from, r.to)) {
      if (!extraSelected) extraSelected = []
      extraSelected.push({ from: r.from, to: r.to, selected: true })
    }
  }
  if (!extraSelected) return matches

  const merged = matches.filter(
    (m) => m.selected || !extraSelected!.some((s) => m.to > s.from && m.from < s.to)
  )
  for (const s of extraSelected) {
    merged.push(s)
  }
  merged.sort((a, b) => a.from - b.from || a.to - b.to)
  return merged
}

/**
 * Collects active CodeMirror search matches overlapping `[from, to]` when the
 * search panel is open and has a valid query.
 */
export function collectSearchMatches(
  state: EditorState,
  from: number,
  to: number
): SearchHighlightRange[] {
  if (from >= to || !searchPanelOpen(state)) return []
  const query = getSearchQuery(state)
  if (!query.valid) return []

  // Regex matches can start arbitrarily far before `from` (e.g. long multiline
  // patterns crossing a table or viewport boundary). Cache raw positions by
  // (doc, query) so selection changes (Find Next/Prev) never rescan, then
  // slice overlapping ranges in O(log M + K) and attach `selected`.
  if (query.regexp) {
    const rawMatches = getFullDocRegexRawMatches(state.doc, query)
    const startIdx = lowerBoundByTo(rawMatches, from)
    const result: SearchHighlightRange[] = []
    for (let i = startIdx; i < rawMatches.length && rawMatches[i].from < to; i++) {
      const m = rawMatches[i]
      const selected = state.selection.ranges.some((r) => r.from === m.from && r.to === m.to)
      result.push({ from: m.from, to: m.to, selected })
    }
    return mergeOverlappingSelectedMatches(state, query, from, to, result)
  }

  const margin = Math.max(SEARCH_BOUNDARY_MARGIN, query.search.length * 3)
  const searchFrom = Math.max(0, from - margin)
  const searchTo = Math.min(state.doc.length, to + margin)

  const matches: SearchHighlightRange[] = []
  try {
    const cursor = query.getCursor(state.doc, searchFrom, searchTo)
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const m = next.value
      if (m.to <= m.from) continue
      if (m.to <= from) continue
      if (m.from >= to) break
      const selected = state.selection.ranges.some((r) => r.from === m.from && r.to === m.to)
      matches.push({ from: m.from, to: m.to, selected })
    }
  } catch {
    return []
  }
  return mergeOverlappingSelectedMatches(state, query, from, to, matches)
}

/**
 * Returns true if the active search panel state, query, or match selection
 * changed between `startState` and `nextState`.
 */
export function searchHighlightsChanged(
  startState: EditorState,
  nextState: EditorState,
  selectionChanged: boolean
): boolean {
  const wasOpen = searchPanelOpen(startState)
  const isOpen = searchPanelOpen(nextState)
  if (wasOpen !== isOpen) return true
  if (!isOpen) return false
  if (!getSearchQuery(startState).eq(getSearchQuery(nextState))) return true
  return selectionChanged
}

export function searchHighlightRangesEqual(
  a: readonly SearchHighlightRange[],
  b: readonly SearchHighlightRange[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].from !== b[i].from || a[i].to !== b[i].to || a[i].selected !== b[i].selected) {
      return false
    }
  }
  return true
}

/**
 * Maps document-offset search matches inside a Markdown table into character
 * offsets within `cell.text` (accounting for `unescapeTableCell` pipe escapes).
 */
export function mapRawTableCellMatches(
  tableSource: string,
  tableFrom: number,
  cell: ParsedCell,
  tableMatches: readonly SearchHighlightRange[]
): SearchHighlightRange[] {
  if (tableMatches.length === 0 || cell.synthetic || cell.text.length === 0) return []

  const rawSliceStart = Math.max(0, cell.pos - tableFrom)
  const rawSliceEnd = Math.min(tableSource.length, Math.max(rawSliceStart, cell.rawTo - tableFrom))
  const rawTrimmed = tableSource.slice(rawSliceStart, rawSliceEnd).trimEnd()
  const cellDocStart = cell.pos
  const cellDocEnd = cellDocStart + rawTrimmed.length

  const startIdx = lowerBoundByTo(tableMatches, cellDocStart)
  if (startIdx >= tableMatches.length || tableMatches[startIdx].from >= cellDocEnd) return []

  // Fast path: no escaped pipes in this cell, so rawTrimmed === cell.text (1:1 offsets)
  if (rawTrimmed === cell.text) {
    const mapped: SearchHighlightRange[] = []
    for (let i = startIdx; i < tableMatches.length && tableMatches[i].from < cellDocEnd; i++) {
      const m = tableMatches[i]
      const start = Math.max(0, m.from - cellDocStart)
      const end = Math.min(cell.text.length, m.to - cellDocStart)
      if (end > start) {
        mapped.push({ from: start, to: end, selected: m.selected })
      }
    }
    return mapped
  }

  // Build mapping from raw index [0..rawTrimmed.length] to unescaped cell.text index
  const rawToText = new Array<number>(rawTrimmed.length + 1)
  let rawIdx = 0
  let textIdx = 0
  while (rawIdx < rawTrimmed.length) {
    if (rawTrimmed[rawIdx] === '\\') {
      let slashEnd = rawIdx
      while (slashEnd < rawTrimmed.length && rawTrimmed[slashEnd] === '\\') {
        slashEnd++
      }
      if (slashEnd < rawTrimmed.length && rawTrimmed[slashEnd] === '|') {
        const slashCount = slashEnd - rawIdx
        const decodedSlashes = Math.floor((slashCount - 1) / 2)
        for (let k = rawIdx; k < slashEnd; k++) {
          rawToText[k] = textIdx + Math.min(decodedSlashes, k - rawIdx)
        }
        rawToText[slashEnd] = textIdx + decodedSlashes
        rawIdx = slashEnd + 1
        textIdx += decodedSlashes + 1
        continue
      }
    }
    rawToText[rawIdx] = textIdx
    rawIdx++
    textIdx++
  }
  rawToText[rawTrimmed.length] = textIdx

  const mapped: SearchHighlightRange[] = []
  for (let i = startIdx; i < tableMatches.length && tableMatches[i].from < cellDocEnd; i++) {
    const m = tableMatches[i]
    const rawStart = Math.max(0, m.from - cellDocStart)
    const rawEnd = Math.min(rawTrimmed.length, m.to - cellDocStart)
    const start = rawToText[rawStart] ?? 0
    const end = rawToText[rawEnd] ?? cell.text.length
    if (end > start) {
      mapped.push({ from: start, to: end, selected: m.selected })
    }
  }
  return mapped
}

/**
 * Appends `text` to `container`, wrapping any sub-ranges overlapping `matches`
 * (whose coordinates are relative to the same string as `baseOffset`) in
 * `<span class="cm-searchMatch">` (and `cm-searchMatch-selected` when active).
 */
export function appendHighlightedText(
  container: HTMLElement,
  text: string,
  baseOffset: number,
  matches: readonly SearchHighlightRange[]
) {
  if (!text) return
  if (matches.length === 0) {
    container.appendChild(document.createTextNode(text))
    return
  }

  const endOffset = baseOffset + text.length
  const startIdx = lowerBoundByTo(matches, baseOffset)
  if (startIdx >= matches.length || matches[startIdx].from >= endOffset) {
    container.appendChild(document.createTextNode(text))
    return
  }

  let cursor = baseOffset
  for (let i = startIdx; i < matches.length; i++) {
    const m = matches[i]
    if (m.from >= endOffset) break

    const segStart = Math.max(cursor, m.from)
    const segEnd = Math.min(endOffset, m.to)
    if (segStart > cursor) {
      container.appendChild(
        document.createTextNode(text.slice(cursor - baseOffset, segStart - baseOffset))
      )
    }
    if (segEnd > segStart) {
      const span = document.createElement('span')
      span.className = m.selected ? 'cm-searchMatch cm-searchMatch-selected' : 'cm-searchMatch'
      span.setAttribute('data-match-from', String(m.from))
      span.setAttribute('data-match-to', String(m.to))
      span.textContent = text.slice(segStart - baseOffset, segEnd - baseOffset)
      container.appendChild(span)
      cursor = segEnd
    }
  }

  if (cursor < endOffset) {
    container.appendChild(document.createTextNode(text.slice(cursor - baseOffset)))
  }
}
