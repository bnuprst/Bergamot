import type { LanguageCode } from '../settings.ts'

export interface TabEditorConfig {
  theme: 'dark' | 'light'
  wysiwyg: boolean
  fontSize: number
  lineWrapping: boolean
  showLineNumbersInSource: boolean
  readOnly: boolean
  language?: LanguageCode
}

export interface TabPaneElementLike {
  inert: boolean
  ownerDocument?: { activeElement: unknown } | null
  contains: (node: Node | null) => boolean
  classList: {
    add: (...tokens: string[]) => void
    remove: (...tokens: string[]) => void
  }
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  remove: () => void
}

export interface TabEditorViewLike {
  hasFocus: boolean
  focus: () => void
  contentDOM: {
    blur: () => void
  }
  destroy: () => void
}

export interface TabEditorEntry<
  TView extends TabEditorViewLike = TabEditorViewLike,
  TPane extends TabPaneElementLike = TabPaneElementLike,
> {
  key: string
  pane: TPane
  view: TView
  config: TabEditorConfig
}

export function setPaneActive(pane: TabPaneElementLike, active: boolean) {
  if (active) {
    pane.classList.remove('is-hidden')
    pane.classList.add('is-active')
    pane.inert = false
    pane.removeAttribute('aria-hidden')
  } else {
    pane.classList.remove('is-active')
    pane.classList.add('is-hidden')
    pane.inert = true
    pane.setAttribute('aria-hidden', 'true')
  }
}

/**
 * Manages one live CodeMirror EditorView per open tab.
 *
 * Keeping each tab's EditorView mounted in a visibility-hidden, inert pane
 * preserves its DOM, measured HeightMap, and native scrollTop/scrollLeft
 * across tab switches without calling `view.setState()`.
 */
export class TabViewPool<
  TView extends TabEditorViewLike = TabEditorViewLike,
  TPane extends TabPaneElementLike = TabPaneElementLike,
> {
  private readonly entries = new Map<string, TabEditorEntry<TView, TPane>>()
  private activeKey = ''

  getActiveKey(): string {
    return this.activeKey
  }

  getActiveEntry(): TabEditorEntry<TView, TPane> | null {
    if (!this.activeKey) return null
    return this.entries.get(this.activeKey) ?? null
  }

  getEntry(key: string): TabEditorEntry<TView, TPane> | undefined {
    return this.entries.get(key)
  }

  size(): number {
    return this.entries.size
  }

  activate(
    nextKey: string,
    config: TabEditorConfig,
    hooks: {
      createEntry: (key: string, config: TabEditorConfig) => TabEditorEntry<TView, TPane>
      reconfigureEntry: (
        entry: TabEditorEntry<TView, TPane>,
        nextConfig: TabEditorConfig
      ) => void
      syncContent: (entry: TabEditorEntry<TView, TPane>) => void
    }
  ): TabEditorEntry<TView, TPane> | null {
    let shouldRestoreFocus = false

    if (this.activeKey && this.activeKey !== nextKey) {
      const outgoing = this.entries.get(this.activeKey)
      if (outgoing) {
        const activeEl =
          outgoing.pane.ownerDocument?.activeElement ??
          (typeof document !== 'undefined' ? document.activeElement : null)
        const activeInsidePane =
          activeEl != null && outgoing.pane.contains(activeEl as Node)
        if (outgoing.view.hasFocus || activeInsidePane) {
          shouldRestoreFocus = true
          if (
            activeInsidePane &&
            typeof (activeEl as { blur?: unknown }).blur === 'function'
          ) {
            ;(activeEl as { blur: () => void }).blur()
          } else {
            outgoing.view.contentDOM.blur()
          }
        }
        setPaneActive(outgoing.pane, false)
      }
    }

    if (!nextKey) {
      this.activeKey = ''
      return null
    }

    let entry = this.entries.get(nextKey)
    if (!entry) {
      entry = hooks.createEntry(nextKey, { ...config })
      setPaneActive(entry.pane, true)
      this.entries.set(nextKey, entry)
    } else {
      setPaneActive(entry.pane, true)
      hooks.reconfigureEntry(entry, config)
      entry.config = { ...config }
      hooks.syncContent(entry)
    }

    this.activeKey = nextKey

    if (shouldRestoreFocus) {
      entry.view.focus()
    }

    return entry
  }

  prune(openKeys: readonly string[]) {
    const openSet = new Set(openKeys)
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (!openSet.has(key)) {
        entry.view.destroy()
        entry.pane.remove()
        this.entries.delete(key)
        if (this.activeKey === key) {
          this.activeKey = ''
        }
      }
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.view.destroy()
      entry.pane.remove()
    }
    this.entries.clear()
    this.activeKey = ''
  }
}
