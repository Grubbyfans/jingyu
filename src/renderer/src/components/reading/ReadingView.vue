<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { useReadingStore } from '../../stores/reading'
import { COPY } from '@shared/copy'
import type { ReaderChapter } from '@shared/types'

const reading = useReadingStore()

const scroller = ref<HTMLElement>()
const content = ref<HTMLElement>()

interface Para {
  off: number
  text: string
}

const blocks = computed(() =>
  reading.chapters.map((chapter) => ({ chapter, paras: splitParas(chapter.content) }))
)

function splitParas(source: string): Para[] {
  const out: Para[] = []
  let start = 0
  for (let i = 0; i <= source.length; i++) {
    if (i < source.length && source[i] !== '\n') continue
    const raw = source.slice(start, i)
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (text.trim().length > 0) out.push({ off: start, text })
    start = i + 1
  }
  return out
}

interface PosItem {
  chapter: number
  off: number
  top: number
}

let positions: PosItem[] = []
let raf = 0
let prevBusy = false
let initialDone = false
const nearBottom = ref(false)

function measure(): void {
  const el = scroller.value
  const root = content.value
  if (!el || !root) {
    positions = []
    return
  }
  const base = el.getBoundingClientRect().top - el.scrollTop
  const nodes = root.querySelectorAll<HTMLElement>('.rd-para')
  const next: PosItem[] = []
  nodes.forEach((node) => {
    next.push({
      chapter: Number(node.dataset.chapter),
      off: Number(node.dataset.off),
      top: node.getBoundingClientRect().top - base
    })
  })
  positions = next
}

function currentIndex(): number {
  const el = scroller.value
  if (!el) return -1
  const line = el.scrollTop + 20
  let lo = 0
  let hi = positions.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (positions[mid].top <= line) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

function syncProgress(): void {
  if (!positions.length) return
  const idx = currentIndex()
  if (idx < 0) return
  const item = positions[idx]
  const atBottom = (() => {
    const el = scroller.value
    if (!el) return false
    return el.scrollHeight - el.scrollTop - el.clientHeight < 24
  })()
  if (atBottom) {
    const last = positions[positions.length - 1]
    reading.queueSave(last.chapter, last.off)
    return
  }
  reading.queueSave(item.chapter, item.off)
}

async function loadPrevAnchored(): Promise<void> {
  const el = scroller.value
  if (!el || prevBusy || reading.loadingPrev || reading.reachedStart) return
  prevBusy = true
  const beforeHeight = el.scrollHeight
  const beforeTop = el.scrollTop
  try {
    await reading.loadPrev()
    await nextTick()
    measure()
    const delta = el.scrollHeight - beforeHeight
    if (delta > 0) el.scrollTop = beforeTop + delta
  } finally {
    prevBusy = false
  }
}

function maybeLoad(): void {
  const el = scroller.value
  if (!el) return
  const remain = el.scrollHeight - el.scrollTop - el.clientHeight
  nearBottom.value = remain < 24
  if (remain < 800 && !reading.reachedEnd) void reading.loadNext()
  if (el.scrollTop < 360) void loadPrevAnchored()
}

function onScroll(): void {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    if (!positions.length) measure()
    maybeLoad()
    syncProgress()
  })
}

function scrollToInitial(): void {
  const el = scroller.value
  if (!el) return
  measure()
  const first = reading.chapters[0]
  if (!first) return
  let target = -1
  for (let i = 0; i < positions.length; i++) {
    const item = positions[i]
    if (item.chapter < first.index) continue
    if (item.chapter > first.index) break
    if (item.off <= reading.initialOffset) target = i
    else break
  }
  if (target < 0) {
    target = positions.findIndex((item) => item.chapter === first.index)
  }
  el.scrollTop = target >= 0 ? Math.max(0, positions[target].top - 8) : 0
}

function chapterLabel(chapter: ReaderChapter): string {
  return `${chapter.index + 1} / ${chapter.totalChapters}`
}

