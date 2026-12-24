import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CATALOGS,
  LANGUAGE_OPTIONS,
  getCodeMirrorPhrases,
  translate,
  translateBackendError,
  translatePlural,
  type MessageKey,
} from '../src/i18n/index.ts'
import type { LanguageCode } from '../src/settings.ts'

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{[a-zA-Z0-9_]+\}/g) ?? []
  return [...new Set(matches)].sort()
}

test('all language catalogs have exact key and placeholder parity with English', () => {
  const enKeys = Object.keys(CATALOGS.en).sort() as MessageKey[]
  assert.ok(enKeys.length > 50, 'expected substantial English catalog')

  for (const lang of ['uk', 'pl'] as const) {
    const catalog = CATALOGS[lang]
    const keys = Object.keys(catalog).sort() as MessageKey[]
    assert.deepEqual(keys, enKeys, `key mismatch for locale ${lang}`)

    for (const key of enKeys) {
      const value = catalog[key]
      assert.equal(typeof value, 'string', `${lang}.${key} must be a string`)
      assert.ok(value.trim().length > 0, `${lang}.${key} must be non-empty`)
      assert.deepEqual(
        extractPlaceholders(value),
        extractPlaceholders(CATALOGS.en[key]),
        `placeholder mismatch for ${lang}.${key}`
      )
    }
  }
})

test('LANGUAGE_OPTIONS lists languages in their own names', () => {
  assert.deepEqual(
    LANGUAGE_OPTIONS.map((o) => [o.code, o.label]),
    [
      ['en', 'English'],
      ['uk', 'Українська'],
      ['pl', 'Polski'],
    ]
  )
})

test('translatePlural handles 1, 2, 5, 11, 21, and 22 accurately across en, uk, and pl', () => {
  // English
  assert.equal(translatePlural('en', 'statusbar.words', 1), '1 word')
  assert.equal(translatePlural('en', 'statusbar.words', 2), '2 words')
  assert.equal(translatePlural('en', 'statusbar.words', 5), '5 words')
  assert.equal(translatePlural('en', 'statusbar.words', 11), '11 words')
  assert.equal(translatePlural('en', 'statusbar.words', 21), '21 words')
  assert.equal(translatePlural('en', 'statusbar.words', 22), '22 words')

  // Ukrainian (1 -> слово, 2/22 -> слова, 5/11 -> слів, 21 -> слово)
  assert.equal(translatePlural('uk', 'statusbar.words', 1), '1 слово')
  assert.equal(translatePlural('uk', 'statusbar.words', 2), '2 слова')
  assert.equal(translatePlural('uk', 'statusbar.words', 5), '5 слів')
  assert.equal(translatePlural('uk', 'statusbar.words', 11), '11 слів')
  assert.equal(translatePlural('uk', 'statusbar.words', 21), '21 слово')
  assert.equal(translatePlural('uk', 'statusbar.words', 22), '22 слова')

  // Polish (1 -> słowo, 2/22 -> słowa, 5/11/21 -> słów)
  assert.equal(translatePlural('pl', 'statusbar.words', 1), '1 słowo')
  assert.equal(translatePlural('pl', 'statusbar.words', 2), '2 słowa')
  assert.equal(translatePlural('pl', 'statusbar.words', 5), '5 słów')
  assert.equal(translatePlural('pl', 'statusbar.words', 11), '11 słów')
  assert.equal(translatePlural('pl', 'statusbar.words', 21), '21 słów')
  assert.equal(translatePlural('pl', 'statusbar.words', 22), '22 słowa')

  // Unsaved multi-note messages
  assert.equal(
    translatePlural('uk', 'unsaved.multiMessage', 2),
    '2 нотатки мають незбережені зміни. Зберегти їх перед закриттям?'
  )
  assert.equal(
    translatePlural('pl', 'unsaved.multiMessage', 5),
    '5 notatek ma niezapisane zmiany. Czy chcesz je zapisać przed zamknięciem?'
  )
})

test('translate falls back to English for unknown locale or missing key and preserves Cyrillic/Polish diacritics', () => {
  assert.equal(
    translate('xx' as LanguageCode, 'modal.deleteNoteMessage', { name: 'test.md' }),
    'Delete "test.md" from disk? This cannot be undone.'
  )
  assert.equal(
    translate('uk', 'modal.deleteNoteMessage', { name: 'зимові-нотатки.md' }),
    'Видалити «зимові-нотатки.md» з диска? Цю дію неможливо скасувати.'
  )
  assert.equal(
    translate('pl', 'modal.deleteNoteMessage', { name: 'zażółć-gęślą-jaźń.md' }),
    'Usunąć „zażółć-gęślą-jaźń.md” z dysku? Tej operacji nie można cofnąć.'
  )
})

test('getCodeMirrorPhrases returns localized search phrases for uk and pl', () => {
  assert.deepEqual(getCodeMirrorPhrases('en'), {})
  assert.equal(getCodeMirrorPhrases('uk').Find, 'Знайти')
  assert.equal(getCodeMirrorPhrases('pl').Find, 'Znajdź')
})

test('translateBackendError translates coded errors and preserves diagnostics', () => {
  assert.equal(
    translateBackendError('uk', '[ERR_BINARY_FILE]'),
    'Двійкові файли не підтримуються.'
  )
  assert.equal(
    translateBackendError('pl', '[ERR_OUTSIDE_WORKSPACE]: /etc/passwd'),
    'Ścieżka znajduje się poza otwartymi obszarami roboczymi i plikami. (/etc/passwd)'
  )
  assert.equal(translateBackendError('uk', 'plain error'), 'plain error')
})
