import type { ParsedTable } from './tableModel.ts'

const inlineTokenSource =
  '(`+)([^`]+?)\\1|\\[([^\\]]+)\\]\\(([^)\\s]+)\\)|\\*\\*([^*]+)\\*\\*|(?<!\\w)__([^_]+)__(?!\\w)|~~([^~]+)~~|\\*([^*]+)\\*|(?<!\\w)_([^_]+)_(?!\\w)'

const cjkCharRe = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/

export interface TableColumnLayout {
  /** Percentage width (0..100) for each column; sums to 100. */
  percentages: number[]
  /** Minimum readable width in pixels for each column. */
  minColumnWidthsPx: number[]
  /** Minimum total table width in pixels before horizontal scrolling kicks in. */
  minTableWidthPx: number
}

/**
 * Strips inline Markdown syntax (links, bold, italic, strikethrough, inline code)
 * so column width calculations reflect rendered visible text rather than raw markup.
 */
export function stripInlineMarkdown(text: string): string {
  let out = ''
  let lastIndex = 0
  const re = new RegExp(inlineTokenSource, 'g')
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out += text.slice(lastIndex, match.index)
    }

    if (match[2] !== undefined) {
      out += match[2]
    } else if (match[3] !== undefined && match[4] !== undefined) {
      out += match[3]
    } else if (match[5] !== undefined || match[6] !== undefined) {
      out += stripInlineMarkdown(match[5] ?? match[6])
    } else if (match[7] !== undefined) {
      out += stripInlineMarkdown(match[7])
    } else if (match[8] !== undefined || match[9] !== undefined) {
      out += stripInlineMarkdown(match[8] ?? match[9])
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    out += text.slice(lastIndex)
  }

  return out.replace(/\s+/g, ' ').trim()
}

function visualLength(text: string): number {
  let len = 0
  for (const ch of text) {
    len += cjkCharRe.test(ch) ? 1.8 : 1
  }
  return len
}

function longestWordLength(text: string, cap: number): number {
  let max = 0
  for (const word of text.split(/\s+/)) {
    if (!word) continue
    const len = visualLength(word)
    if (len > max) max = len
    if (max >= cap) return cap
  }
  return max
}

const MIN_COL_WIDTH_PX = 56
const MAX_COL_MIN_WIDTH_PX = 170
const REFERENCE_TABLE_WIDTH_PX = 960
const MAX_EFFECTIVE_CHARS = 400

/**
 * Computes balanced, content-proportional column widths for a Markdown table.
 *
 * Uses a sublinear curve over visible text length (blending max and average cell
 * length per column) with water-filling floor preservation so:
 * - Heavy-content columns consistently receive more space than lighter columns.
 * - Long multi-word headers can wrap instead of starving heavy body columns.
 * - No column collapses below a readable minimum width.
 * - Wide multi-column tables scroll horizontally via `minTableWidthPx` rather
 *   than crushing columns into narrow vertical strips.
 */
export function computeTableColumnLayout(
  table: ParsedTable,
  availableWidthPx?: number
): TableColumnLayout {
  const colCount = table.colCount
  if (colCount <= 0) {
    return { percentages: [], minColumnWidthsPx: [], minTableWidthPx: 0 }
  }

  const desiredPx: number[] = []
  const minColumnWidthsPx: number[] = []

  for (let col = 0; col < colCount; col++) {
    const headerVisible = stripInlineMarkdown(table.headers[col]?.text ?? '')
    const headerLen = visualLength(headerVisible)
    // Allow multi-word headers to wrap to ~2 lines so a verbose header on a
    // light column does not steal width from heavy body columns.
    const headerLongestWord = longestWordLength(headerVisible, 16)
    const headerNeed =
      headerLen <= 14
        ? headerLen
        : Math.min(26, Math.max(headerLongestWord, headerLen * 0.55))

    let maxBody = 0
    let bodySum = 0
    let nonEmptyBodyCount = 0

    for (let r = 0; r < table.rows.length; r++) {
      const cellVisible = stripInlineMarkdown(table.rows[r]?.[col]?.text ?? '')
      const len = visualLength(cellVisible)
      if (len > 0) {
        if (len > maxBody) maxBody = len
        bodySum += len
        nonEmptyBodyCount++
      }
    }

    const avgBody = nonEmptyBodyCount > 0 ? bodySum / nonEmptyBodyCount : 0
    const bodyNeed = nonEmptyBodyCount > 0 ? 0.65 * maxBody + 0.35 * avgBody : 0

    const effectiveChars = Math.min(
      MAX_EFFECTIVE_CHARS,
      Math.max(headerNeed, bodyNeed, 3)
    )

    const colDesired = 48 + Math.pow(effectiveChars, 0.72) * 9.5
    const colMin = Math.round(
      Math.min(
        MAX_COL_MIN_WIDTH_PX,
        colDesired,
        Math.max(MIN_COL_WIDTH_PX, colDesired * 0.55)
      )
    )

    desiredPx.push(colDesired)
    minColumnWidthsPx.push(colMin)
  }

  const minTableWidthPx = minColumnWidthsPx.reduce((acc, w) => acc + w, 0)
  const targetWidth =
    typeof availableWidthPx === 'number' && Number.isFinite(availableWidthPx) && availableWidthPx > 0
      ? availableWidthPx
      : REFERENCE_TABLE_WIDTH_PX
  const refWidth = Math.max(minTableWidthPx, targetWidth)
  const totalDesired = desiredPx.reduce((acc, w) => acc + w, 0)

  let finalPx: number[]
  if (totalDesired <= refWidth) {
    const scale = totalDesired > 0 ? refWidth / totalDesired : 1 / colCount
    finalPx = desiredPx.map((w) => w * scale)
  } else {
    const extra = refWidth - minTableWidthPx
    const surpluses = desiredPx.map((w, i) => Math.max(0, w - minColumnWidthsPx[i]))
    const totalSurplus = surpluses.reduce((acc, s) => acc + s, 0)

    if (totalSurplus > 0 && extra > 0) {
      finalPx = minColumnWidthsPx.map(
        (minW, i) => minW + (extra * surpluses[i]) / totalSurplus
      )
    } else {
      finalPx = minColumnWidthsPx.slice()
    }
  }

  const totalFinal = finalPx.reduce((acc, w) => acc + w, 0)
  const percentages = finalPx.map((w) =>
    totalFinal > 0 ? (w / totalFinal) * 100 : 100 / colCount
  )

  return {
    percentages,
    minColumnWidthsPx,
    minTableWidthPx,
  }
}
