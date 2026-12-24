import { markdownLanguage } from '@codemirror/lang-markdown'
import type { SyntaxNode, Tree } from '@lezer/common'
import {
  escapeTableCell,
  parseMarkdownTable,
  type CellAlign,
  type ParsedCell,
  type ParsedTable,
} from './tableModel.ts'

export interface LinearSelection {
  kind: 'linear'
  from: number
  to: number
}

export interface TableRectSelection {
  kind: 'table-rect'
  tableFrom: number
  tableTo: number
  startRow: number
  endRow: number
  startCol: number
  endCol: number
}

export type CopySelection = LinearSelection | TableRectSelection

export interface PendingCellSnapshot {
  tableFrom: number
  rowIdx: number
  colIdx: number
  text: string
}

export interface ClipboardPayload {
  html: string
  plain: string
  markdown: string
}

export interface SerializeCopyInput {
  doc: string
  selection: CopySelection
  pendingCell?: PendingCellSnapshot | null
  tree?: Tree
}

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

export function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (SAFE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return trimmed
    }
    return null
  } catch {
    // Reject scheme-like strings such as javascript:alert(1) or data:text/html,...
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
      return null
    }
    return trimmed
  }
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function unescapeMarkdownBackslashes(text: string): string {
  return text.replace(/\\([\\`*{}\[\]()#+\-.!_|~>])/g, '$1')
}

interface InlineRenderResult {
  html: string
  plain: string
}

/**
 * Renders inline Markdown within `doc.slice(node.from, node.to)` clipped to `[clipFrom, clipTo]`.
 * Retains enclosing formatting (strong, em, del, code, safe links) even when selection
 * starts or ends inside the formatted span.
 */
function renderInlineNodes(
  doc: string,
  parent: SyntaxNode,
  clipFrom: number,
  clipTo: number
): InlineRenderResult {
  if (clipTo <= clipFrom) return { html: '', plain: '' }

  let html = ''
  let plain = ''
  let cursor = Math.max(parent.from, clipFrom)
  const limit = Math.min(parent.to, clipTo)

  const appendLiteral = (from: number, to: number) => {
    if (to <= from) return
    const slice = doc.slice(from, to)
    html += escapeHtml(slice)
    plain += slice
  }

  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= cursor) continue
    if (child.from >= limit) break

    if (child.from > cursor) {
      appendLiteral(cursor, Math.min(child.from, limit))
    }

    const subFrom = Math.max(child.from, cursor)
    const subTo = Math.min(child.to, limit)

    switch (child.name) {
      case 'EmphasisMark':
      case 'StrikethroughMark':
      case 'CodeMark':
      case 'LinkMark':
      case 'HeaderMark':
      case 'QuoteMark':
      case 'ListMark':
      case 'URL':
      case 'LinkTitle':
        // Skip pure syntax markers
        break

      case 'Escape': {
        const raw = doc.slice(subFrom, subTo)
        const unescaped = raw.length === 2 && raw[0] === '\\' ? raw[1] : raw
        html += escapeHtml(unescaped)
        plain += unescaped
        break
      }

      case 'HardBreak': {
        html += '<br>'
        plain += '\n'
        break
      }

      case 'StrongEmphasis': {
        const inner = renderInlineNodes(doc, child, subFrom, subTo)
        if (inner.html) {
          html += `<strong>${inner.html}</strong>`
          plain += inner.plain
        }
        break
      }

      case 'Emphasis': {
        const inner = renderInlineNodes(doc, child, subFrom, subTo)
        if (inner.html) {
          html += `<em>${inner.html}</em>`
          plain += inner.plain
        }
        break
      }

      case 'Strikethrough': {
        const inner = renderInlineNodes(doc, child, subFrom, subTo)
        if (inner.html) {
          html += `<del>${inner.html}</del>`
          plain += inner.plain
        }
        break
      }

      case 'InlineCode': {
        const inner = renderInlineCodeContent(doc, child, subFrom, subTo)
        if (inner) {
          html += `<code>${escapeHtml(inner)}</code>`
          plain += inner
        }
        break
      }

      case 'Link': {
        const rendered = renderLinkNode(doc, child, subFrom, subTo)
        html += rendered.html
        plain += rendered.plain
        break
      }

      case 'Autolink': {
        const urlNode = child.getChild('URL')
        if (urlNode) {
          const rawUrl = doc.slice(urlNode.from, urlNode.to)
          const visible = doc.slice(
            Math.max(urlNode.from, subFrom),
            Math.min(urlNode.to, subTo)
          )
          if (visible) {
            const safe = sanitizeHref(rawUrl)
            html += safe
              ? `<a href="${escapeHtml(safe)}">${escapeHtml(visible)}</a>`
              : escapeHtml(visible)
            plain += visible
          }
        }
        break
      }

      case 'Image': {
        const alt = extractLinkLabelText(doc, child, subFrom, subTo)
        if (alt) {
          html += escapeHtml(alt)
          plain += alt
        }
        break
      }

      case 'HTMLTag': {
        // Never emit executable or raw HTML markup; escape as literal text
        const raw = doc.slice(subFrom, subTo)
        html += escapeHtml(raw)
        plain += raw
        break
      }

      case 'Task': {
        const marker = child.getChild('TaskMarker')
        if (marker && marker.to > subFrom && marker.from < subTo) {
          const checked = /\[[xX]\]/.test(doc.slice(marker.from, marker.to))
          html += checked ? '☑ ' : '☐ '
          plain += checked ? '[x] ' : '[ ] '
        }
        break
      }

      default: {
        if (child.firstChild) {
          const inner = renderInlineNodes(doc, child, subFrom, subTo)
          html += inner.html
          plain += inner.plain
        } else {
          appendLiteral(subFrom, subTo)
        }
        break
      }
    }

    cursor = Math.max(cursor, subTo)
  }

  if (cursor < limit) {
    appendLiteral(cursor, limit)
  }

  return { html, plain }
}

function renderInlineCodeContent(
  doc: string,
  codeNode: SyntaxNode,
  clipFrom: number,
  clipTo: number
): string {
  const marks = codeNode.getChildren('CodeMark')
  const contentFrom = marks.length >= 1 ? marks[0].to : codeNode.from
  const contentTo = marks.length >= 2 ? marks[marks.length - 1].from : codeNode.to
  const from = Math.max(contentFrom, clipFrom)
  const to = Math.min(contentTo, clipTo)
  if (to <= from) return ''
  return doc.slice(from, to)
}

function extractLinkLabelRange(linkNode: SyntaxNode): { from: number; to: number } | null {
  const marks = linkNode.getChildren('LinkMark')
  if (marks.length < 2) return null
  return { from: marks[0].to, to: marks[1].from }
}

function extractLinkLabelText(
  doc: string,
  linkNode: SyntaxNode,
  clipFrom: number,
  clipTo: number
): string {
  const range = extractLinkLabelRange(linkNode)
  if (!range) return ''
  const from = Math.max(range.from, clipFrom)
  const to = Math.min(range.to, clipTo)
  if (to <= from) return ''
  return doc.slice(from, to)
}

function renderLinkNode(
  doc: string,
  linkNode: SyntaxNode,
  clipFrom: number,
  clipTo: number
): InlineRenderResult {
  const labelRange = extractLinkLabelRange(linkNode)
  if (!labelRange) return { html: '', plain: '' }

  const from = Math.max(labelRange.from, clipFrom)
  const to = Math.min(labelRange.to, clipTo)
  if (to <= from) return { html: '', plain: '' }

  const inner = renderInlineNodes(doc, linkNode, from, to)
  if (!inner.html) return { html: '', plain: '' }

  const urlNode = linkNode.getChild('URL')
  const rawUrl = urlNode ? doc.slice(urlNode.from, urlNode.to) : ''
  const safe = sanitizeHref(rawUrl)

  return {
    html: safe ? `<a href="${escapeHtml(safe)}">${inner.html}</a>` : inner.html,
    plain: inner.plain,
  }
}

/**
 * Renders standalone inline Markdown (such as a table cell's text), optionally clipped
 * to a character slice `[sliceFrom, sliceTo]` within `text`.
 */
export function renderInlineMarkdownFragment(
  text: string,
  sliceFrom = 0,
  sliceTo = text.length
): InlineRenderResult {
  const from = Math.max(0, Math.min(text.length, sliceFrom))
  const to = Math.max(from, Math.min(text.length, sliceTo))
  if (to <= from) return { html: '', plain: '' }

  const tree = markdownLanguage.parser.parse(text)
  const top = tree.topNode
  // Usually top -> Paragraph -> inline children
  const para = top.getChild('Paragraph')
  if (para) {
    return renderInlineNodes(text, para, from, to)
  }
  return renderInlineNodes(text, top, from, to)
}

function getEffectiveCellText(
  table: ParsedTable,
  rowIdx: number,
  colIdx: number,
  pendingCell?: PendingCellSnapshot | null
): string {
  if (
    pendingCell &&
    pendingCell.tableFrom === table.from &&
    pendingCell.rowIdx === rowIdx &&
    pendingCell.colIdx === colIdx
  ) {
    return pendingCell.text.replace(/\r?\n/g, ' ').trim()
  }
  const row = rowIdx === 0 ? table.headers : table.rows[rowIdx - 1]
  return row?.[colIdx]?.text ?? ''
}

function alignAttr(align: CellAlign | undefined): string {
  if (align === 'left' || align === 'center' || align === 'right') {
    return ` style="text-align:${align}"`
  }
  return ''
}

function delimiterForAlign(align: CellAlign | undefined): string {
  if (align === 'center') return ':---:'
  if (align === 'right') return '---:'
  if (align === 'left') return ':---'
  return '---'
}

function sanitizeTsvCell(plain: string): string {
  return plain.replace(/[\t\r\n]+/g, ' ').trim()
}

interface TableFragmentRow {
  isHeader: boolean
  cells: Array<{
    html: string
    plain: string
    markdown: string
    align: CellAlign
  }>
}

function buildTablePayload(rows: TableFragmentRow[]): ClipboardPayload {
  if (rows.length === 0) {
    return { html: '', plain: '', markdown: '' }
  }

  const headerRows = rows.filter((r) => r.isHeader)
  const bodyRows = rows.filter((r) => !r.isHeader)

  let html = '<table>'
  if (headerRows.length > 0) {
    html += '<thead>'
    for (const r of headerRows) {
      html += '<tr>'
      for (const c of r.cells) {
        html += `<th${alignAttr(c.align)}>${c.html}</th>`
      }
      html += '</tr>'
    }
    html += '</thead>'
  }
  if (bodyRows.length > 0) {
    html += '<tbody>'
    for (const r of bodyRows) {
      html += '<tr>'
      for (const c of r.cells) {
        html += `<td${alignAttr(c.align)}>${c.html}</td>`
      }
      html += '</tr>'
    }
    html += '</tbody>'
  }
  html += '</table>'

  const plain = rows
    .map((r) => r.cells.map((c) => sanitizeTsvCell(c.plain)).join('\t'))
    .join('\n')

  const mdLines: string[] = []
  if (headerRows.length > 0) {
    const h = headerRows[0]
    mdLines.push(`| ${h.cells.map((c) => escapeTableCell(c.markdown)).join(' | ')} |`)
    mdLines.push(`| ${h.cells.map((c) => delimiterForAlign(c.align)).join(' | ')} |`)
  }
  for (const r of bodyRows) {
    mdLines.push(`| ${r.cells.map((c) => escapeTableCell(c.markdown)).join(' | ')} |`)
  }

  return {
    html,
    plain,
    markdown: mdLines.join('\n'),
  }
}

export function serializeTableRect(
  table: ParsedTable,
  startRow: number,
  endRow: number,
  startCol: number,
  endCol: number,
  pendingCell?: PendingCellSnapshot | null
): ClipboardPayload {
  const totalRows = 1 + table.rows.length
  const r0 = Math.max(0, Math.min(totalRows - 1, Math.min(startRow, endRow)))
  const r1 = Math.max(0, Math.min(totalRows - 1, Math.max(startRow, endRow)))
  const c0 = Math.max(0, Math.min(table.colCount - 1, Math.min(startCol, endCol)))
  const c1 = Math.max(0, Math.min(table.colCount - 1, Math.max(startCol, endCol)))

  const fragRows: TableFragmentRow[] = []
  for (let r = r0; r <= r1; r++) {
    const cells: TableFragmentRow['cells'] = []
    for (let c = c0; c <= c1; c++) {
      const text = getEffectiveCellText(table, r, c, pendingCell)
      const rendered = renderInlineMarkdownFragment(text)
      cells.push({
        html: rendered.html,
        plain: rendered.plain,
        markdown: text,
        align: table.alignments[c] ?? null,
      })
    }
    fragRows.push({ isHeader: r === 0, cells })
  }

  return buildTablePayload(fragRows)
}

function clipCellForLinearSelection(
  doc: string,
  table: ParsedTable,
  cell: ParsedCell,
  rowIdx: number,
  colIdx: number,
  selFrom: number,
  selTo: number,
  pendingCell?: PendingCellSnapshot | null
): { html: string; plain: string; markdown: string } | null {
  const hasPending =
    pendingCell &&
    pendingCell.tableFrom === table.from &&
    pendingCell.rowIdx === rowIdx &&
    pendingCell.colIdx === colIdx

  const fullText = getEffectiveCellText(table, rowIdx, colIdx, pendingCell)

  if (cell.synthetic) {
    // Include synthetic cells if the row itself is within selection
    const rowMeta = rowIdx === 0 ? table.headerRow : table.bodyRows[rowIdx - 1]
    if (!rowMeta || selTo <= rowMeta.lineFrom || selFrom >= rowMeta.lineTo) return null
    const rendered = renderInlineMarkdownFragment(fullText)
    return { html: rendered.html, plain: rendered.plain, markdown: fullText }
  }

  if (selTo <= cell.rawFrom || selFrom >= cell.rawTo) {
    return null
  }

  // If the entire cell is covered (or pending edit replaced raw offsets), render whole cell
  if (hasPending || (selFrom <= cell.rawFrom && selTo >= cell.rawTo)) {
    const rendered = renderInlineMarkdownFragment(fullText)
    return { html: rendered.html, plain: rendered.plain, markdown: fullText }
  }

  // Compute clipped offsets inside the trimmed/unescaped cell text
  const rawSlice = doc.slice(cell.rawFrom, cell.rawTo)
  const leadingWs = rawSlice.length - rawSlice.trimStart().length
  const trimmedStart = cell.rawFrom + leadingWs
  const trimmedEnd = cell.rawTo - (rawSlice.length - rawSlice.trimEnd().length)

  const clipStart = Math.max(trimmedStart, selFrom)
  const clipEnd = Math.min(trimmedEnd, selTo)
  if (clipEnd <= clipStart) {
    return { html: '', plain: '', markdown: '' }
  }

  // Map raw offset to unescaped cell text offset (accounting for escaped pipes)
  const rawTrimmed = doc.slice(trimmedStart, trimmedEnd)
  const relStart = clipStart - trimmedStart
  const relEnd = clipEnd - trimmedStart
  const mapRawToText = (rawIdx: number): number => {
    const prefix = rawTrimmed.slice(0, rawIdx)
    return prefix.replace(/(\\+)\|/g, (_m, slashes: string) => {
      return '\\'.repeat(Math.floor((slashes.length - 1) / 2)) + '|'
    }).length
  }

  const textFrom = mapRawToText(relStart)
  const textTo = mapRawToText(relEnd)
  const rendered = renderInlineMarkdownFragment(fullText, textFrom, textTo)
  return {
    html: rendered.html,
    plain: rendered.plain,
    markdown: fullText.slice(textFrom, textTo),
  }
}

function serializeTableLinearIntersection(
  doc: string,
  tableNode: SyntaxNode,
  selFrom: number,
  selTo: number,
  pendingCell?: PendingCellSnapshot | null
): ClipboardPayload | null {
  const source = doc.slice(tableNode.from, tableNode.to)
  const parsed = parseMarkdownTable(source, tableNode.from)
  if (!parsed) return null

  const fragRows: TableFragmentRow[] = []

  // Header row (rowIdx = 0)
  if (selTo > parsed.headerRow.lineFrom && selFrom < parsed.headerRow.lineTo) {
    const cells: TableFragmentRow['cells'] = []
    for (let c = 0; c < parsed.colCount; c++) {
      const cell = parsed.headers[c]
      if (!cell) continue
      const clipped = clipCellForLinearSelection(doc, parsed, cell, 0, c, selFrom, selTo, pendingCell)
      if (clipped) {
        cells.push({ ...clipped, align: parsed.alignments[c] ?? null })
      }
    }
    if (cells.length > 0) {
      fragRows.push({ isHeader: true, cells })
    }
  }

  // Body rows (rowIdx = 1..N)
  for (let i = 0; i < parsed.bodyRows.length; i++) {
    const rowMeta = parsed.bodyRows[i]
    if (selTo <= rowMeta.lineFrom || selFrom >= rowMeta.lineTo) continue
    const rowCells = parsed.rows[i] ?? []
    const cells: TableFragmentRow['cells'] = []
    for (let c = 0; c < parsed.colCount; c++) {
      const cell = rowCells[c]
      if (!cell) continue
      const clipped = clipCellForLinearSelection(doc, parsed, cell, i + 1, c, selFrom, selTo, pendingCell)
      if (clipped) {
        cells.push({ ...clipped, align: parsed.alignments[c] ?? null })
      }
    }
    if (cells.length > 0) {
      fragRows.push({ isHeader: false, cells })
    }
  }

  if (fragRows.length === 0) return null
  return buildTablePayload(fragRows)
}

interface RenderedBlock {
  html: string
  plain: string
  markdown: string
  isTable?: boolean
}

function renderBlockNode(
  doc: string,
  node: SyntaxNode,
  selFrom: number,
  selTo: number,
  pendingCell?: PendingCellSnapshot | null
): RenderedBlock | null {
  if (node.to <= selFrom || node.from >= selTo) return null

  const clipFrom = Math.max(node.from, selFrom)
  const clipTo = Math.min(node.to, selTo)

  if (/^ATXHeading[1-6]$/.test(node.name)) {
    const level = Number(node.name.slice(-1))
    const mark = node.getChild('HeaderMark')
    let contentStart = mark ? mark.to : node.from
    while (contentStart < node.to && (doc[contentStart] === ' ' || doc[contentStart] === '\t')) {
      contentStart++
    }
    const from = Math.max(contentStart, clipFrom)
    const to = Math.min(node.to, clipTo)
    const rendered = renderInlineNodes(doc, node, from, to)
    if (!rendered.html && !rendered.plain) return null
    return {
      html: `<h${level}>${rendered.html}</h${level}>`,
      plain: rendered.plain,
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'SetextHeading1' || node.name === 'SetextHeading2') {
    const level = node.name.endsWith('1') ? 1 : 2
    const mark = node.getChild('HeaderMark')
    const contentEnd = mark ? mark.from : node.to
    const from = Math.max(node.from, clipFrom)
    const to = Math.min(contentEnd, clipTo)
    const rendered = renderInlineNodes(doc, node, from, to)
    if (!rendered.html && !rendered.plain) return null
    return {
      html: `<h${level}>${rendered.html}</h${level}>`,
      plain: rendered.plain.trimEnd(),
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'Paragraph') {
    const rendered = renderInlineNodes(doc, node, clipFrom, clipTo)
    if (!rendered.html && !rendered.plain) return null
    return {
      html: `<p>${rendered.html}</p>`,
      plain: rendered.plain,
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
    const codeText = node.getChild('CodeText')
    const contentFrom = codeText ? codeText.from : node.from
    const contentTo = codeText ? codeText.to : node.to
    const from = Math.max(contentFrom, clipFrom)
    const to = Math.min(contentTo, clipTo)
    if (to <= from) return null
    const text = doc.slice(from, to)
    return {
      html: `<pre><code>${escapeHtml(text)}</code></pre>`,
      plain: text,
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'HorizontalRule') {
    return {
      html: '<hr>',
      plain: '---',
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'Blockquote') {
    const innerBlocks: RenderedBlock[] = []
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'QuoteMark') continue
      const b = renderBlockNode(doc, child, selFrom, selTo, pendingCell)
      if (b) innerBlocks.push(b)
    }
    if (innerBlocks.length === 0) return null
    return {
      html: `<blockquote>${innerBlocks.map((b) => b.html).join('')}</blockquote>`,
      plain: innerBlocks
        .map((b) =>
          b.plain
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n')
        )
        .join('\n>\n'),
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'BulletList' || node.name === 'OrderedList') {
    const ordered = node.name === 'OrderedList'
    const tag = ordered ? 'ol' : 'ul'
    const items: Array<{ html: string; plain: string }> = []
    let itemNumber = 1

    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name !== 'ListItem') continue
      if (child.to <= selFrom || child.from >= selTo) continue

      if (ordered && items.length === 0) {
        const mark = child.getChild('ListMark')
        if (mark) {
          const parsedNum = parseInt(doc.slice(mark.from, mark.to), 10)
          if (Number.isFinite(parsedNum) && parsedNum > 0) {
            itemNumber = parsedNum
          }
        }
      }

      const itemBlocks: RenderedBlock[] = []
      for (let sub = child.firstChild; sub; sub = sub.nextSibling) {
        if (sub.name === 'ListMark') continue
        const b = renderBlockNode(doc, sub, selFrom, selTo, pendingCell)
        if (b) itemBlocks.push(b)
      }
      if (itemBlocks.length === 0) continue

      const itemHtml =
        itemBlocks.length === 1 && itemBlocks[0].html.startsWith('<p>') && itemBlocks[0].html.endsWith('</p>')
          ? itemBlocks[0].html.slice(3, -4)
          : itemBlocks.map((b) => b.html).join('')

      const prefix = ordered ? `${itemNumber}. ` : '- '
      const itemPlain = itemBlocks
        .map((b, idx) => (idx === 0 ? `${prefix}${b.plain}` : b.plain))
        .join('\n')

      items.push({ html: `<li>${itemHtml}</li>`, plain: itemPlain })
      itemNumber++
    }

    if (items.length === 0) return null
    return {
      html: `<${tag}>${items.map((i) => i.html).join('')}</${tag}>`,
      plain: items.map((i) => i.plain).join('\n'),
      markdown: doc.slice(clipFrom, clipTo),
    }
  }

  if (node.name === 'Table') {
    const payload = serializeTableLinearIntersection(doc, node, selFrom, selTo, pendingCell)
    if (!payload) return null
    return {
      html: payload.html,
      plain: payload.plain,
      markdown: payload.markdown,
      isTable: true,
    }
  }

  if (node.name === 'HTMLBlock') {
    const raw = doc.slice(clipFrom, clipTo)
    if (!raw.trim()) return null
    return {
      html: `<p>${escapeHtml(raw)}</p>`,
      plain: raw,
      markdown: raw,
    }
  }

  // Fallback for unknown container nodes
  if (node.firstChild) {
    const children: RenderedBlock[] = []
    for (let child: SyntaxNode | null = node.firstChild; child; child = child.nextSibling) {
      const b = renderBlockNode(doc, child, selFrom, selTo, pendingCell)
      if (b) children.push(b)
    }
    if (children.length > 0) {
      return {
        html: children.map((c) => c.html).join(''),
        plain: children.map((c) => c.plain).join('\n\n'),
        markdown: doc.slice(clipFrom, clipTo),
      }
    }
  }

  const raw = unescapeMarkdownBackslashes(doc.slice(clipFrom, clipTo))
  if (!raw) return null
  return {
    html: `<p>${escapeHtml(raw)}</p>`,
    plain: raw,
    markdown: doc.slice(clipFrom, clipTo),
  }
}

/**
 * Serializes a document selection (either an explicit rectangular table selection
 * or an arbitrary linear selection spanning paragraphs, lists, quotes, code, and tables)
 * into `text/html`, `text/plain`, and `markdown`.
 */
export function serializeCopySelection(input: SerializeCopyInput): ClipboardPayload | null {
  const { doc, selection, pendingCell } = input

  if (selection.kind === 'table-rect') {
    const source = doc.slice(selection.tableFrom, selection.tableTo)
    const parsed = parseMarkdownTable(source, selection.tableFrom)
    if (!parsed) return null
    return serializeTableRect(
      parsed,
      selection.startRow,
      selection.endRow,
      selection.startCol,
      selection.endCol,
      pendingCell
    )
  }

  const from = Math.max(0, Math.min(doc.length, Math.min(selection.from, selection.to)))
  const to = Math.max(0, Math.min(doc.length, Math.max(selection.from, selection.to)))
  if (to <= from) return null

  const tree =
    input.tree && input.tree.length >= to
      ? input.tree
      : markdownLanguage.parser.parse(doc)
  const blocks: RenderedBlock[] = []

  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.to <= from) continue
    if (child.from >= to) break
    const rendered = renderBlockNode(doc, child, from, to, pendingCell)
    if (rendered) {
      blocks.push(rendered)
    }
  }

  if (blocks.length === 0) {
    const raw = doc.slice(from, to)
    if (!raw) return null
    return {
      html: escapeHtml(raw),
      plain: raw,
      markdown: raw,
    }
  }

  // Single inline selection within one paragraph: avoid wrapping in <p> if partial inline
  if (blocks.length === 1 && blocks[0].isTable) {
    return {
      html: blocks[0].html,
      plain: blocks[0].plain,
      markdown: blocks[0].markdown,
    }
  }

  return {
    html: blocks.map((b) => b.html).join('\n'),
    plain: blocks.map((b) => b.plain).join('\n\n'),
    markdown: blocks.map((b) => b.markdown).join('\n\n'),
  }
}

export interface ClipboardWriteResult {
  ok: boolean
  plainFallback: boolean
}

/**
 * Builds a mapping from each rendered plain-text character index in `cellText`
 * to its starting character offset in `cellText`, skipping Markdown inline delimiters.
 */
function buildRenderedToCellTextOffsets(cellText: string): number[] {
  const offsets: number[] = []
  const tree = markdownLanguage.parser.parse(cellText)
  const top = tree.topNode
  const root = top.getChild('Paragraph') ?? top

  const walk = (parent: SyntaxNode, from: number, to: number) => {
    let cursor = Math.max(parent.from, from)
    const limit = Math.min(parent.to, to)

    const pushLiteral = (start: number, end: number) => {
      for (let i = start; i < end; i++) {
        offsets.push(i)
      }
    }

    for (let child: SyntaxNode | null = parent.firstChild; child; child = child.nextSibling) {
      if (child.to <= cursor) continue
      if (child.from >= limit) break

      if (child.from > cursor) {
        pushLiteral(cursor, Math.min(child.from, limit))
      }

      const subFrom = Math.max(child.from, cursor)
      const subTo = Math.min(child.to, limit)

      switch (child.name) {
        case 'EmphasisMark':
        case 'StrikethroughMark':
        case 'CodeMark':
        case 'LinkMark':
        case 'HeaderMark':
        case 'QuoteMark':
        case 'ListMark':
        case 'URL':
        case 'LinkTitle':
          break

        case 'Escape': {
          const raw = cellText.slice(subFrom, subTo)
          if (raw.length === 2 && raw[0] === '\\') {
            offsets.push(subFrom + 1)
          } else {
            pushLiteral(subFrom, subTo)
          }
          break
        }

        case 'InlineCode': {
          const marks = child.getChildren('CodeMark')
          const cFrom = Math.max(marks.length >= 1 ? marks[0].to : child.from, subFrom)
          const cTo = Math.min(marks.length >= 2 ? marks[marks.length - 1].from : child.to, subTo)
          pushLiteral(cFrom, cTo)
          break
        }

        case 'Link': {
          const labelRange = extractLinkLabelRange(child)
          if (labelRange) {
            walk(child, Math.max(labelRange.from, subFrom), Math.min(labelRange.to, subTo))
          }
          break
        }

        case 'Autolink': {
          const urlNode = child.getChild('URL')
          if (urlNode) {
            pushLiteral(Math.max(urlNode.from, subFrom), Math.min(urlNode.to, subTo))
          }
          break
        }

        case 'HTMLTag': {
          pushLiteral(subFrom, subTo)
          break
        }

        default: {
          if (child.firstChild) {
            walk(child, subFrom, subTo)
          } else {
            pushLiteral(subFrom, subTo)
          }
          break
        }
      }

      cursor = Math.max(cursor, subTo)
    }

    if (cursor < limit) {
      pushLiteral(cursor, limit)
    }
  }

  walk(root, 0, cellText.length)
  return offsets
}

/**
 * Maps a character offset within the unescaped `cell.text` back to an offset
 * inside the raw trimmed cell slice (accounting for escaped pipes `\|`).
 */
function mapCellTextOffsetToRawTrimmed(rawTrimmed: string, cellTextOffset: number): number {
  if (cellTextOffset <= 0) return 0
  let rawIdx = 0
  let textIdx = 0
  const re = /(\\+)\|/g
  let match: RegExpExecArray | null

  while ((match = re.exec(rawTrimmed)) !== null) {
    const plainChunkLen = match.index - rawIdx
    if (textIdx + plainChunkLen >= cellTextOffset) {
      return rawIdx + (cellTextOffset - textIdx)
    }
    textIdx += plainChunkLen
    rawIdx = match.index

    const slashes = match[1].length
    const unescapedSlashes = Math.floor((slashes - 1) / 2)
    const unescapedLen = unescapedSlashes + 1 // backslashes + '|'

    if (textIdx + unescapedLen >= cellTextOffset) {
      // Target falls inside this escaped pipe sequence
      const within = cellTextOffset - textIdx
      if (within >= unescapedLen) {
        return match.index + match[0].length
      }
      return match.index + Math.min(match[0].length, within * 2)
    }

    textIdx += unescapedLen
    rawIdx = match.index + match[0].length
  }

  return Math.min(rawTrimmed.length, rawIdx + (cellTextOffset - textIdx))
}

/**
 * Maps a rendered plain-text character offset (0..renderedLength) inside a table cell
 * to the exact document offset inside `[cell.rawFrom, cell.rawTo]`.
 */
export function mapRenderedCellOffsetToDocPos(
  doc: string,
  cell: ParsedCell,
  renderedOffset: number
): number {
  if (cell.synthetic) {
    return cell.rawFrom
  }
  const rawSlice = doc.slice(cell.rawFrom, cell.rawTo)
  const leadingWs = rawSlice.length - rawSlice.trimStart().length
  const trailingWs = rawSlice.length - rawSlice.trimEnd().length
  const trimmedStart = cell.rawFrom + leadingWs
  const trimmedEnd = Math.max(trimmedStart, cell.rawTo - trailingWs)
  const rawTrimmed = doc.slice(trimmedStart, trimmedEnd)

  if (renderedOffset <= 0 || rawTrimmed.length === 0) {
    return trimmedStart
  }

  const charOffsets = buildRenderedToCellTextOffsets(cell.text)
  if (renderedOffset >= charOffsets.length) {
    return trimmedEnd
  }

  const cellTextOffset = charOffsets[renderedOffset]
  const rawOffset = mapCellTextOffsetToRawTrimmed(rawTrimmed, cellTextOffset)
  return Math.max(cell.rawFrom, Math.min(cell.rawTo, trimmedStart + rawOffset))
}

/**
 * Writes a ClipboardPayload to a synchronous ClipboardEvent if provided,
 * otherwise uses the Async Clipboard API with graceful plain-text fallback.
 */
export async function writeClipboardPayload(
  payload: ClipboardPayload,
  mode: 'formatted' | 'markdown' = 'formatted',
  clipboardEvent?: ClipboardEvent | null
): Promise<ClipboardWriteResult> {
  if (clipboardEvent?.clipboardData) {
    clipboardEvent.preventDefault()
    if (mode === 'markdown') {
      clipboardEvent.clipboardData.setData('text/plain', payload.markdown)
    } else {
      clipboardEvent.clipboardData.setData('text/html', payload.html)
      clipboardEvent.clipboardData.setData('text/plain', payload.plain)
    }
    return { ok: true, plainFallback: false }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    if (mode === 'markdown') {
      try {
        await navigator.clipboard.writeText(payload.markdown)
        return { ok: true, plainFallback: false }
      } catch {
        // fall through
      }
    } else if (
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator.clipboard.write === 'function'
    ) {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([payload.html], { type: 'text/html' }),
          'text/plain': new Blob([payload.plain], { type: 'text/plain' }),
        })
        await navigator.clipboard.write([item])
        return { ok: true, plainFallback: false }
      } catch {
        // Fall back to plain text if rich clipboard is unavailable
      }
    }

    if (typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(
          mode === 'markdown' ? payload.markdown : payload.plain
        )
        return { ok: true, plainFallback: mode === 'formatted' }
      } catch {
        return { ok: false, plainFallback: false }
      }
    }
  }

  return { ok: false, plainFallback: false }
}
