import { Annotation } from '@codemirror/state'

export const externalSyncAnnotation = Annotation.define<boolean>()

export interface TextChangeSpec {
  from: number
  to: number
  insert: string
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Normalizes CR/CRLF line endings to LF to match CodeMirror's internal document model.
 */
export function normalizeExternalText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Computes a single minimal replacement span between `current` and `next`
 * so CodeMirror can apply external disk reloads without resetting cursor/scroll
 * on untouched regions, splitting UTF-16 surrogate pairs, or introducing extra
 * blank lines from CRLF/CR inputs.
 */
export function computeMinimalChange(current: string, next: string): TextChangeSpec | null {
  const normCurrent = normalizeExternalText(current)
  const normNext = normalizeExternalText(next)
  if (normCurrent === normNext) return null

  let start = 0
  const minLen = Math.min(normCurrent.length, normNext.length)
  while (start < minLen && normCurrent.charCodeAt(start) === normNext.charCodeAt(start)) {
    start++
  }

  let endCurrent = normCurrent.length
  let endNext = normNext.length
  while (
    endCurrent > start &&
    endNext > start &&
    normCurrent.charCodeAt(endCurrent - 1) === normNext.charCodeAt(endNext - 1)
  ) {
    endCurrent--
    endNext--
  }

  if (start > 0 && isHighSurrogate(normCurrent.charCodeAt(start - 1))) {
    start--
  }
  if (
    (endCurrent < normCurrent.length && isLowSurrogate(normCurrent.charCodeAt(endCurrent))) ||
    (endNext < normNext.length && isLowSurrogate(normNext.charCodeAt(endNext)))
  ) {
    if (endCurrent < normCurrent.length) endCurrent++
    if (endNext < normNext.length) endNext++
  }

  return {
    from: start,
    to: endCurrent,
    insert: normNext.slice(start, endNext),
  }
}
