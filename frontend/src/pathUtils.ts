export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('//')
}

export function normalizePath(p: string): string {
  return isWindowsPath(p) ? p.replace(/\\/g, '/') : p
}

export function pathKey(p: string): string {
  const norm = normalizePath(p)
  return isWindowsPath(p) ? norm.toLowerCase() : norm
}

export function samePath(a: string, b: string): boolean {
  if (isWindowsPath(a) || isWindowsPath(b)) {
    return normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase()
  }
  return a === b
}

export function isPathInsideWorkspace(wsPath: string, filePath: string): boolean {
  const normWs = normalizePath(wsPath).replace(/\/+$/, '')
  const normFile = normalizePath(filePath)
  const prefix = `${normWs}/`
  if (isWindowsPath(wsPath) || isWindowsPath(filePath)) {
    return normFile.toLowerCase().startsWith(prefix.toLowerCase())
  }
  return normFile.startsWith(prefix)
}

export function relativeFromWorkspace(wsPath: string, filePath: string): string {
  const normWs = normalizePath(wsPath).replace(/\/+$/, '')
  const normFile = normalizePath(filePath)
  const prefix = `${normWs}/`
  const matches =
    isWindowsPath(wsPath) || isWindowsPath(filePath)
      ? normFile.toLowerCase().startsWith(prefix.toLowerCase())
      : normFile.startsWith(prefix)
  if (matches) {
    return normFile.slice(prefix.length)
  }
  return normFile.split('/').pop() || normFile
}
