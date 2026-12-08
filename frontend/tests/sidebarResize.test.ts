import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_MAIN_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  getMaxSidebarWidth,
  parseStoredSidebarWidth,
} from '../src/sidebarResize.ts'

test('getMaxSidebarWidth respects absolute max and reserves minimum main area width', () => {
  assert.equal(getMaxSidebarWidth(1400), MAX_SIDEBAR_WIDTH)
  assert.equal(getMaxSidebarWidth(720), 720 - MIN_MAIN_WIDTH)
  assert.equal(getMaxSidebarWidth(400), MIN_SIDEBAR_WIDTH)
  assert.equal(getMaxSidebarWidth(0), MAX_SIDEBAR_WIDTH)
  assert.equal(getMaxSidebarWidth(Number.NaN), MAX_SIDEBAR_WIDTH)
})

test('clampSidebarWidth bounds width between min and viewport-aware max', () => {
  assert.equal(clampSidebarWidth(100, 1200), MIN_SIDEBAR_WIDTH)
  assert.equal(clampSidebarWidth(320.6, 1200), 321)
  assert.equal(clampSidebarWidth(900, 1200), MAX_SIDEBAR_WIDTH)
  assert.equal(clampSidebarWidth(500, 720), 720 - MIN_MAIN_WIDTH)
  assert.equal(clampSidebarWidth(Number.NaN, 1200), DEFAULT_SIDEBAR_WIDTH)
})

test('parseStoredSidebarWidth falls back to default and preserves preference independent of viewport', () => {
  assert.equal(parseStoredSidebarWidth(null), DEFAULT_SIDEBAR_WIDTH)
  assert.equal(parseStoredSidebarWidth(''), DEFAULT_SIDEBAR_WIDTH)
  assert.equal(parseStoredSidebarWidth('   '), DEFAULT_SIDEBAR_WIDTH)
  assert.equal(parseStoredSidebarWidth('abc'), DEFAULT_SIDEBAR_WIDTH)
  assert.equal(parseStoredSidebarWidth('340'), 340)
  assert.equal(parseStoredSidebarWidth('999'), MAX_SIDEBAR_WIDTH)
  assert.equal(parseStoredSidebarWidth('50'), MIN_SIDEBAR_WIDTH)

  // Opening in a narrow window clamps only the displayed width, not the stored preference.
  const stored = parseStoredSidebarWidth('520')
  assert.equal(stored, 520)
  assert.equal(clampSidebarWidth(stored, 720), 400)
  assert.equal(clampSidebarWidth(stored, 1180), 520)
})
