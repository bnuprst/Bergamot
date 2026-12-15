import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('unsaved changes dialog defaults focus to Save (never Discard) and maps Escape to cancel', () => {
  const appVue = readFileSync(new URL('../src/App.vue', import.meta.url), 'utf8')

  const dialogMatch = appVue.match(/<dialog[\s\S]*?ref="unsavedDialogRef"[\s\S]*?<\/dialog>/)
  assert.ok(dialogMatch, 'expected unsavedDialogRef <dialog> in App.vue')
  const dialogMarkup = dialogMatch[0]

  // Escape key cancels the dialog instead of discarding
  assert.match(dialogMarkup, /@cancel\.prevent="closeUnsavedDialog\('cancel'\)"/)

  // Discard button must NOT have autofocus
  const discardBtnMatch = dialogMarkup.match(/<button[\s\S]*?closeUnsavedDialog\('discard'\)[\s\S]*?<\/button>/)
  assert.ok(discardBtnMatch, 'expected discard button in unsaved dialog')
  assert.equal(/\bautofocus\b/.test(discardBtnMatch[0]), false, 'discard button must not be autofocused')

  // Save button must have autofocus and ref="unsavedSaveBtnRef"
  const saveBtnMatch = dialogMarkup.match(/<button[\s\S]*?closeUnsavedDialog\('save'\)[\s\S]*?<\/button>/)
  assert.ok(saveBtnMatch, 'expected save button in unsaved dialog')
  assert.match(saveBtnMatch[0], /\bref="unsavedSaveBtnRef"/)
  assert.match(saveBtnMatch[0], /\bautofocus\b/)

  // Opening the dialog explicitly focuses the Save button
  assert.match(appVue, /unsavedSaveBtnRef\.value\?\.focus\(\)/)
})
