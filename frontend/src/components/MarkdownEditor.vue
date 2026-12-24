<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Compartment, EditorState, type StateEffect } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { oneDark } from '@codemirror/theme-one-dark'
import { computeMinimalChange, externalSyncAnnotation } from '../editor/externalSync'
import { livePreviewExtension } from '../editor/livePreview'
import { liveFormattingKeymap } from '../editor/formatting'
import {
  editorClipboardNotifyFacet,
  editorLocaleFacet,
  type ClipboardCopyOutcome,
} from '../editor/tableWidget'
import { getCodeMirrorPhrases } from '../i18n'
import type { LanguageCode } from '../settings'
import {
  TabViewPool,
  type TabEditorConfig,
  type TabEditorEntry,
} from '../editor/tabViewManager'

const props = defineProps<{
  modelValue: string
  docKey: string
  openDocKeys?: string[]
  theme: 'dark' | 'light'
  wysiwyg: boolean
  fontSize?: number
  lineWrapping?: boolean
  showLineNumbersInSource?: boolean
  readOnly?: boolean
  language?: LanguageCode
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string, docKey: string): void
  (e: 'save'): void
  (e: 'copied', outcome: ClipboardCopyOutcome): void
}>()

const hostRef = ref<HTMLElement | null>(null)
const tabViews = new TabViewPool<EditorView, HTMLDivElement>()
const themeCompartment = new Compartment()
const modeCompartment = new Compartment()
const fontSizeCompartment = new Compartment()
const lineWrappingCompartment = new Compartment()
const readOnlyCompartment = new Compartment()
const languageCompartment = new Compartment()
let suppressExternal = false

const baseTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-sans)',
    lineHeight: '1.75',
    overflow: 'auto',
    padding: '28px 0 80px',
  },
  '.cm-content': {
    maxWidth: '1080px',
    margin: '0 auto',
    padding: '0 40px',
    caretColor: 'var(--accent)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: 'none',
    color: 'var(--text-faint)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(128, 128, 128, 0.05)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
  },
  '&.cm-focused': {
    outline: 'none',
  },
})

const hideGutterTheme = EditorView.theme({
  '.cm-gutters': {
    display: 'none',
  },
})

function themeExtension(mode: 'dark' | 'light') {
  return mode === 'dark' ? oneDark : []
}

function modeExtension(wysiwyg: boolean, showLineNumbersInSource: boolean) {
  if (wysiwyg) {
    return [livePreviewExtension(), liveFormattingKeymap(), hideGutterTheme]
  }
  return showLineNumbersInSource ? [] : [hideGutterTheme]
}

function fontSizeExtension(fontSize: number) {
  return EditorView.theme({
    '&': {
      fontSize: `${fontSize}px`,
    },
  })
}

function lineWrappingExtension(lineWrapping: boolean) {
  return lineWrapping ? EditorView.lineWrapping : []
}

function effectiveFontSize(): number {
  return props.fontSize ?? 15
}

function effectiveLineWrapping(): boolean {
  return props.lineWrapping !== false
}

function effectiveShowLineNumbersInSource(): boolean {
  return props.showLineNumbersInSource !== false
}

function effectiveLanguage(): LanguageCode {
  return props.language ?? 'en'
}

function languageExtension(language: LanguageCode) {
  return [
    EditorState.phrases.of(getCodeMirrorPhrases(language)),
    editorLocaleFacet.of(language),
  ]
}

function readOnlyExtension(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]
}

function currentConfig(): TabEditorConfig {
  return {
    theme: props.theme,
    wysiwyg: props.wysiwyg,
    fontSize: effectiveFontSize(),
    lineWrapping: effectiveLineWrapping(),
    showLineNumbersInSource: effectiveShowLineNumbersInSource(),
    readOnly: props.readOnly === true,
    language: effectiveLanguage(),
  }
}

function createEditorState(docKey: string, doc: string, config: TabEditorConfig): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      basicSetup,
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      baseTheme,
      fontSizeCompartment.of(fontSizeExtension(config.fontSize)),
      lineWrappingCompartment.of(lineWrappingExtension(config.lineWrapping)),
      themeCompartment.of(themeExtension(config.theme)),
      modeCompartment.of(modeExtension(config.wysiwyg, config.showLineNumbersInSource)),
      readOnlyCompartment.of(readOnlyExtension(config.readOnly)),
      languageCompartment.of(languageExtension(config.language ?? 'en')),
      editorClipboardNotifyFacet.of((outcome) => emit('copied', outcome)),
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            emit('save')
            return true
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (
          update.docChanged &&
          !update.transactions.every((tr) => tr.annotation(externalSyncAnnotation))
        ) {
          suppressExternal = true
          emit('update:modelValue', update.state.doc.toString(), docKey)
          suppressExternal = false
        }
      }),
    ],
  })
}

function syncViewDoc(targetView: EditorView, targetContent: string) {
  const current = targetView.state.doc.toString()
  const normalizedNext = targetView.state.toText(targetContent).toString()
  const change = computeMinimalChange(current, normalizedNext)
  if (change) {
    targetView.dispatch({
      changes: change,
      annotations: externalSyncAnnotation.of(true),
    })
  }
}

