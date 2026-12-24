<script setup lang="ts">
import { computed } from 'vue'
import type { FileNode } from '../../bindings/bergamot/models'
import { pathKey, samePath } from '../pathUtils'
import type { LanguageCode, WorktreeLabelMode } from '../settings'
import { getWorktreeItemLabel, getWorktreeItemTooltip } from '../worktreeLabel'
import { translate, type MessageKey } from '../i18n'

const props = defineProps<{
  node: FileNode
  activePath: string
  collapsedFolders: ReadonlySet<string>
  worktreeLabel: WorktreeLabelMode
  language: LanguageCode
  depth?: number
}>()

function t(key: MessageKey): string {
  return translate(props.language, key)
}

const emit = defineEmits<{
  (e: 'select', path: string): void
  (e: 'toggle-dir', dirPath: string): void
  (e: 'create-in', dirPath: string): void
  (e: 'rename', path: string, currentName: string): void
  (e: 'delete', path: string): void
}>()

const expanded = computed(() => !props.collapsedFolders.has(pathKey(props.node.path)))
const level = computed(() => props.depth ?? 0)
const displayLabel = computed(() => getWorktreeItemLabel(props.node, props.worktreeLabel))
const displayTooltip = computed(() => getWorktreeItemTooltip(props.node, props.worktreeLabel))

function onClick() {
  if (props.node.isDir) {
    emit('toggle-dir', props.node.path)
  } else {
    emit('select', props.node.path)
  }
}
</script>

<template>
  <div class="tree-node">
    <div
      class="tree-row"
      :class="{ active: !node.isDir && activePath && samePath(activePath, node.path), dir: node.isDir }"
      :style="{ paddingLeft: `${10 + level * 14}px` }"
      @click="onClick"
    >
      <span class="icon">{{ node.isDir ? (expanded ? '▾' : '▸') : '•' }}</span>
      <span class="label" :title="displayTooltip">
        {{ displayLabel }}
      </span>
      <div class="row-actions" @click.stop>
        <button
          v-if="node.isDir"
          class="mini-btn"
          :title="t('tree.newNoteInFolder')"
          @click="emit('create-in', node.path)"
        >
          +
        </button>
        <template v-else>
          <button
            class="mini-btn"
            :title="t('tree.rename')"
            @click="emit('rename', node.path, node.name)"
          >
            ✎
          </button>
          <button
            class="mini-btn danger"
            :title="t('tree.delete')"
            @click="emit('delete', node.path)"
          >
            ×
          </button>
        </template>
      </div>
    </div>

    <div v-if="node.isDir && expanded && node.children?.length" class="children">
      <FileTreeItem
        v-for="child in node.children"
        :key="child.path"
        :node="child"
        :active-path="activePath"
        :collapsed-folders="collapsedFolders"
        :worktree-label="worktreeLabel"
        :language="language"
        :depth="level + 1"
        @select="emit('select', $event)"
        @toggle-dir="emit('toggle-dir', $event)"
        @create-in="emit('create-in', $event)"
        @rename="(p, n) => emit('rename', p, n)"
        @delete="emit('delete', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.tree-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding-right: 6px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  color: var(--text-muted);
  transition: background-color 0.1s ease, color 0.1s ease;
}

.tree-row:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tree-row.active {
  background: var(--bg-active);
  color: var(--text);
  font-weight: 500;
}

.tree-row.dir {
  font-weight: 500;
}

.icon {
  width: 14px;
  text-align: center;
  font-size: 11px;
  color: var(--text-faint);
  flex-shrink: 0;
}

.label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.row-actions {
  display: none;
  align-items: center;
  gap: 2px;
}

.tree-row:hover .row-actions {
  display: flex;
}

.mini-btn {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--text-muted);
}

.mini-btn:hover {
  background: var(--bg-elevated);
  color: var(--text);
}

.mini-btn.danger:hover {
  color: var(--danger);
}
</style>
