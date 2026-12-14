import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TREE_STATE_STORAGE_KEY,
  TreeStateStore,
  type StorageLike,
  type WorkspaceTreeLike,
} from '../src/treeState.ts'

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
  }
}

test('TreeStateStore defaults newly discovered workspaces and folders to expanded', () => {
  const storage = createMemoryStorage()
  const store = new TreeStateStore(storage)

  assert.equal(store.isWorkspaceCollapsed('/ws/personal'), false)
  assert.equal(store.isFolderExpanded('/ws/personal', '/ws/personal/notes'), true)
  assert.equal(store.isFolderCollapsed('/ws/personal', '/ws/personal/notes'), false)
})

test('TreeStateStore persists nested folder and workspace states across restarts', () => {
  const storage = createMemoryStorage()
  const store1 = new TreeStateStore(storage)

  store1.toggleFolder('/ws/personal', '/ws/personal/archive')
  store1.toggleFolder('/ws/personal', '/ws/personal/archive/2025')
  store1.toggleWorkspace('/ws/work')

  assert.equal(store1.isFolderExpanded('/ws/personal', '/ws/personal/archive'), false)
  assert.equal(store1.isFolderExpanded('/ws/personal', '/ws/personal/archive/2025'), false)
  assert.equal(store1.isWorkspaceCollapsed('/ws/work'), true)

  // Reopen parent folder: nested folder stays collapsed
  store1.toggleFolder('/ws/personal', '/ws/personal/archive')
  assert.equal(store1.isFolderExpanded('/ws/personal', '/ws/personal/archive'), true)
  assert.equal(store1.isFolderExpanded('/ws/personal', '/ws/personal/archive/2025'), false)

  // Restart with fresh instance using same storage
  const store2 = new TreeStateStore(storage)
  assert.equal(store2.isFolderExpanded('/ws/personal', '/ws/personal/archive'), true)
  assert.equal(store2.isFolderExpanded('/ws/personal', '/ws/personal/archive/2025'), false)
  assert.equal(store2.isWorkspaceCollapsed('/ws/work'), true)
  assert.equal(store2.isWorkspaceCollapsed('/ws/personal'), false)
})

test('TreeStateStore keeps multiple workspaces independent even with overlapping paths', () => {
  const storage = createMemoryStorage()
  const store = new TreeStateStore(storage)

  store.setFolderCollapsed('/ws', '/ws/sub/deep', true)
  assert.equal(store.isFolderCollapsed('/ws', '/ws/sub/deep'), true)
  assert.equal(store.isFolderCollapsed('/ws/sub', '/ws/sub/deep'), false)

  store.removeWorkspace('/ws')
  assert.equal(store.isFolderCollapsed('/ws', '/ws/sub/deep'), false)
})

test('TreeStateStore normalizes Windows path casing and separators via pathKey', () => {
  const storage = createMemoryStorage()
  const store1 = new TreeStateStore(storage)

  store1.setFolderCollapsed('C:\\Notes\\Personal', 'C:\\Notes\\Personal\\Archive', true)
  assert.equal(store1.isFolderCollapsed('c:/notes/personal', 'c:/notes/personal/archive'), true)

  const store2 = new TreeStateStore(storage)
  assert.equal(store2.isFolderCollapsed('C:/Notes/Personal', 'C:/Notes/Personal/ARCHIVE'), true)
})

test('TreeStateStore prunes obsolete folders and removed workspaces after tree refresh', () => {
  const storage = createMemoryStorage()
  const store = new TreeStateStore(storage)

  store.setFolderCollapsed('/ws/a', '/ws/a/keep', true)
  store.setFolderCollapsed('/ws/a', '/ws/a/deleted-dir', true)
  store.setWorkspaceCollapsed('/ws/gone', true)

  const workspaces: WorkspaceTreeLike[] = [
    {
      path: '/ws/a',
      children: [
        {
          path: '/ws/a/keep',
          isDir: true,
          children: [
            { path: '/ws/a/keep/new-folder', isDir: true, children: [] },
          ],
        },
        { path: '/ws/a/note.md', isDir: false },
      ],
    },
  ]

  const changed = store.prune(workspaces)
  assert.equal(changed, true)
  assert.equal(store.isFolderCollapsed('/ws/a', '/ws/a/keep'), true)
  assert.equal(store.isFolderCollapsed('/ws/a', '/ws/a/deleted-dir'), false)
  assert.equal(store.isFolderExpanded('/ws/a', '/ws/a/keep/new-folder'), true)
  assert.equal(store.isWorkspaceCollapsed('/ws/gone'), false)

  // Persisted JSON should no longer contain deleted-dir or /ws/gone
  const raw = storage.getItem(TREE_STATE_STORAGE_KEY)
  assert.ok(raw)
  assert.equal(raw.includes('deleted-dir'), false)
  assert.equal(raw.includes('/ws/gone'), false)
})

test('TreeStateStore preserves collapsed folders when workspace tree read is incomplete', () => {
  const storage = createMemoryStorage()
  const store = new TreeStateStore(storage)

  store.setFolderCollapsed('/ws/a', '/ws/a/archive', true)
  store.setFolderCollapsed('/ws/b', '/ws/b/deleted', true)

  // Simulate transient filesystem error on /ws/a (treeIncomplete: true) while /ws/b succeeds
  const changed = store.prune([
    { path: '/ws/a', children: [], treeIncomplete: true },
    { path: '/ws/b', children: [{ path: '/ws/b/notes', isDir: true, children: [] }] },
  ])

  assert.equal(changed, true)
  // /ws/a's saved folder state is preserved because its read was incomplete
  assert.equal(store.isFolderCollapsed('/ws/a', '/ws/a/archive'), true)
  // /ws/b's deleted folder is pruned because its read completed cleanly
  assert.equal(store.isFolderCollapsed('/ws/b', '/ws/b/deleted'), false)
})

test('TreeStateStore gracefully handles malformed localStorage data', () => {
  const storage = createMemoryStorage()
  storage.setItem(TREE_STATE_STORAGE_KEY, '{not-valid-json')
  const store = new TreeStateStore(storage)
  assert.equal(store.isWorkspaceCollapsed('/ws/a'), false)
  store.setWorkspaceCollapsed('/ws/a', true)
  assert.equal(store.isWorkspaceCollapsed('/ws/a'), true)
})
