import test from 'node:test'
import assert from 'node:assert/strict'
import { getWorktreeItemLabel, getWorktreeItemTooltip } from '../src/worktreeLabel.ts'

test('getWorktreeItemLabel returns folder name regardless of mode', () => {
  const dir = { name: '2026-notes', path: '/ws/2026-notes', isDir: true, title: 'Ignored' }
  assert.equal(getWorktreeItemLabel(dir, 'title'), '2026-notes')
  assert.equal(getWorktreeItemLabel(dir, 'filename'), '2026-notes')
  assert.equal(getWorktreeItemTooltip(dir, 'title'), '/ws/2026-notes')
  assert.equal(getWorktreeItemTooltip(dir, 'filename'), '/ws/2026-notes')
})

test('getWorktreeItemLabel switches between document title and filename including extension', () => {
  const file = {
    name: '2026-12-24.md',
    path: '/ws/journal/2026-12-24.md',
    isDir: false,
    title: 'Winter notes',
  }
  assert.equal(getWorktreeItemLabel(file, 'title'), 'Winter notes')
  assert.equal(getWorktreeItemLabel(file, 'filename'), '2026-12-24.md')
  assert.equal(getWorktreeItemTooltip(file, 'title'), '2026-12-24.md\n/ws/journal/2026-12-24.md')
  assert.equal(getWorktreeItemTooltip(file, 'filename'), 'Winter notes\n/ws/journal/2026-12-24.md')
})

test('getWorktreeItemLabel handles missing headings, frontmatter precedence, duplicate titles, and Unicode filenames', () => {
  const noHeading = {
    name: 'scratch.md',
    path: '/ws/scratch.md',
    isDir: false,
    title: '',
  }
  assert.equal(getWorktreeItemLabel(noHeading, 'title'), 'scratch.md')
  assert.equal(getWorktreeItemLabel(noHeading, 'filename'), 'scratch.md')
  assert.equal(getWorktreeItemTooltip(noHeading, 'title'), '/ws/scratch.md')
  assert.equal(getWorktreeItemTooltip(noHeading, 'filename'), '/ws/scratch.md')

  // Frontmatter title differs from H1 (backend already resolved precedence into `title`)
  const frontmatterDoc = {
    name: 'plan.md',
    path: '/ws/plan.md',
    isDir: false,
    title: 'Frontmatter Title',
  }
  assert.equal(getWorktreeItemLabel(frontmatterDoc, 'title'), 'Frontmatter Title')
  assert.equal(getWorktreeItemLabel(frontmatterDoc, 'filename'), 'plan.md')

  // Duplicate titles across nested folders distinguished in filename mode and tooltips
  const dupA = { name: 'intro-a.md', path: '/ws/a/intro-a.md', isDir: false, title: 'Overview' }
  const dupB = { name: 'intro-b.md', path: '/ws/b/intro-b.md', isDir: false, title: 'Overview' }
  assert.equal(getWorktreeItemLabel(dupA, 'title'), 'Overview')
  assert.equal(getWorktreeItemLabel(dupB, 'title'), 'Overview')
  assert.equal(getWorktreeItemLabel(dupA, 'filename'), 'intro-a.md')
  assert.equal(getWorktreeItemLabel(dupB, 'filename'), 'intro-b.md')
  assert.ok(getWorktreeItemTooltip(dupA, 'title').includes('/ws/a/intro-a.md'))
  assert.ok(getWorktreeItemTooltip(dupB, 'title').includes('/ws/b/intro-b.md'))

  // Ukrainian and Polish filenames
  const ukFile = {
    name: 'зимові-нотатки.md',
    path: '/ws/зимові-нотатки.md',
    isDir: false,
    title: 'Зимові нотатки',
  }
  const plFile = {
    name: 'notatki-żółć.md',
    path: '/ws/notatki-żółć.md',
    isDir: false,
    title: 'Notatki zimowe',
  }
  assert.equal(getWorktreeItemLabel(ukFile, 'filename'), 'зимові-нотатки.md')
  assert.equal(getWorktreeItemLabel(ukFile, 'title'), 'Зимові нотатки')
  assert.equal(getWorktreeItemLabel(plFile, 'filename'), 'notatki-żółć.md')
  assert.equal(getWorktreeItemLabel(plFile, 'title'), 'Notatki zimowe')

  // External rename updates filename mode while preserving title mode
  const renamed = { ...ukFile, name: 'грудень-2026.md', path: '/ws/грудень-2026.md' }
  assert.equal(getWorktreeItemLabel(renamed, 'filename'), 'грудень-2026.md')
  assert.equal(getWorktreeItemLabel(renamed, 'title'), 'Зимові нотатки')
})
