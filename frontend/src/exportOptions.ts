export type ExportFormat = 'docx' | 'pdf' | 'odt'
export type ExportDestination = 'dialog' | 'current'

export interface ExportFormatOption {
  id: ExportFormat
  label: string
  extension: string
  description: string
}

export const EXPORT_FORMATS: readonly ExportFormatOption[] = [
  {
    id: 'docx',
    label: 'Microsoft Word',
    extension: '.docx',
    description: 'Editable Word document (OOXML)',
  },
  {
    id: 'pdf',
    label: 'PDF Document',
    extension: '.pdf',
    description: 'Print-ready portable document',
  },
  {
    id: 'odt',
    label: 'LibreOffice Writer',
    extension: '.odt',
    description: 'OpenDocument Text format',
  },
] as const

export const EXPORT_PREFS_STORAGE_KEY = 'bergamot-export-prefs'

export interface ExportPreferences {
  format: ExportFormat
  destination: ExportDestination
  openAfter: boolean
}

export const DEFAULT_EXPORT_PREFERENCES: ExportPreferences = {
  format: 'docx',
  destination: 'dialog',
  openAfter: false,
}

export function isMobilePlatform(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  return /Android|iPhone|iPad|iPod/i.test(ua)
}

export function getDefaultExportPreferences(mobile = isMobilePlatform()): ExportPreferences {
  return {
    ...DEFAULT_EXPORT_PREFERENCES,
    destination: mobile ? 'current' : 'dialog',
  }
}

export function isExportFormat(value: unknown): value is ExportFormat {
  return value === 'docx' || value === 'pdf' || value === 'odt'
}

export function isExportDestination(value: unknown): value is ExportDestination {
  return value === 'dialog' || value === 'current'
}

export function parseStoredExportPreferences(
  raw: string | null,
  mobile = isMobilePlatform()
): ExportPreferences {
  const defaults = getDefaultExportPreferences(mobile)
  if (!raw) return defaults
  try {
    const parsed = JSON.parse(raw) as Partial<ExportPreferences>
    const storedDest = isExportDestination(parsed.destination) ? parsed.destination : defaults.destination
    return {
      format: isExportFormat(parsed.format) ? parsed.format : defaults.format,
      destination: mobile && storedDest === 'dialog' ? 'current' : storedDest,
      openAfter: typeof parsed.openAfter === 'boolean' ? parsed.openAfter : defaults.openAfter,
    }
  } catch {
    return defaults
  }
}

export function getExportFormatOption(format: ExportFormat): ExportFormatOption {
  return EXPORT_FORMATS.find((item) => item.id === format) ?? EXPORT_FORMATS[0]
}

export function previewExportFilename(noteName: string, format: ExportFormat): string {
  const option = getExportFormatOption(format)
  const trimmed = noteName.trim()
  if (!trimmed) return `document${option.extension}`
  const base = trimmed.split(/[\\/]/).pop() || trimmed
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return `${stem}${option.extension}`
}
