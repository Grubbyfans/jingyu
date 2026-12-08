<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { COPY } from '@shared/copy'
import type { TocEntry } from '@shared/types'
import { findActiveTocIndex, matchesTocQuery } from '@shared/toc'

const PAGE_SIZE = 20

const props = defineProps<{
  entries: TocEntry[]
  loading: boolean
  error: string | null
  activeChapterIndex: number
  activeCharOffset: number
  totalChapters: number
  jumping?: boolean
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'retry'): void
  (event: 'jump', entry: TocEntry): void
}>()

const query = ref('')
const page = ref(1)
const pageInput = ref('1')
const listEl = ref<HTMLElement>()
const searchEl = ref<HTMLInputElement>()

const activeIndex = computed(() =>
  findActiveTocIndex(props.entries, props.activeChapterIndex, props.activeCharOffset)
)

const results = computed(() =>
  props.entries
    .map((entry, index) => ({ entry, index, ordinal: index + 1 }))
    .filter(({ entry, ordinal }) => matchesTocQuery(entry, query.value, ordinal))
)

const pageCount = computed(() => Math.max(1, Math.ceil(results.value.length / PAGE_SIZE)))

const pageItems = computed(() =>
  results.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE)
)

const total = computed(() => {
  if (props.totalChapters > 0) return props.totalChapters
  return props.entries.filter((entry) => entry.chapterIndex != null).length
})

const countLabel = computed(() =>
  query.value.trim() ? COPY.toc.matchCount(results.value.length) : COPY.toc.chapterCount(total.value)
)

function scrollToActive(): void {
  const list = listEl.value
  if (!list) return
  const target = list.querySelector<HTMLElement>('[data-current="true"]')
  if (!target) return
  list.scrollTop = Math.max(0, target.offsetTop - list.clientHeight / 2 + target.offsetHeight / 2)
}

function locateCurrent(scroll = true): void {
  page.value = activeIndex.value >= 0 ? Math.floor(activeIndex.value / PAGE_SIZE) + 1 : 1
  pageInput.value = String(page.value)
  if (scroll) void nextTick(scrollToActive)
}

function go(next: number): void {
  page.value = Math.min(pageCount.value, Math.max(1, next || 1))
  pageInput.value = String(page.value)
  void nextTick(scrollToActive)
}

function commitPageInput(): void {
  const value = Math.round(Number(pageInput.value))
  if (!Number.isFinite(value)) {
    pageInput.value = String(page.value)
    return
  }
  go(value)
}

function pick(entry: TocEntry): void {
  if (props.jumping || entry.chapterIndex == null) return
  emit('jump', entry)
}

watch(query, () => {
  page.value = 1
  pageInput.value = '1'
  void nextTick(() => {
    if (!query.value.trim()) scrollToActive()
  })
})

watch(
  () => props.entries,
  () => {
    if (!query.value.trim()) locateCurrent()
  }
)

watch(activeIndex, () => {
  if (!query.value.trim()) locateCurrent()
})

watch(pageCount, (value) => {
  if (page.value > value) go(value)
})

onMounted(() => {
  locateCurrent(false)
  void nextTick(() => {
    searchEl.value?.focus()
    scrollToActive()
  })
})
</script>

