export const SIDEBAR_WIDTH_STORAGE_KEY = 'bergamot-sidebar-width'
export const DEFAULT_SIDEBAR_WIDTH = 270
export const MIN_SIDEBAR_WIDTH = 180
export const MAX_SIDEBAR_WIDTH = 560
export const MIN_MAIN_WIDTH = 320
export const KEYBOARD_RESIZE_STEP = 16
export const KEYBOARD_RESIZE_LARGE_STEP = 48

export function getMaxSidebarWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return MAX_SIDEBAR_WIDTH
  }
  const available = Math.floor(viewportWidth - MIN_MAIN_WIDTH)
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, available))
}

export function clampSidebarWidth(width: number, viewportWidth?: number): number {
  const safeWidth = Number.isFinite(width) ? width : DEFAULT_SIDEBAR_WIDTH
  const maxWidth =
    viewportWidth !== undefined ? getMaxSidebarWidth(viewportWidth) : MAX_SIDEBAR_WIDTH
  return Math.round(Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, safeWidth)))
}

export function parseStoredSidebarWidth(raw: string | null | undefined): number {
  if (!raw || !raw.trim()) {
    return DEFAULT_SIDEBAR_WIDTH
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    return DEFAULT_SIDEBAR_WIDTH
  }
  return clampSidebarWidth(parsed)
}
