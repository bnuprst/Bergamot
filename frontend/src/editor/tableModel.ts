export type CellAlign = 'left' | 'center' | 'right' | null

export interface ParsedCell {
  text: string
  pos: number
  rawFrom: number
  rawTo: number
  synthetic?: boolean
}

export interface ParsedRow {
  cells: ParsedCell[]
  lineFrom: number
  lineTo: number
  /** Offset where missing trailing cells can be appended without touching existing cells or prefix */
  appendPos: number
  hasLeadingPipe: boolean
  hasTrailingPipe: boolean
  prefix: string
}

export interface ParsedTable {
  headers: ParsedCell[]
  headerRow: ParsedRow
  delimiterRow: ParsedRow
  alignments: CellAlign[]
  rows: ParsedCell[][]
  bodyRows: ParsedRow[]
  colCount: number
  from: number
  to: number
}

export interface CellOverride {
  rowIdx: number
  colIdx: number
  text: string
}

export interface TextChange {
  from: number
  to: number
  insert: string
}

/**
 * Escapes cell text for GFM table serialization.
 * Per GFM spec §4.10, table cell splitting runs before inline span parsing and
 * treats a `|` preceded by an odd number of backslashes as escaped.
 * To preserve literal backslashes before pipes losslessly, any run of `n`
 * backslashes followed by `|` is encoded as `2n + 1` backslashes followed by `|`.
 */
export function escapeTableCell(text: string): string {
  const singleLine = text.replace(/\r?\n/g, ' ').trim()
  return singleLine.replace(/(\\*)\|/g, (_m, slashes: string) => {
    return '\\'.repeat(slashes.length * 2 + 1) + '|'
  })
}

/**
 * Inverse of `escapeTableCell`: decodes runs of `2n + 1` backslashes before `|`
 * back to `n` literal backslashes before `|`.
 */
export function unescapeTableCell(raw: string): string {
  return raw.replace(/(\\+)\|/g, (_m, slashes: string) => {
    return '\\'.repeat(Math.floor((slashes.length - 1) / 2)) + '|'
  })
}

/**
 * Returns true if `serialized` starts with Markdown block syntax that could
 * interrupt or break a pipe-less GFM table row (ATX heading, blockquote,
 * list item, thematic break, fenced code block, HTML block, or escaped pipe).
 */
