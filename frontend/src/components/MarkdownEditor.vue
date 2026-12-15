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
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string, docKey: string): void
  (e: 'save'): void
}>()

interface CachedEditorDoc {
  state: EditorState
  scrollTop: number
  scrollLeft: number
  theme: 'dark' | 'light'
  wysiwyg: boolean
  fontSize: number
  lineWrapping: boolean
  showLineNumbersInSource: boolean
  readOnly: boolean
}

const hostRef = ref<HTMLElement | null>(null)
let view: EditorView | null = null
let activeKey = ''
const cachedDocs = new Map<string, CachedEditorDoc>()
const themeCompartment = new Compartment()
const modeCompartment = new Compartment()
const fontSizeCompartment = new Compartment()
const lineWrappingCompartment = new Compartment()
const readOnlyCompartment = new Compartment()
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

function readOnlyExtension(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]
}

function createEditorState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      basicSetup,
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      baseTheme,
      fontSizeCompartment.of(fontSizeExtension(effectiveFontSize())),
      lineWrappingCompartment.of(lineWrappingExtension(effectiveLineWrapping())),
      themeCompartment.of(themeExtension(props.theme)),
      modeCompartment.of(modeExtension(props.wysiwyg, effectiveShowLineNumbersInSource())),
      readOnlyCompartment.of(readOnlyExtension(props.readOnly === true)),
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
          emit('update:modelValue', update.state.doc.toString(), activeKey)
          suppressExternal = false
        }
      }),
    ],
  })
}

function saveCurrentDocToCache() {
  if (!view || !activeKey) return
  cachedDocs.set(activeKey, {
    state: view.state,
    scrollTop: view.scrollDOM.scrollTop,
    scrollLeft: view.scrollDOM.scrollLeft,
    theme: props.theme,
    wysiwyg: props.wysiwyg,
    fontSize: effectiveFontSize(),
    lineWrapping: effectiveLineWrapping(),
    showLineNumbersInSource: effectiveShowLineNumbersInSource(),
    readOnly: props.readOnly === true,
  })
}

function syncViewDoc(targetContent: string) {
  if (!view) return
  const current = view.state.doc.toString()
  const normalizedNext = view.state.toText(targetContent).toString()
  const change = computeMinimalChange(current, normalizedNext)
  if (change) {
    view.dispatch({
      changes: change,
      annotations: externalSyncAnnotation.of(true),
    })
  }
}

function restoreScroll(scrollTop: number, scrollLeft: number) {
  if (!view) return
  const targetView = view
  targetView.scrollDOM.scrollTop = scrollTop
  targetView.scrollDOM.scrollLeft = scrollLeft
  requestAnimationFrame(() => {
    if (view !== targetView) return
    targetView.scrollDOM.scrollTop = scrollTop
    targetView.scrollDOM.scrollLeft = scrollLeft
  })
}

function switchDocument(nextKey: string, nextContent: string) {
  if (!hostRef.value) return

  if (view && activeKey && activeKey !== nextKey) {
    saveCurrentDocToCache()
  }

  if (!nextKey) {
    activeKey = ''
    return
  }

  const cached = cachedDocs.get(nextKey)
  const nextState = cached ? cached.state : createEditorState(nextContent)

  if (!view) {
    view = new EditorView({
      state: nextState,
      parent: hostRef.value,
    })
  } else {
    view.setState(nextState)
  }

  activeKey = nextKey

  if (cached) {
    const effects: StateEffect<unknown>[] = []
    if (cached.theme !== props.theme) {
      effects.push(themeCompartment.reconfigure(themeExtension(props.theme)))
    }
    if (
      cached.wysiwyg !== props.wysiwyg ||
      cached.showLineNumbersInSource !== effectiveShowLineNumbersInSource()
    ) {
      effects.push(
        modeCompartment.reconfigure(
          modeExtension(props.wysiwyg, effectiveShowLineNumbersInSource())
        )
      )
    }
    if (cached.fontSize !== effectiveFontSize()) {
      effects.push(fontSizeCompartment.reconfigure(fontSizeExtension(effectiveFontSize())))
    }
    if (cached.lineWrapping !== effectiveLineWrapping()) {
      effects.push(
        lineWrappingCompartment.reconfigure(lineWrappingExtension(effectiveLineWrapping()))
      )
    }
    if (cached.readOnly !== (props.readOnly === true)) {
      effects.push(readOnlyCompartment.reconfigure(readOnlyExtension(props.readOnly === true)))
    }
    if (effects.length > 0) {
      view.dispatch({ effects })
    }
    syncViewDoc(nextContent)
    restoreScroll(cached.scrollTop, cached.scrollLeft)
  } else {
    restoreScroll(0, 0)
  }
}

onMounted(() => {
  switchDocument(props.docKey, props.modelValue)
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
  activeKey = ''
  cachedDocs.clear()
})

watch(
  () => props.docKey,
  (nextKey) => {
    switchDocument(nextKey, props.modelValue)
  }
)

watch(
  () => props.openDocKeys,
  (keys) => {
    if (!keys) return
    const openSet = new Set(keys)
    for (const key of Array.from(cachedDocs.keys())) {
      if (!openSet.has(key)) {
        cachedDocs.delete(key)
      }
    }
  },
  { deep: false }
)

watch(
  () => props.modelValue,
  (next) => {
    if (suppressExternal || !view || !activeKey) return
    syncViewDoc(next)
  }
)

watch(
  () => props.theme,
  (next) => {
    if (!view) return
    view.dispatch({
      effects: themeCompartment.reconfigure(themeExtension(next)),
    })
  }
)

watch(
  () => [props.wysiwyg, effectiveShowLineNumbersInSource()] as const,
  ([nextWysiwyg, nextShowLineNumbers]) => {
    if (!view) return
    view.dispatch({
      effects: modeCompartment.reconfigure(modeExtension(nextWysiwyg, nextShowLineNumbers)),
    })
  }
)

watch(
  () => effectiveFontSize(),
  (nextSize) => {
    if (!view) return
    view.dispatch({
      effects: fontSizeCompartment.reconfigure(fontSizeExtension(nextSize)),
    })
  }
)

watch(
  () => effectiveLineWrapping(),
  (nextWrap) => {
    if (!view) return
    view.dispatch({
      effects: lineWrappingCompartment.reconfigure(lineWrappingExtension(nextWrap)),
    })
  }
)

watch(
  () => props.readOnly,
  (next) => {
    if (!view) return
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(readOnlyExtension(next === true)),
    })
  }
)
</script>

<template>
  <div ref="hostRef" class="cm-host"></div>
</template>

<style scoped>
.cm-host {
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}
</style>
