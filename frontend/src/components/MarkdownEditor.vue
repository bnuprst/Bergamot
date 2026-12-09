<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { oneDark } from '@codemirror/theme-one-dark'
import { computeMinimalChange, externalSyncAnnotation } from '../editor/externalSync'
import { livePreviewExtension } from '../editor/livePreview'

const props = defineProps<{
  modelValue: string
  docKey: string
  theme: 'dark' | 'light'
  wysiwyg: boolean
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'save'): void
}>()

const hostRef = ref<HTMLElement | null>(null)
let view: EditorView | null = null
const themeCompartment = new Compartment()
const modeCompartment = new Compartment()
let suppressExternal = false

const baseTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '15px',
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

function modeExtension(wysiwyg: boolean) {
  return wysiwyg ? [livePreviewExtension(), hideGutterTheme] : []
}

function createEditor(doc: string) {
  if (!hostRef.value) return
  if (view) {
    view.destroy()
    view = null
  }

  const state = EditorState.create({
    doc,
    extensions: [
      basicSetup,
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      EditorView.lineWrapping,
      baseTheme,
      themeCompartment.of(themeExtension(props.theme)),
      modeCompartment.of(modeExtension(props.wysiwyg)),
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
          emit('update:modelValue', update.state.doc.toString())
          suppressExternal = false
        }
      }),
    ],
  })

  view = new EditorView({
    state,
    parent: hostRef.value,
  })
}

onMounted(() => {
  createEditor(props.modelValue)
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

watch(
  () => props.docKey,
  () => {
    createEditor(props.modelValue)
  }
)

watch(
  () => props.modelValue,
  (next) => {
    if (suppressExternal || !view) return
    const current = view.state.doc.toString()
    const normalizedNext = view.state.toText(next).toString()
    const change = computeMinimalChange(current, normalizedNext)
    if (change) {
      view.dispatch({
        changes: change,
        annotations: externalSyncAnnotation.of(true),
      })
    }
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
  () => props.wysiwyg,
  (next) => {
    if (!view) return
    view.dispatch({
      effects: modeCompartment.reconfigure(modeExtension(next)),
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
