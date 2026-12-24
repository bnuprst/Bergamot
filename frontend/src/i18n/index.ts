import { en, type MessageCatalog, type MessageKey } from './en.ts'
import { uk } from './uk.ts'
import { pl } from './pl.ts'
import type { LanguageCode } from '../settings.ts'

export type { MessageKey, MessageCatalog }

export interface LanguageOption {
  code: LanguageCode
  label: string
}

export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { code: 'en', label: 'English' },
  { code: 'uk', label: 'Українська' },
  { code: 'pl', label: 'Polski' },
] as const

export const CATALOGS: Record<LanguageCode, MessageCatalog> = {
  en,
  uk,
  pl,
}

const pluralRulesCache = new Map<LanguageCode, Intl.PluralRules>()

function getPluralRules(locale: LanguageCode): Intl.PluralRules {
  let pr = pluralRulesCache.get(locale)
  if (!pr) {
    pr = new Intl.PluralRules(locale)
    pluralRulesCache.set(locale, pr)
  }
  return pr
}

function interpolate(
  template: string,
  params?: Record<string, string | number>
): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key])
    }
    return full
  })
}

export function translate(
  locale: LanguageCode,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const catalog = CATALOGS[locale] ?? en
  const raw = catalog[key] || en[key] || key
  return interpolate(raw, params)
}

export type PluralBaseKey =
  | 'statusbar.workspacesOpen'
  | 'statusbar.openFiles'
  | 'statusbar.words'
  | 'statusbar.chars'
  | 'unsaved.multiMessage'

export function translatePlural(
  locale: LanguageCode,
  baseKey: PluralBaseKey,
  count: number,
  extraParams?: Record<string, string | number>
): string {
  const category = getPluralRules(locale).select(count)
  const candidate = `${baseKey}_${category}` as MessageKey
  const fallbackOther = `${baseKey}_other` as MessageKey
  const catalog = CATALOGS[locale] ?? en
  const template =
    catalog[candidate] ||
    catalog[fallbackOther] ||
    en[candidate] ||
    en[fallbackOther] ||
    baseKey
  return interpolate(template, { ...extraParams, count })
}

export function getCodeMirrorPhrases(locale: LanguageCode): Record<string, string> {
  if (locale === 'uk') {
    return {
      Find: 'Знайти',
      Replace: 'Замінити',
      next: 'далі',
      previous: 'назад',
      all: 'усі',
      'match case': 'з урахуванням регістру',
      'by word': 'цілі слова',
      regexp: 'регулярний вираз',
      replace: 'замінити',
      'replace all': 'замінити все',
      close: 'закрити',
      'current match': 'поточний збіг',
      'replaced $ matches': 'замінено збігів: $',
      'replaced match on line $': 'замінено збіг у рядку $',
      'on line': 'у рядку',
      'Control character': 'Керуючий символ',
      'Selection deleted': 'Виділене видалено',
      'Folded lines': 'Згорнуті рядки',
      'Unfolded lines': 'Розгорнуті рядки',
      to: 'до',
      'folded code': 'згорнутий код',
      unfold: 'розгорнути',
      'Fold line': 'Згорнути рядок',
      'Unfold line': 'Розгорнути рядок',
      'Go to line': 'Перейти до рядка',
      go: 'перейти',
    }
  }
  if (locale === 'pl') {
    return {
      Find: 'Znajdź',
      Replace: 'Zamień',
      next: 'następny',
      previous: 'poprzedni',
      all: 'wszystkie',
      'match case': 'rozróżniaj wielkość liter',
      'by word': 'całe słowa',
      regexp: 'wyrażenie regularne',
      replace: 'zamień',
      'replace all': 'zamień wszystko',
      close: 'zamknij',
      'current match': 'bieżące dopasowanie',
      'replaced $ matches': 'zamieniono dopasowań: $',
      'replaced match on line $': 'zamieniono dopasowanie w wierszu $',
      'on line': 'w wierszu',
      'Control character': 'Znak sterujący',
      'Selection deleted': 'Usunięto zaznaczenie',
      'Folded lines': 'Zwinięte wiersze',
      'Unfolded lines': 'Rozwinięte wiersze',
      to: 'do',
      'folded code': 'zwinięty kod',
      unfold: 'rozwiń',
      'Fold line': 'Zwiń wiersz',
      'Unfold line': 'Rozwiń wiersz',
      'Go to line': 'Przejdź do wiersza',
      go: 'przejdź',
    }
  }
  return {}
}

const ERROR_CODE_TO_KEY: Record<string, MessageKey> = {
  ERR_BINARY_FILE: 'error.binaryFile',
  ERR_INVALID_UTF8: 'error.invalidUtf8',
  ERR_OUTSIDE_WORKSPACE: 'error.outsideWorkspace',
  ERR_NOT_DIRECTORY: 'error.notDirectory',
  ERR_FILE_EXISTS: 'error.fileExists',
  ERR_EMPTY_FILENAME: 'error.emptyFilename',
  ERR_APP_NOT_READY: 'error.appNotReady',
}

/**
 * Translates backend errors that carry a stable `[ERR_*]` prefix into the active locale,
 * preserving any trailing diagnostic details after `: `.
 */
export function translateBackendError(locale: LanguageCode, rawError: unknown): string {
  const msg = rawError instanceof Error ? rawError.message : String(rawError ?? '')
  const match = msg.match(/\[(ERR_[A-Z0-9_]+)\](?::\s*(.*))?/)
  if (!match) return msg
  const code = match[1]
  const detail = match[2]?.trim()
  const key = ERROR_CODE_TO_KEY[code]
  if (!key) return msg
  const localized = translate(locale, key)
  if (detail && detail.toLowerCase() !== localized.toLowerCase()) {
    return `${localized} (${detail})`
  }
  return localized
}