function reconfigureEntry(
  entry: TabEditorEntry<EditorView, HTMLDivElement>,
  next: TabEditorConfig
) {
  const effects: StateEffect<unknown>[] = []
  if (entry.config.theme !== next.theme) {
    effects.push(themeCompartment.reconfigure(themeExtension(next.theme)))
  }
  if (
    entry.config.wysiwyg !== next.wysiwyg ||
    entry.config.showLineNumbersInSource !== next.showLineNumbersInSource
  ) {
    effects.push(
      modeCompartment.reconfigure(modeExtension(next.wysiwyg, next.showLineNumbersInSource))
    )
  }
  if (entry.config.fontSize !== next.fontSize) {
    effects.push(fontSizeCompartment.reconfigure(fontSizeExtension(next.fontSize)))
  }
  if (entry.config.lineWrapping !== next.lineWrapping) {
    effects.push(lineWrappingCompartment.reconfigure(lineWrappingExtension(next.lineWrapping)))
  }
  if (entry.config.readOnly !== next.readOnly) {
    effects.push(readOnlyCompartment.reconfigure(readOnlyExtension(next.readOnly)))
  }
  if ((entry.config.language ?? 'en') !== (next.language ?? 'en')) {
    effects.push(languageCompartment.reconfigure(languageExtension(next.language ?? 'en')))
  }
  if (effects.length > 0) {
    entry.view.dispatch({ effects })
  }
}

function switchDocument(nextKey: string, nextContent: string) {
  const host = hostRef.value
  if (!host) return

  tabViews.activate(nextKey, currentConfig(), {
    createEntry: (key, config) => {
      const pane = document.createElement('div')
      pane.className = 'cm-tab-pane is-active'
      host.appendChild(pane)
      const view = new EditorView({
        state: createEditorState(key, nextContent, config),
        parent: pane,
      })
      return { key, pane, view, config }
    },
    reconfigureEntry,
    syncContent: (entry) => {
      syncViewDoc(entry.view, nextContent)
    },
  })
}

onMounted(() => {
  switchDocument(props.docKey, props.modelValue)
})

onBeforeUnmount(() => {
  tabViews.dispose()
})

watch(
  () => [props.docKey, props.modelValue] as const,
  ([nextKey, nextContent]) => {
    if (nextKey !== tabViews.getActiveKey()) {
      switchDocument(nextKey, nextContent)
      return
    }
    if (suppressExternal) return
    const active = tabViews.getActiveEntry()
    if (!active) return
    syncViewDoc(active.view, nextContent)
  }
)

watch(
  () => props.openDocKeys,
  (keys) => {
    if (!keys) return
    tabViews.prune(keys)
  },
  { deep: false }
)

watch(
  () => props.theme,
  (next) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    active.view.dispatch({
      effects: themeCompartment.reconfigure(themeExtension(next)),
    })
    active.config.theme = next
  }
)

watch(
  () => [props.wysiwyg, effectiveShowLineNumbersInSource()] as const,
  ([nextWysiwyg, nextShowLineNumbers]) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    active.view.dispatch({
      effects: modeCompartment.reconfigure(modeExtension(nextWysiwyg, nextShowLineNumbers)),
    })
    active.config.wysiwyg = nextWysiwyg
    active.config.showLineNumbersInSource = nextShowLineNumbers
  }
)

watch(
  () => effectiveFontSize(),
  (nextSize) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    active.view.dispatch({
      effects: fontSizeCompartment.reconfigure(fontSizeExtension(nextSize)),
    })
    active.config.fontSize = nextSize
  }
)

watch(
  () => effectiveLineWrapping(),
  (nextWrap) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    active.view.dispatch({
      effects: lineWrappingCompartment.reconfigure(lineWrappingExtension(nextWrap)),
    })
    active.config.lineWrapping = nextWrap
  }
)

watch(
  () => props.readOnly,
  (next) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    const nextReadOnly = next === true
    active.view.dispatch({
      effects: readOnlyCompartment.reconfigure(readOnlyExtension(nextReadOnly)),
    })
    active.config.readOnly = nextReadOnly
  }
)

watch(
  () => effectiveLanguage(),
  (nextLang) => {
    const active = tabViews.getActiveEntry()
    if (!active) return
    active.view.dispatch({
      effects: languageCompartment.reconfigure(languageExtension(nextLang)),
    })
    active.config.language = nextLang
  }
)
</script>

<template>
  <div ref="hostRef" class="cm-host"></div>
</template>

<style scoped>
.cm-host {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}

.cm-host :deep(.cm-tab-pane) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.cm-host :deep(.cm-tab-pane.is-hidden) {
  visibility: hidden;
  pointer-events: none;
  z-index: 0;
}

.cm-host :deep(.cm-tab-pane.is-active) {
  visibility: visible;
  pointer-events: auto;
  z-index: 1;
}
</style>
