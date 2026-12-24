import type { WorktreeLabelMode } from './settings.ts'

export interface WorktreeLabelNode {
  name: string
  path: string
  isDir?: boolean
  title?: string
}

/**
 * Computes the display label for a file or folder in the sidebar worktree
 * or standalone Open Files list.
 *
 * - Folders always show their directory `name`.
 * - In `'filename'` mode, files show `name` (including extension).
 * - In `'title'` mode, files retain `title || name`.
 */
export function getWorktreeItemLabel(
  node: Pick<WorktreeLabelNode, 'name' | 'isDir' | 'title'>,
  mode: WorktreeLabelMode
): string {
  if (node.isDir) {
    return node.name
  }
  if (mode === 'filename') {
    return node.name
  }
  return node.title || node.name
}

/**
 * Computes the hover tooltip for a worktree or standalone file item,
 * always keeping the full path available and showing the alternate
 * title or filename when it differs from the displayed label.
 */
export function getWorktreeItemTooltip(
  node: WorktreeLabelNode,
  mode: WorktreeLabelMode
): string {
  if (node.isDir) {
    return node.path
  }
  const shown = getWorktreeItemLabel(node, mode)
  const alternate = mode === 'filename' ? (node.title || '') : node.name
  if (alternate && alternate !== shown) {
    return `${alternate}\n${node.path}`
  }
  return node.path
}
