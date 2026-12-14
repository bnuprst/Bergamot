import { pathKey } from './pathUtils.ts'

export const TREE_STATE_STORAGE_KEY = 'bergamot-tree-state'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface TreeNodeLike {
  path: string
  isDir: boolean
  children?: TreeNodeLike[] | null
}

export interface WorkspaceTreeLike {
  path: string
  children?: TreeNodeLike[] | null
  treeIncomplete?: boolean
}

export interface TreeStateSnapshot {
  collapsedWorkspaces: ReadonlySet<string>
  collapsedFoldersByWorkspace: ReadonlyMap<string, ReadonlySet<string>>
}

interface PersistedWorkspaceEntry {
  collapsed?: boolean
  collapsedFolders?: string[]
}

interface PersistedTreeState {
  version: 1
  workspaces: Record<string, PersistedWorkspaceEntry>
}

interface WorkspaceState {
  collapsed: boolean
  collapsedFolders: Set<string>
}

const EMPTY_SET: ReadonlySet<string> = new Set()

function collectDirKeys(nodes: readonly TreeNodeLike[] | null | undefined, out: Set<string>) {
  if (!nodes) return
  for (const node of nodes) {
    if (node.isDir) {
      out.add(pathKey(node.path))
      if (node.children?.length) {
        collectDirKeys(node.children, out)
      }
    }
  }
}

export class TreeStateStore {
  private readonly storage: StorageLike | null
  private readonly onChange?: (snapshot: TreeStateSnapshot) => void
  private readonly workspaces = new Map<string, WorkspaceState>()

  constructor(storage?: StorageLike | null, onChange?: (snapshot: TreeStateSnapshot) => void) {
    this.storage = storage ?? null
    this.onChange = onChange
    this.load()
  }

  private getOrCreate(wsKey: string): WorkspaceState {
    let entry = this.workspaces.get(wsKey)
    if (!entry) {
      entry = { collapsed: false, collapsedFolders: new Set() }
      this.workspaces.set(wsKey, entry)
    }
    return entry
  }

  private cleanupEmpty(wsKey: string) {
    const entry = this.workspaces.get(wsKey)
    if (entry && !entry.collapsed && entry.collapsedFolders.size === 0) {
      this.workspaces.delete(wsKey)
    }
  }

