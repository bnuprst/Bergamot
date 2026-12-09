import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_EXPORT_PREFERENCES,
  EXPORT_FORMATS,
  getDefaultExportPreferences,
  isMobilePlatform,
  parseStoredExportPreferences,
  previewExportFilename,
} from '../src/exportOptions.ts'

test('EXPORT_FORMATS exposes docx, pdf, and LibreOffice odt options', () => {
  const ids = EXPORT_FORMATS.map((f) => f.id)
  assert.deepEqual(ids, ['docx', 'pdf', 'odt'])
  assert.equal(EXPORT_FORMATS[0].extension, '.docx')
  assert.equal(EXPORT_FORMATS[1].extension, '.pdf')
  assert.equal(EXPORT_FORMATS[2].extension, '.odt')
})

test('mobile platforms default to current folder and coerce unsupported dialog destination', () => {
  assert.equal(isMobilePlatform('Mozilla/5.0 (Linux; Android 14)'), true)
  assert.equal(isMobilePlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), true)
  assert.equal(isMobilePlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), false)

  assert.equal(getDefaultExportPreferences(true).destination, 'current')
  assert.equal(getDefaultExportPreferences(false).destination, 'dialog')

  assert.deepEqual(
    parseStoredExportPreferences(JSON.stringify({ format: 'pdf', destination: 'dialog', openAfter: false }), true),
    { format: 'pdf', destination: 'current', openAfter: false }
  )
})

test('parseStoredExportPreferences restores valid values and falls back safely', () => {
  assert.deepEqual(parseStoredExportPreferences(null, false), DEFAULT_EXPORT_PREFERENCES)
  assert.deepEqual(parseStoredExportPreferences('{invalid json', false), DEFAULT_EXPORT_PREFERENCES)

  assert.deepEqual(
    parseStoredExportPreferences(
      JSON.stringify({ format: 'odt', destination: 'current', openAfter: true }),
      false
    ),
    { format: 'odt', destination: 'current', openAfter: true }
  )

  assert.deepEqual(
    parseStoredExportPreferences(
      JSON.stringify({ format: 'unknown', destination: 'nowhere', openAfter: 'yes' }),
      false
    ),
    DEFAULT_EXPORT_PREFERENCES
  )
})

test('previewExportFilename replaces markdown extension with target format extension', () => {
  assert.equal(previewExportFilename('notes.md', 'docx'), 'notes.docx')
  assert.equal(previewExportFilename('folder/quarterly.report.md', 'pdf'), 'quarterly.report.pdf')
  assert.equal(previewExportFilename('README', 'odt'), 'README.odt')
  assert.equal(previewExportFilename('', 'pdf'), 'document.pdf')
})
