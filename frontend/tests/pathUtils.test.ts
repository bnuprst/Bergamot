import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isPathInsideWorkspace,
  pathKey,
  relativeFromWorkspace,
  samePath,
} from '../src/pathUtils.ts'

test('Unix/Linux paths are compared case-sensitively and preserve backslashes', () => {
  assert.equal(samePath('/notes/Work/todo.md', '/notes/Work/todo.md'), true)
  assert.equal(samePath('/notes/Work/todo.md', '/notes/work/todo.md'), false)
  assert.equal(samePath('/notes/a\\b.md', '/notes/a/b.md'), false)
  assert.notEqual(pathKey('/notes/a\\b.md'), pathKey('/notes/a/b.md'))

  assert.equal(isPathInsideWorkspace('/notes/Work', '/notes/Work/todo.md'), true)
  assert.equal(isPathInsideWorkspace('/notes/Work', '/notes/work/todo.md'), false)

  assert.equal(relativeFromWorkspace('/notes/Work', '/notes/Work/sub/a.md'), 'sub/a.md')
  assert.equal(relativeFromWorkspace('/notes/Work', '/notes/work/sub/a.md'), 'a.md')
})

test('Windows drive and UNC paths are compared case-insensitively', () => {
  assert.equal(samePath('D:/Notes/Work/todo.md', 'd:\\notes\\work\\todo.md'), true)
  assert.equal(samePath('//Server/Share/Note.md', '\\\\server\\share\\note.md'), true)

  assert.equal(isPathInsideWorkspace('D:/Notes/Work', 'd:/notes/work/sub/a.md'), true)
  assert.equal(relativeFromWorkspace('D:/Notes/Work', 'd:/notes/work/sub/a.md'), 'sub/a.md')
})