  private load() {
    if (!this.storage) return
    let raw: string | null = null
    try {
      raw = this.storage.getItem(TREE_STATE_STORAGE_KEY)
    } catch {
      return
    }
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedTreeState>
      if (!parsed || parsed.version !== 1 || !parsed.workspaces || typeof parsed.workspaces !== 'object') {
        return
      }
      for (const [rawWsKey, value] of Object.entries(parsed.workspaces)) {
        if (!rawWsKey || !value || typeof value !== 'object') continue
        const wsKey = pathKey(rawWsKey)
        const collapsed = value.collapsed === true
        const collapsedFolders = new Set<string>()
        if (Array.isArray(value.collapsedFolders)) {
          for (const folder of value.collapsedFolders) {
            if (typeof folder === 'string' && folder.length > 0) {
              collapsedFolders.add(pathKey(folder))
            }
          }
        }
        if (collapsed || collapsedFolders.size > 0) {
          this.workspaces.set(wsKey, { collapsed, collapsedFolders })
        }
      }
    } catch {
      // Ignore malformed stored state
    }
  }

  private persist() {
    if (!this.storage) return
    const payload: PersistedTreeState = {
      version: 1,
      workspaces: {},
    }
    for (const [wsKey, entry] of this.workspaces.entries()) {
      if (!entry.collapsed && entry.collapsedFolders.size === 0) continue
      const record: PersistedWorkspaceEntry = {}
      if (entry.collapsed) {
        record.collapsed = true
      }
      if (entry.collapsedFolders.size > 0) {
        record.collapsedFolders = Array.from(entry.collapsedFolders).sort()
      }
      payload.workspaces[wsKey] = record
    }
    try {
      this.storage.setItem(TREE_STATE_STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore storage write errors (e.g., quota or private mode)
    }
  }

  private emit() {
    this.onChange?.(this.getSnapshot())
  }

  getSnapshot(): TreeStateSnapshot {
    const collapsedWorkspaces = new Set<string>()
    const collapsedFoldersByWorkspace = new Map<string, ReadonlySet<string>>()
    for (const [wsKey, entry] of this.workspaces.entries()) {
      if (entry.collapsed) {
        collapsedWorkspaces.add(wsKey)
      }
      if (entry.collapsedFolders.size > 0) {
        collapsedFoldersByWorkspace.set(wsKey, new Set(entry.collapsedFolders))
      }
    }
    return {
      collapsedWorkspaces,
      collapsedFoldersByWorkspace,
    }
  }

  isWorkspaceCollapsed(wsPath: string): boolean {
    return this.workspaces.get(pathKey(wsPath))?.collapsed === true
  }

  setWorkspaceCollapsed(wsPath: string, collapsed: boolean): void {
    const wsKey = pathKey(wsPath)
    const current = this.workspaces.get(wsKey)?.collapsed === true
    if (current === collapsed) return
    const entry = this.getOrCreate(wsKey)
    entry.collapsed = collapsed
    this.cleanupEmpty(wsKey)
    this.persist()
    this.emit()
  }

  toggleWorkspace(wsPath: string): boolean {
    const next = !this.isWorkspaceCollapsed(wsPath)
    this.setWorkspaceCollapsed(wsPath, next)
    return next
  }

  isFolderCollapsed(wsPath: string, folderPath: string): boolean {
    const entry = this.workspaces.get(pathKey(wsPath))
    if (!entry) return false
    return entry.collapsedFolders.has(pathKey(folderPath))
  }

  isFolderExpanded(wsPath: string, folderPath: string): boolean {
    return !this.isFolderCollapsed(wsPath, folderPath)
  }

  setFolderCollapsed(wsPath: string, folderPath: string, collapsed: boolean): void {
    const wsKey = pathKey(wsPath)
    const folderKey = pathKey(folderPath)
    const current = this.workspaces.get(wsKey)?.collapsedFolders.has(folderKey) === true
    if (current === collapsed) return
    const entry = this.getOrCreate(wsKey)
    if (collapsed) {
      entry.collapsedFolders.add(folderKey)
    } else {
      entry.collapsedFolders.delete(folderKey)
    }
    this.cleanupEmpty(wsKey)
    this.persist()
    this.emit()
  }

  toggleFolder(wsPath: string, folderPath: string): boolean {
    const next = !this.isFolderCollapsed(wsPath, folderPath)
    this.setFolderCollapsed(wsPath, folderPath, next)
    return next
  }

  getCollapsedFolders(wsPath: string): ReadonlySet<string> {
    return this.workspaces.get(pathKey(wsPath))?.collapsedFolders ?? EMPTY_SET
  }

  removeWorkspace(wsPath: string): void {
    const wsKey = pathKey(wsPath)
    if (!this.workspaces.has(wsKey)) return
    this.workspaces.delete(wsKey)
    this.persist()
    this.emit()
  }

  prune(workspaces: readonly WorkspaceTreeLike[]): boolean {
    const activeWorkspaceKeys = new Set<string>()
    const incompleteWorkspaceKeys = new Set<string>()
    const validFoldersByWorkspace = new Map<string, Set<string>>()

    for (const ws of workspaces) {
      const wsKey = pathKey(ws.path)
      activeWorkspaceKeys.add(wsKey)
      if (ws.treeIncomplete) {
        incompleteWorkspaceKeys.add(wsKey)
        continue
      }
      const dirs = new Set<string>()
      collectDirKeys(ws.children, dirs)
      validFoldersByWorkspace.set(wsKey, dirs)
    }

    let changed = false
    for (const [wsKey, entry] of Array.from(this.workspaces.entries())) {
      if (!activeWorkspaceKeys.has(wsKey)) {
        this.workspaces.delete(wsKey)
        changed = true
        continue
      }
      if (incompleteWorkspaceKeys.has(wsKey)) {
        continue
      }
      const validDirs = validFoldersByWorkspace.get(wsKey)!
      for (const folderKey of Array.from(entry.collapsedFolders)) {
        if (!validDirs.has(folderKey)) {
          entry.collapsedFolders.delete(folderKey)
          changed = true
        }
      }
      if (!entry.collapsed && entry.collapsedFolders.size === 0) {
        this.workspaces.delete(wsKey)
      }
    }

    if (changed) {
      this.persist()
      this.emit()
    }
    return changed
  }
}
