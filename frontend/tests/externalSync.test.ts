import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { computeMinimalChange, externalSyncAnnotation } from '../src/editor/externalSync.ts'

function applyChange(doc: string, change: { from: number; to: number; insert: string } | null): string {
  if (!change) return doc
  return doc.slice(0, change.from) + change.insert + doc.slice(change.to)
}

test('computeMinimalChange returns null for identical content', () => {
  assert.equal(computeMinimalChange('hello\nworld', 'hello\nworld'), null)
})

test('computeMinimalChange isolates minimal middle edit', () => {
  const before = '# Title\n\nFirst paragraph.\n\nLast paragraph.'
  const after = '# Title\n\nUpdated paragraph.\n\nLast paragraph.'
  const change = computeMinimalChange(before, after)
  assert.deepEqual(change, {
    from: 9,
    to: 14,
    insert: 'Updated',
  })
  assert.equal(applyChange(before, change), after)
})

test('computeMinimalChange handles pure insertion and pure deletion', () => {
  const ins = computeMinimalChange('abc', 'abXYc')
  assert.deepEqual(ins, { from: 2, to: 2, insert: 'XY' })
  assert.equal(applyChange('abc', ins), 'abXYc')

  const del = computeMinimalChange('abXYc', 'abc')
  assert.deepEqual(del, { from: 2, to: 4, insert: '' })
  assert.equal(applyChange('abXYc', del), 'abc')
})

test('computeMinimalChange never splits UTF-16 surrogate pairs', () => {
  // 😀 (U+1F600) and 😁 (U+1F601) share the same high surrogate 0xD83D
  const before = 'hi 😀!'
  const after = 'hi 😁!'
  const change = computeMinimalChange(before, after)
  assert.deepEqual(change, { from: 3, to: 5, insert: '😁' })
  assert.equal(applyChange(before, change), after)
})

test('reloading CRLF disk content over CodeMirror LF state never inserts extra blank lines', () => {
  const initialState = EditorState.create({ doc: 'a\r\nb' })
  assert.equal(initialState.doc.toString(), 'a\nb')

  const incomingDisk = 'A\r\nb'
  const normalizedNext = initialState.toText(incomingDisk).toString()
  const change = computeMinimalChange(initialState.doc.toString(), normalizedNext)
  assert.deepEqual(change, { from: 0, to: 1, insert: 'A' })

  const nextState = initialState.update({
    changes: change!,
    annotations: externalSyncAnnotation.of(true),
  }).state
  assert.equal(nextState.doc.toString(), 'A\nb')

  // Direct call with unnormalized CRLF also normalizes cleanly
  assert.deepEqual(computeMinimalChange('a\nb', 'A\r\nb'), { from: 0, to: 1, insert: 'A' })
  assert.equal(computeMinimalChange('a\nb', 'a\r\nb'), null)
})