const ready = computed(() => reading.inited && reading.chapters.length > 0)

watch(ready, (value) => {
  if (!value || initialDone) return
  initialDone = true
  nextTick(() => {
    scrollToInitial()
    maybeLoad()
  })
})

watch(
  () => reading.chapters.length,
  () => {
    nextTick(() => {
      measure()
    })
  }
)

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  const el = scroller.value
  if (el) {
    resizeObserver = new ResizeObserver(() => measure())
    resizeObserver.observe(el)
  }
  nextTick(() => {
    if (ready.value && !initialDone) {
      initialDone = true
      scrollToInitial()
    }
  })
})

onBeforeUnmount(() => {
  if (raf) cancelAnimationFrame(raf)
  resizeObserver?.disconnect()
  resizeObserver = null
})
</script>

<template>
  <div class="reading-view" data-reading-view>
    <div ref="scroller" class="rd-scroller scroll-thin" data-reading-scroller @scroll="onScroll">
      <div ref="content" class="rd-content">
        <div v-if="reading.loadingPrev" class="rd-hint">
          <span class="rd-spinner" />
          <span>{{ COPY.reading.loadPrev }}</span>
        </div>

        <section
          v-for="block in blocks"
          :key="block.chapter.index"
          class="rd-chapter"
          :data-chapter="block.chapter.index"
        >
          <header class="rd-chapter-head">
            <h2 class="rd-chapter-title">{{ block.chapter.title }}</h2>
            <span class="rd-chapter-no">{{ chapterLabel(block.chapter) }}</span>
          </header>
          <p
            v-for="para in block.paras"
            :key="para.off"
            class="rd-para"
            :data-chapter="block.chapter.index"
            :data-off="para.off"
          >{{ para.text }}</p>
        </section>

        <div v-if="reading.loadingNext" class="rd-hint">
          <span class="rd-spinner" />
          <span>{{ COPY.reading.loadNext }}</span>
        </div>
        <div v-else-if="reading.reachedEnd" class="rd-end">
          <AppIcon name="check" :size="14" />
          <span>{{ COPY.reading.reachedEnd }}</span>
        </div>
        <div class="rd-pad" />
      </div>
    </div>

    <div v-if="reading.loadingInitial" class="rd-gate">
      <span class="rd-spinner" />
      <span>{{ COPY.reading.loading }}</span>
    </div>
    <div v-else-if="reading.error" class="rd-gate">{{ reading.error }}</div>
  </div>
</template>

<style scoped>
.reading-view {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--bg-main);
}
.rd-scroller {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
}
.rd-content {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: 20px var(--content-padding-x) 0;
  min-height: 100%;
}
.rd-chapter {
  padding-top: 10px;
}
.rd-chapter + .rd-chapter {
  margin-top: 18px;
  border-top: 1px solid var(--border-subtle);
}
.rd-chapter-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 10px 0 16px;
}
.rd-chapter-title {
  margin: 0;
  font-size: calc(var(--msg-font-size) + 1px);
  font-weight: 620;
  line-height: 1.5;
  color: var(--text-primary);
}
.rd-chapter-no {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
}
.rd-para {
  margin: 0 0 0.9em;
  font-size: var(--msg-font-size);
  line-height: var(--msg-line-height);
  color: var(--text-primary);
  letter-spacing: 0.01em;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  user-select: text;
}
.rd-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 14px 0;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.rd-spinner {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  border-top-color: var(--text-secondary);
  animation: rd-spin 720ms linear infinite;
}
@keyframes rd-spin {
  to {
    transform: rotate(360deg);
  }
}
.rd-end {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 18px auto 0;
  padding: 6px 14px;
  width: fit-content;
  border-radius: var(--radius-pill);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.rd-pad {
  height: 26px;
}
.rd-gate {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--bg-main);
  color: var(--text-tertiary);
  font-size: var(--text-xs);
}
</style>
