<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { COPY } from '@shared/copy'
import {
  collectOutlineIds,
  filterOutlineTree,
  flattenOutlineRows,
  outlineAncestorIds,
  parseOutlineCollapsed,
  serializeOutlineCollapsed,
  type OutlineNode,
  type OutlineRow
} from '@shared/outline'

const props = withDefaults(
  defineProps<{
    nodes: OutlineNode[]
    activeId?: string | null
    storageKey?: string | null
    emptyText?: string
    label?: string
  }>(),
  {
    activeId: null,
    storageKey: null,
    emptyText: '',
    label: ''
  }
)

const emit = defineEmits<{
  (event: 'select', id: string): void
}>()

const query = ref('')
const collapsed = ref(new Set<string>())
const searchCollapsed = ref(new Set<string>())
const searchInput = ref<HTMLInputElement>()
const rowEls = new Map<string, HTMLElement>()

const normalizedQuery = computed(() => query.value.trim())
const searching = computed(() => normalizedQuery.value.length > 0)
const displayTree = computed<OutlineNode[]>(() =>
  searching.value ? filterOutlineTree(props.nodes, normalizedQuery.value) : props.nodes
)
const activeCollapsed = computed(() =>
  searching.value ? searchCollapsed.value : collapsed.value
)
const rows = computed<OutlineRow[]>(() =>
  flattenOutlineRows(displayTree.value, activeCollapsed.value)
)
const treeLabel = computed(() => props.label || COPY.outline.label)

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* localStorage 不可用时仅在当前会话内记忆折叠状态 */
  }
}

function persistCollapsed(): void {
  if (!props.storageKey) return
  writeStorage(props.storageKey, serializeOutlineCollapsed(collapsed.value))
}

function pruneCollapsed(): void {
  if (props.nodes.length === 0 || collapsed.value.size === 0) return
  const ids = collectOutlineIds(props.nodes)
  const next = new Set<string>()
  let changed = false
  for (const id of collapsed.value) {
    if (ids.has(id)) next.add(id)
    else changed = true
  }
  if (!changed) return
  collapsed.value = next
  persistCollapsed()
}

function loadCollapsed(): void {
  if (!props.storageKey) {
    collapsed.value = new Set()
    return
  }
  collapsed.value = new Set(parseOutlineCollapsed(readStorage(props.storageKey)))
}

function toggleRow(id: string): void {
  const target = searching.value ? searchCollapsed : collapsed
  const next = new Set(target.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  target.value = next
  if (!searching.value) persistCollapsed()
}

function selectNode(node: OutlineNode): void {
  if (node.disabled) return
  emit('select', node.id)
}

function setRowEl(id: string, el: unknown): void {
  if (el instanceof HTMLElement) rowEls.set(id, el)
  else rowEls.delete(id)
}

async function revealActive(scroll: boolean): Promise<void> {
  const id = props.activeId
  if (!id) return
  const ancestors = outlineAncestorIds(props.nodes, id)
  if (ancestors.length > 0) {
    const target = searching.value ? searchCollapsed : collapsed
    const next = new Set(target.value)
    let changed = false
    for (const ancestor of ancestors) {
      if (next.delete(ancestor)) changed = true
    }
    if (changed) {
      target.value = next
      if (!searching.value) persistCollapsed()
    }
  }
  await nextTick()
  if (!scroll) return
  const el = rowEls.get(id)
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'nearest' })
  }
}

function clearSearch(): void {
  query.value = ''
  void nextTick(() => searchInput.value?.focus())
}

watch(
  () => props.storageKey,
  () => {
    query.value = ''
    searchCollapsed.value = new Set()
    loadCollapsed()
    pruneCollapsed()
    void revealActive(true)
  },
  { immediate: true, flush: 'post' }
)

watch(
  [() => props.nodes, () => props.activeId],
  () => {
    pruneCollapsed()
    void revealActive(true)
  },
  { flush: 'post' }
)

watch(normalizedQuery, () => {
  searchCollapsed.value = new Set()
})

onMounted(() => {
  void revealActive(true)
})

onBeforeUnmount(() => {
  rowEls.clear()
})
</script>