<template>
  <div class="toc-panel" role="dialog" :aria-label="COPY.toc.title">
    <div class="toc-head">
      <span class="toc-title">{{ COPY.toc.title }}</span>
      <span class="toc-count">{{ countLabel }}</span>
      <button class="toc-close" :aria-label="COPY.toc.close" @click="emit('close')">
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <div class="toc-search">
      <AppIcon name="search" :size="14" class="toc-search-icon" />
      <input
        ref="searchEl"
        v-model="query"
        class="toc-search-input"
        type="text"
        spellcheck="false"
        :placeholder="COPY.toc.searchPlaceholder"
        :aria-label="COPY.toc.searchPlaceholder"
      />
      <button v-if="query" class="toc-clear" :aria-label="COPY.toc.close" @click="query = ''">
        <AppIcon name="close" :size="12" />
      </button>
    </div>

    <div ref="listEl" class="toc-list">
      <div v-if="loading" class="toc-state">{{ COPY.toc.loading }}</div>
      <div v-else-if="error" class="toc-state">
        <span>{{ error }}</span>
        <button class="toc-retry" @click="emit('retry')">{{ COPY.toc.retry }}</button>
      </div>
      <div v-else-if="pageItems.length === 0" class="toc-state">
        {{ query.trim() ? COPY.toc.empty : COPY.toc.noToc }}
      </div>
      <template v-else>
        <button
          v-for="item in pageItems"
          :key="item.entry.index"
          class="toc-item"
          :class="{ current: item.index === activeIndex, group: item.entry.chapterIndex == null }"
          :data-current="item.index === activeIndex ? 'true' : undefined"
          :style="{ paddingLeft: `${10 + Math.min(item.entry.level, 6) * 14}px` }"
          :disabled="item.entry.chapterIndex == null || jumping"
          @click="pick(item.entry)"
        >
          <span class="toc-name">{{ item.entry.title }}</span>
          <span v-if="item.index === activeIndex" class="toc-tag">{{ COPY.toc.current }}</span>
        </button>
      </template>
    </div>

    <div class="toc-foot">
      <button
        class="toc-pg"
        :disabled="page <= 1"
        :aria-label="COPY.toc.prevPage"
        @click="go(page - 1)"
      >
        <AppIcon name="chevronLeft" :size="14" />
      </button>
      <span class="toc-page-info">{{ COPY.toc.pageInfo(page, pageCount) }}</span>
      <button
        class="toc-pg"
        :disabled="page >= pageCount"
        :aria-label="COPY.toc.nextPage"
        @click="go(page + 1)"
      >
        <AppIcon name="chevronRight" :size="14" />
      </button>
      <label class="toc-goto">
        <input
          v-model="pageInput"
          class="toc-page-input"
          inputmode="numeric"
          :aria-label="COPY.toc.pageInput"
          :title="COPY.toc.gotoPage"
          @keydown.enter="($event.target as HTMLInputElement).blur()"
          @change="commitPageInput"
          @blur="commitPageInput"
        />
        <span>/ {{ pageCount }}</span>
      </label>
      <span class="toc-spacer" />
      <button
        class="toc-locate"
        :disabled="activeIndex < 0 || jumping"
        :title="COPY.toc.locate"
        :aria-label="COPY.toc.locate"
        @click="locateCurrent()"
      >
        <AppIcon name="crosshair" :size="14" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.toc-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: clamp(280px, 56vh, 560px);
  max-height: calc(100vh - 140px);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-lg);
}
.toc-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 12px 7px 14px;
  flex: none;
}
.toc-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}
.toc-count {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.toc-close {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-tertiary);
  flex: none;
}
.toc-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-search {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 12px 8px;
  padding: 0 9px;
  height: 32px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  transition: border-color var(--dur-fast) var(--ease);
}
.toc-search:focus-within {
  border-color: var(--accent);
}
.toc-search-icon {
  color: var(--text-tertiary);
}
.toc-search-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-xs);
  user-select: text;
}
.toc-search-input::placeholder {
  color: var(--text-quaternary);
}
.toc-clear {
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-tertiary);
  flex: none;
}
.toc-clear:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-list {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px 6px 6px;
}
.toc-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 5px 10px;
  border-radius: 7px;
  text-align: left;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.toc-item:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-item:disabled {
  cursor: default;
}
.toc-item.group {
  font-weight: 600;
  color: var(--text-tertiary);
}
.toc-item.current {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 550;
}
.toc-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.toc-tag {
  flex: none;
  font-size: var(--text-2xs);
  font-weight: 500;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  color: var(--accent-text);
}
.toc-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 100%;
  min-height: 120px;
  padding: 16px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.toc-retry {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
}
.toc-retry:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  padding: 8px 10px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}
.toc-pg {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-secondary);
  flex: none;
}
.toc-pg:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-pg:disabled {
  opacity: 0.35;
  cursor: default;
}
.toc-page-info {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.toc-goto {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 4px;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
}
.toc-page-input {
  width: 40px;
  height: 24px;
  padding: 0 4px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-control);
  color: var(--text-primary);
  font-size: var(--text-2xs);
  text-align: center;
  outline: none;
  user-select: text;
}
.toc-page-input:focus {
  border-color: var(--accent);
}
.toc-spacer {
  flex: 1;
}
.toc-locate {
  width: 28px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-secondary);
  flex: none;
}
.toc-locate:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.toc-locate:disabled {
  opacity: 0.35;
  cursor: default;
}
</style>