function startsWithBlockSyntax(serialized: string): boolean {
  return /^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|[-*_]{3,}|={3,}|\d{1,9}[.)](?:\s|$)|`{3,}|~{3,}|<|\\\|)/.test(
    serialized
  )
}

/**
 * Extracts leading indentation and blockquote markers (e.g. `  > `) from a line.
 */
export function extractLinePrefix(line: string): string {
  const match = line.match(/^(?:[ \t]*>[ \t]?)*[ \t]*/)
  return match ? match[0] : ''
}

function isEscaped(line: string, index: number, minIndex: number): boolean {
  let backslashes = 0
  for (let k = index - 1; k >= minIndex && line[k] === '\\'; k--) {
    backslashes++
  }
  return backslashes % 2 === 1
}

/**
 * Splits a single GFM table row into cells, preserving exact document offsets.
 * Splits on all unescaped `|` characters (matching GFM / @lezer/markdown).
 */
export function splitTableRow(line: string, lineStart: number): ParsedRow {
  const prefix = extractLinePrefix(line)
  let i = prefix.length
  const len = line.length

  let hasLeadingPipe = false
  if (i < len && line[i] === '|') {
    hasLeadingPipe = true
    i++
  }

  let end = len
  while (end > i && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    end--
  }

  let hasTrailingPipe = false
  if (end > i && line[end - 1] === '|' && !isEscaped(line, end - 1, i)) {
    hasTrailingPipe = true
    end--
  }

  const cells: ParsedCell[] = []
  let cellStart = i

  const pushCell = (rawStart: number, rawEnd: number) => {
    const raw = line.slice(rawStart, rawEnd)
    const leadingSpaces = raw.length - raw.trimStart().length
    const text = unescapeTableCell(raw.trim())
    cells.push({
      text,
      pos: lineStart + rawStart + leadingSpaces,
      rawFrom: lineStart + rawStart,
      rawTo: lineStart + rawEnd,
    })
  }

  while (i < end) {
    const ch = line[i]
    if (ch === '\\' && i + 1 < end) {
      i += 2
      continue
    }
    if (ch === '|') {
      pushCell(cellStart, i)
      i++
      cellStart = i
      continue
    }
    i++
  }

  pushCell(cellStart, end)

  return {
    cells,
    lineFrom: lineStart,
    lineTo: lineStart + len,
    appendPos: lineStart + end,
    hasLeadingPipe,
    hasTrailingPipe,
    prefix,
  }
}

export function parseAlignments(delimiterLine: string, lineStart: number): CellAlign[] {
  return splitTableRow(delimiterLine, lineStart).cells.map((cell) => {
    const t = cell.text.replace(/\s+/g, '')
    const left = t.startsWith(':')
    const right = t.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

export function parseMarkdownTable(source: string, tableFrom: number): ParsedTable | null {
  const lines = source.split('\n')
  if (lines.length < 2) return null

  const offsets: number[] = []
  let offset = tableFrom
  for (const line of lines) {
    offsets.push(offset)
    offset += line.length + 1
  }

  const headerRow = splitTableRow(lines[0], offsets[0])
  if (headerRow.cells.length === 0) return null

  const delimiterRow = splitTableRow(lines[1], offsets[1])
  const parsedAlignments = parseAlignments(lines[1], offsets[1])
  const colCount = Math.max(headerRow.cells.length, parsedAlignments.length)
  const alignments: CellAlign[] = parsedAlignments.slice(0, colCount)
  while (alignments.length < colCount) {
    alignments.push(null)
  }

  const padRow = (row: ParsedRow): ParsedCell[] => {
    const cells = row.cells.slice(0, colCount)
    while (cells.length < colCount) {
      cells.push({
        text: '',
        pos: row.appendPos,
        rawFrom: row.appendPos,
        rawTo: row.appendPos,
        synthetic: true,
      })
    }
    return cells
  }

  const headers = padRow(headerRow)
  const bodyRows: ParsedRow[] = []
  const rows: ParsedCell[][] = []

  for (let r = 2; r < lines.length; r++) {
    if (lines[r].trim() === '') continue
    const parsedRow = splitTableRow(lines[r], offsets[r])
    bodyRows.push(parsedRow)
    rows.push(padRow(parsedRow))
  }

  return {
    headers,
    headerRow,
    delimiterRow,
    alignments,
    rows,
    bodyRows,
    colCount,
    from: tableFrom,
    to: tableFrom + source.length,
  }
}

/**
 * Builds a minimal TextChange to update a single cell without rewriting
 * unrelated cells, indentation, or blockquote prefixes.
 */
export function buildCellChange(
  table: ParsedTable,
  rowIdx: number,
  colIdx: number,
  rawText: string
): TextChange | null {
  const rowMeta = rowIdx === 0 ? table.headerRow : table.bodyRows[rowIdx - 1]
  const rowCells = rowIdx === 0 ? table.headers : table.rows[rowIdx - 1]
  const cell = rowCells?.[colIdx]
  if (!rowMeta || !cell) return null

  const serialized = escapeTableCell(rawText)
  const originalSerialized = escapeTableCell(cell.text)
  if (serialized === originalSerialized) return null

  if (!cell.synthetic) {
    const isFirstWithoutPipe = colIdx === 0 && !rowMeta.hasLeadingPipe
    const isLastWithoutPipe =
      colIdx === rowMeta.cells.length - 1 && !rowMeta.hasTrailingPipe
    const needLeadingPipe =
      isFirstWithoutPipe && (serialized === '' || startsWithBlockSyntax(serialized))
    const needTrailingPipe = isLastWithoutPipe && serialized === ''

    let insert: string
    if (serialized === '') {
      if (needLeadingPipe && needTrailingPipe) {
        insert = '|  |'
      } else if (needLeadingPipe) {
        insert = '|  '
      } else if (needTrailingPipe) {
        insert = '  |'
      } else {
        insert = '  '
      }
    } else {
      const leading = needLeadingPipe ? '| ' : isFirstWithoutPipe ? '' : ' '
      const trailing = isLastWithoutPipe ? '' : ' '
      insert = `${leading}${serialized}${trailing}`
    }
    return {
      from: cell.rawFrom,
      to: cell.rawTo,
      insert,
    }
  }

  // Missing cell in a ragged row: append only the missing `| ...` segments
  // at `rowMeta.appendPos`, leaving all existing cells and leading prefixes intact.
  const existingCount = rowMeta.cells.length
  const missingUpToTarget = colIdx - existingCount + 1
  if (missingUpToTarget <= 0) return null

  const parts: string[] = []
  for (let k = 0; k < missingUpToTarget; k++) {
    const value = k === missingUpToTarget - 1 ? serialized : ''
    parts.push(`| ${value} `)
  }
  const leadingSpace = !rowMeta.hasTrailingPipe ? ' ' : ''

  return {
    from: rowMeta.appendPos,
    to: rowMeta.appendPos,
    insert: leadingSpace + parts.join(''),
  }
}

/**
 * Builds the TextChange to append a new empty row at the end of a table,
 * preserving the table's leading indentation / blockquote prefix.
 */
export function buildAppendRowChange(table: ParsedTable): TextChange {
  const lastRow =
    table.bodyRows.length > 0 ? table.bodyRows[table.bodyRows.length - 1] : table.delimiterRow
  const prefix = lastRow.prefix
  const emptyRow = `\n${prefix}| ${Array(table.colCount).fill('').join(' | ')} |`
  return {
    from: table.to,
    to: table.to,
    insert: emptyRow,
  }
}

/**
 * Combines two optional non-overlapping TextChanges in ascending document order,
 * merging them if both are pure insertions at the same offset.
 */
export function combineTableChanges(
  first: TextChange | null,
  second: TextChange | null
): TextChange[] {
  if (!first && !second) return []
  if (!first) return [second!]
  if (!second) return [first]
  if (
    first.from === first.to &&
    second.from === second.to &&
    first.from === second.from
  ) {
    return [
      {
        from: first.from,
        to: first.to,
        insert: first.insert + second.insert,
      },
    ]
  }
  return first.from <= second.from ? [first, second] : [second, first]
}

/**
 * Builds ordered, non-overlapping TextChanges to commit an edited cell
 * (including a missing/synthetic cell) and append a new empty row.
 */
export function buildCellAndAppendRowChanges(
  table: ParsedTable,
  rowIdx: number,
  colIdx: number,
  rawText: string
): TextChange[] {
  const cellChange = buildCellChange(table, rowIdx, colIdx, rawText)
  const appendChange = buildAppendRowChange(table)
  return combineTableChanges(cellChange, appendChange)
}

function formatDelimiterCell(align: CellAlign): string {
  switch (align) {
    case 'left':
      return ':---'
    case 'center':
      return ':---:'
    case 'right':
      return '---:'
    default:
      return '---'
  }
}

function serializeMarkdownRow(cells: string[], prefix: string): string {
  return `${prefix}| ${cells.map((c) => escapeTableCell(c)).join(' | ')} |`
}

function extractGrid(table: ParsedTable, cellOverride?: CellOverride): {
  headers: string[]
  alignments: CellAlign[]
  rows: string[][]
  extraBodyCells: string[][]
} {
  const headers = table.headers.map((c) => c.text)
  const alignments = table.alignments.slice(0, table.colCount)
  while (alignments.length < table.colCount) alignments.push(null)
  const rows = table.rows.map((row) => row.map((c) => c.text))
  const extraBodyCells = table.bodyRows.map((row) =>
    row.cells.slice(table.colCount).map((c) => c.text)
  )

  if (cellOverride) {
    if (cellOverride.rowIdx === 0) {
      if (cellOverride.colIdx >= 0 && cellOverride.colIdx < headers.length) {
        headers[cellOverride.colIdx] = cellOverride.text
      }
    } else {
      const targetRow = rows[cellOverride.rowIdx - 1]
      if (targetRow && cellOverride.colIdx >= 0 && cellOverride.colIdx < targetRow.length) {
        targetRow[cellOverride.colIdx] = cellOverride.text
      }
    }
  }

  return { headers, alignments, rows, extraBodyCells }
}

function serializeTableGrid(
  table: ParsedTable,
  headers: string[],
  alignments: CellAlign[],
  rows: string[][],
  extraBodyCells: string[][]
): string {
  const headerPrefix = table.headerRow.prefix
  const delimPrefix = table.delimiterRow.prefix
  const lines: string[] = [
    serializeMarkdownRow(headers, headerPrefix),
    `${delimPrefix}| ${alignments.map(formatDelimiterCell).join(' | ')} |`,
  ]
  rows.forEach((row, idx) => {
    const prefix = table.bodyRows[idx]?.prefix ?? delimPrefix
    const overflow = extraBodyCells[idx] ?? []
    lines.push(serializeMarkdownRow([...row, ...overflow], prefix))
  })
  return lines.join('\n')
}

/**
 * Builds a TextChange to insert a new empty body row at 0-based table row index `atRowIdx`
 * (`1` inserts directly below the header; `table.rows.length + 1` appends at the end).
 * Returns null if `atRowIdx` is out of range (e.g. `0`, above the header row).
 */
export function buildInsertRowChange(table: ParsedTable, atRowIdx: number): TextChange | null {
  if (atRowIdx < 1 || atRowIdx > table.rows.length + 1) return null
  if (atRowIdx === table.rows.length + 1) {
    return buildAppendRowChange(table)
  }

  const prevRow = atRowIdx === 1 ? table.delimiterRow : table.bodyRows[atRowIdx - 2]
  const prefix =
    table.bodyRows[atRowIdx - 1]?.prefix ?? prevRow.prefix ?? table.delimiterRow.prefix
  const emptyRow = `\n${prefix}| ${Array(table.colCount).fill('').join(' | ')} |`
  return {
    from: prevRow.lineTo,
    to: prevRow.lineTo,
    insert: emptyRow,
  }
}

/**
 * Builds a TextChange to delete a body row at 0-based table row index `rowIdx` (`>= 1`).
 * Returns null if attempting to delete the header row (`0`) or an out-of-range row.
 */
export function buildDeleteRowChange(table: ParsedTable, rowIdx: number): TextChange | null {
  if (rowIdx < 1 || rowIdx > table.rows.length) return null
  const target = table.bodyRows[rowIdx - 1]
  if (!target || target.lineFrom <= table.from) return null
  return {
    from: target.lineFrom - 1,
    to: target.lineTo,
    insert: '',
  }
}

/**
 * Builds a TextChange to insert a new empty column at `atColIdx` (`0..table.colCount`).
 */
export function buildInsertColumnChange(
  table: ParsedTable,
  atColIdx: number,
  cellOverride?: CellOverride
): TextChange | null {
  if (atColIdx < 0 || atColIdx > table.colCount) return null
  const { headers, alignments, rows, extraBodyCells } = extractGrid(table, cellOverride)
  headers.splice(atColIdx, 0, '')
  alignments.splice(atColIdx, 0, null)
  for (const row of rows) {
    row.splice(atColIdx, 0, '')
  }
  return {
    from: table.from,
    to: table.to,
    insert: serializeTableGrid(table, headers, alignments, rows, extraBodyCells),
  }
}

/**
 * Builds a TextChange to delete column `colIdx` (`0..table.colCount - 1`).
 * Returns null if the table only has a single column or `colIdx` is out of range.
 */
export function buildDeleteColumnChange(
  table: ParsedTable,
  colIdx: number,
  cellOverride?: CellOverride
): TextChange | null {
  if (table.colCount <= 1 || colIdx < 0 || colIdx >= table.colCount) return null
  const { headers, alignments, rows, extraBodyCells } = extractGrid(table, cellOverride)
  headers.splice(colIdx, 1)
  alignments.splice(colIdx, 1)
  for (const row of rows) {
    row.splice(colIdx, 1)
  }
  return {
    from: table.from,
    to: table.to,
    insert: serializeTableGrid(table, headers, alignments, rows, extraBodyCells),
  }
}

/**
 * Builds a TextChange to set the alignment of column `colIdx` in the delimiter row.
 */
export function buildSetColumnAlignmentChange(
  table: ParsedTable,
  colIdx: number,
  align: CellAlign
): TextChange | null {
  if (colIdx < 0 || colIdx >= table.colCount) return null
  const current = table.alignments[colIdx] ?? null
  if (current === align) return null

  const nextAlignments = table.alignments.slice(0, table.colCount)
  while (nextAlignments.length < table.colCount) nextAlignments.push(null)
  nextAlignments[colIdx] = align

  const cells = nextAlignments.map(formatDelimiterCell)
  const useOuterPipes =
    table.delimiterRow.hasLeadingPipe ||
    table.delimiterRow.hasTrailingPipe ||
    table.colCount === 1
  const delimLine = useOuterPipes
    ? `${table.delimiterRow.prefix}| ${cells.join(' | ')} |`
    : `${table.delimiterRow.prefix}${cells.join(' | ')}`

  return {
    from: table.delimiterRow.lineFrom,
    to: table.delimiterRow.lineTo,
    insert: delimLine,
  }
}