<template>
  <div class="outline-tree" :data-outline-storage-key="storageKey || ''" data-outline-tree>
    <div v-if="nodes.length > 0" class="outline-search">
      <div class="outline-search-box">
        <AppIcon name="search" :size="13" />
        <input
          ref="searchInput"
          v-model="query"
          class="outline-search-input"
          type="search"
          :placeholder="COPY.outline.searchPlaceholder"
          :aria-label="COPY.outline.searchPlaceholder"
          data-outline-search
        />
        <button
          v-if="query"
          type="button"
          class="outline-search-clear"
          :aria-label="COPY.outline.searchClear"
          :title="COPY.outline.searchClear"
          data-outline-search-clear
          @click.stop="clearSearch"
        >
          <AppIcon name="close" :size="12" />
        </button>
      </div>
    </div>

    <div v-if="nodes.length === 0" class="outline-empty">
      {{ emptyText || COPY.outline.empty }}
    </div>
    <div v-else-if="searching && rows.length === 0" class="outline-empty" data-outline-search-empty>
      {{ COPY.outline.searchEmpty }}
    </div>
    <div
      v-else
      class="outline-list scroll-thin"
      role="tree"
      :aria-label="treeLabel"
      data-outline-list
    >
      <div
        v-for="row in rows"
        :key="row.node.id"
        :ref="(el) => setRowEl(row.node.id, el)"
        class="outline-row"
        :class="{ 'outline-level-top': row.depth === 0 }"
        :style="{ paddingLeft: `${6 + row.depth * 14}px` }"
        role="treeitem"
        :aria-level="row.depth + 1"
        :aria-expanded="row.hasChildren ? !row.collapsed : undefined"
        :aria-selected="row.node.id === activeId ? 'true' : undefined"
        :aria-current="row.node.id === activeId ? 'true' : undefined"
        :aria-disabled="row.node.disabled ? 'true' : undefined"
        :data-outline-id="row.node.id"
        :data-level="row.depth + 1"
      >
        <button
          v-if="row.hasChildren"
          type="button"
          class="outline-toggle"
          :aria-label="COPY.outline.toggle"
          :title="COPY.outline.toggle"
          :aria-expanded="!row.collapsed"
          data-outline-toggle
          @click.stop="toggleRow(row.node.id)"
          @keydown.enter.prevent.stop="toggleRow(row.node.id)"
          @keydown.space.prevent.stop="toggleRow(row.node.id)"
        >
          <AppIcon :name="row.collapsed ? 'chevronRight' : 'chevronDown'" :size="12" />
        </button>
        <span v-else class="outline-toggle spacer" aria-hidden="true" />

        <button
          type="button"
          class="outline-label"
          :class="{ current: row.node.id === activeId }"
          :disabled="row.node.disabled"
          :aria-current="row.node.id === activeId ? 'true' : undefined"
          :aria-label="row.node.title"
          data-outline-label
          @click="selectNode(row.node)"
          @keydown.enter.prevent="selectNode(row.node)"
          @keydown.space.prevent="selectNode(row.node)"
        >
          <span class="outline-title" :title="row.node.title">{{ row.node.title }}</span>
          <span v-if="row.node.pageLabel" class="outline-page">{{ row.node.pageLabel }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.outline-tree {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.outline-search {
  flex: none;
  padding: 0 10px 8px;
}
.outline-search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-inset);
  color: var(--text-tertiary);
}
.outline-search-box:focus-within {
  border-color: var(--accent);
  background: var(--bg-elevated);
}
.outline-search-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-xs);
}
.outline-search-input::-webkit-search-cancel-button {
  display: none;
}
.outline-search-clear {
  flex: none;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-tertiary);
}
.outline-search-clear:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.outline-empty {
  padding: 20px 14px 24px;
  text-align: center;
  font-size: var(--text-xs);
  line-height: 1.7;
  color: var(--text-tertiary);
}
.outline-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
  contain: layout style;
}
.outline-row {
  display: flex;
  align-items: center;
  min-height: 28px;
  padding-right: 4px;
}
.outline-toggle {
  flex: none;
  width: 20px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-tertiary);
}
.outline-toggle:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.outline-toggle.spacer {
  pointer-events: none;
}
.outline-label {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.outline-level-top > .outline-label {
  color: var(--text-primary);
  font-weight: 500;
}
.outline-label:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.outline-label.current {
  color: var(--accent-text);
  background: var(--bg-active);
}
.outline-label:disabled {
  opacity: 0.55;
  cursor: default;
}
.outline-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.outline-page {
  flex: none;
  color: var(--text-tertiary);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
}
</style>
