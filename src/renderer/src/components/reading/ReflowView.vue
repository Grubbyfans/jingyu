<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import ReflowDialog from './ReflowDialog.vue'
import { useLibraryStore } from '../../stores/library'
import { useReadingStore } from '../../stores/reading'
import { useReflowStore } from '../../stores/reflow'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'
import { COPY } from '@shared/copy'
import { CONTENT_WIDTHS } from '@shared/constants'
import type {
  PdfBookmark,
  ReflowBlock,
  ReflowChapterContent,
  ReflowChapterMeta,
  ReflowJob,
  ReflowSearchHit,
  ThemeMode
} from '@shared/types'
import { formatBytes, formatDate } from '../../utils/format'

const library = useLibraryStore()
const reading = useReadingStore()
const reflow = useReflowStore()
const settings = useSettingsStore()
const ui = useUiStore()

const book = computed(() => library.activeBook)
const conversation = computed(() => library.activeConversation)
const bookId = computed(() => book.value?.id ?? null)

const scroller = ref<HTMLElement>()
const chapters = ref<ReflowChapterContent[]>([])
const metas = ref<OutlineMeta[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const panel = ref<'outline' | 'search' | 'bookmarks' | null>(null)
const popover = ref<'type' | 'more' | null>(null)
const searchInput = ref<HTMLInputElement>()
const searchQuery = ref('')
const searchHits = ref<ReflowSearchHit[]>([])
const searchBusy = ref(false)
const searchDone = ref(false)
const lowConf = ref(false)
const images = reactive<Record<string, string>>({})
const imageErrors = reactive<Record<string, boolean>>({})
const pendingImages = new Set<string>()
const dialogMode = ref<'regenerate' | 'reocr' | null>(null)
const retryActivePage = ref<number | null>(null)
const retryErrors = reactive<Record<number, string>>({})

interface RetryAnchor {
  chapterIndex: number
  charOffset: number
  title: string
  text: string
  page: number
  offset: number
}

interface PendingRetry {
  jobId: string
  page: number
  anchor: RetryAnchor
  settled: boolean
}

let pendingRetry: PendingRetry | null = null

interface Unit {
  el: HTMLElement
  chapterIndex: number
  charOffset: number
  page: number
  y: number
  text: string
  bbox: [number, number, number, number] | null
}

let positions: Unit[] = []
let raf = 0
let saveTimer: number | null = null
let lastSaved = ''
let initialDone = false
let prevBusy = false
let nextBusy = false
let pendingSave: {
  chapterIndex: number
  charOffset: number
  page: number
  offset: number
} | null = null
const currentUnit = ref<Unit | null>(null)

const status = computed(() => reflow.status(bookId.value))
const totalChapters = computed(() => metas.value.length)
const bookmarks = computed<PdfBookmark[]>(() => conversation.value?.pdfBookmarks ?? [])

type OutlineMeta = ReflowChapterMeta & { level?: number }

interface OutlineRow {
  meta: OutlineMeta
  depth: number
  hasChildren: boolean
  collapsed: boolean
}

const collapsedOutlines = reactive(new Set<number>())

function outlineDepth(meta: OutlineMeta): number {
  return Math.min(6, Math.max(1, Math.floor(Number(meta.level) || 1))) - 1
}

const outlineTree = computed(() => {
  const list = metas.value
  const depths = list.map(outlineDepth)
  const parents = new Map<number, number | null>()
  const hasChildren = new Set<number>()
  const stack: Array<{ id: number; depth: number }> = []
  list.forEach((meta, index) => {
    const depth = depths[index]
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop()
    parents.set(meta.index, stack.length > 0 ? stack[stack.length - 1].id : null)
    stack.push({ id: meta.index, depth })
    if (index + 1 < list.length && depths[index + 1] > depth) hasChildren.add(meta.index)
  })
  return { parents, hasChildren }
})

const outlineRows = computed<OutlineRow[]>(() => {
  const rows: OutlineRow[] = []
  const hidden = new Set<number>()
  const { parents, hasChildren } = outlineTree.value
  for (const meta of metas.value) {
    const parent = parents.get(meta.index)
    if (parent != null && (collapsedOutlines.has(parent) || hidden.has(parent))) {
      hidden.add(meta.index)
      continue
    }
    rows.push({
      meta,
      depth: outlineDepth(meta),
      hasChildren: hasChildren.has(meta.index),
      collapsed: collapsedOutlines.has(meta.index)
    })
  }
  return rows
})

function toggleOutline(id: number): void {
  if (collapsedOutlines.has(id)) collapsedOutlines.delete(id)
  else collapsedOutlines.add(id)
}

function expandOutlineAncestors(chapterIndex: number): void {
  let parent = outlineTree.value.parents.get(chapterIndex) ?? null
  while (parent != null) {
    collapsedOutlines.delete(parent)
    parent = outlineTree.value.parents.get(parent) ?? null
  }
}

const fontStyle = computed(() => ({
  '--rf-font-size': `${settings.settings.fontSize}px`,
  '--rf-line-height': String(settings.settings.lineHeight),
  '--rf-max-width': settings.contentMaxCss
}))

const currentChapterLabel = computed(() => {
  const unit = currentUnit.value
  if (!unit) return ''
  return `${unit.chapterIndex + 1} / ${Math.max(1, totalChapters.value)}`
})

const chapterTitle = computed(() => {
  const unit = currentUnit.value
  if (!unit) return book.value?.title ?? ''
  return metas.value.find((item) => item.index === unit.chapterIndex)?.title ?? book.value?.title ?? ''
})

function splitSegments(block: ReflowBlock): { text: string; low: boolean }[] {
  const text = block.text ?? ''
  if (!lowConf.value || !block.lowSpans || block.lowSpans.length === 0) {
    return text ? [{ text, low: false }] : []
  }
  const spans = [...block.lowSpans].sort((a, b) => a[0] - b[0])
  const out: { text: string; low: boolean }[] = []
  let cursor = 0
  for (const [start, end] of spans) {
    const from = Math.max(cursor, Math.min(start, text.length))
    const to = Math.max(from, Math.min(end, text.length))
    if (from > cursor) out.push({ text: text.slice(cursor, from), low: false })
    if (to > from) out.push({ text: text.slice(from, to), low: true })
    cursor = to
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), low: false })
  return out
}

const chapterOffsetCache = new WeakMap<ReflowBlock[], number[]>()

function chapterOffset(chapter: ReflowChapterContent, index: number): number {
  let offsets = chapterOffsetCache.get(chapter.blocks)
  if (!offsets) {
    offsets = []
    let offset = 0
    for (const block of chapter.blocks) {
      offsets.push(offset)
      offset += (block.text ?? '').length + 1
    }
    offsets.push(offset)
    chapterOffsetCache.set(chapter.blocks, offsets)
  }
  return offsets[index] ?? 0
}

function isDuplicateChapterTitle(
  chapter: ReflowChapterContent,
  block: ReflowBlock,
  index: number
): boolean {
  if (index !== 0 || block.type !== 'heading') return false
  return (block.text ?? '').replace(/\s+/g, '') === chapter.title.replace(/\s+/g, '')
}

function blockTypeLabel(block: ReflowBlock): string {
  if (block.type === 'formula') return COPY.reflow.formulaAlt(block.page)
  if (block.type === 'table') return COPY.reflow.tableAlt(block.page)
  return COPY.reflow.imageAlt(block.page)
}

function ensureImage(imageId: string | undefined): void {
  if (!imageId || !bookId.value) return
  if (images[imageId] || imageErrors[imageId] || pendingImages.has(imageId)) return
  pendingImages.add(imageId)
  void reflow
    .loadImage(bookId.value, imageId)
    .then((value) => {
      if (value) images[imageId] = value
      else imageErrors[imageId] = true
    })
    .catch(() => {
      imageErrors[imageId] = true
    })
    .finally(() => pendingImages.delete(imageId))
}

function hydrateImages(): void {
  for (const chapter of chapters.value) {
    for (const block of chapter.blocks) {
      if (block.imageId) ensureImage(block.imageId)
    }
  }
}

async function loadChapter(index: number): Promise<ReflowChapterContent | null> {
  if (!bookId.value) return null
  return reflow.loadChapter(bookId.value, index)
}

async function initialize(): Promise<void> {
  const currentBook = book.value
  const conv = conversation.value
  if (!currentBook || !conv || !bookId.value) return
  loading.value = true
  error.value = null
  lowConf.value = conv.reflowLowConfidence
  try {
    metas.value = await reflow.loadChapters(bookId.value)
    const target = reading.reflowTarget ?? {
      chapterIndex: conv.reflowChapter,
      charOffset: conv.reflowOffset
    }
    const index = Math.max(0, Math.min(target.chapterIndex, Math.max(0, metas.value.length - 1)))
    const chapter = await loadChapter(index)
    if (!chapter) throw new Error(COPY.reflow.noArtifact)
    chapters.value = [chapter]
    await nextTick()
    hydrateImages()
    measure()
    scrollToTarget(target.chapterIndex, target.charOffset)
    initialDone = true
    scheduleSave()
    void prefetchNeighbors()
  } catch (err) {
    error.value = (err as Error).message || COPY.reflow.modeSwitchFailed
  } finally {
    loading.value = false
  }
}

async function prefetchNeighbors(): Promise<void> {
  if (chapters.value.length === 0) return
  const last = chapters.value[chapters.value.length - 1]
  if (last.index + 1 < metas.value.length) {
    const next = await loadChapter(last.index + 1)
    if (next && !chapters.value.some((item) => item.index === next.index)) {
      chapters.value.push(next)
      await nextTick()
      hydrateImages()
      measure()
    }
  }
}

function measure(): void {
  const el = scroller.value
  const root = el?.querySelector<HTMLElement>('.rf-content')
  if (!el || !root) {
    positions = []
    return
  }
  const base = el.getBoundingClientRect().top - el.scrollTop
  const nodes = root.querySelectorAll<HTMLElement>('.rf-unit')
  const next: Unit[] = []
  nodes.forEach((node) => {
    const chapterIndex = Number(node.dataset.chapter)
    const charOffset = Number(node.dataset.offset)
    if (!Number.isFinite(chapterIndex) || !Number.isFinite(charOffset)) return
    const bboxRaw = node.dataset.bbox
    let bbox: [number, number, number, number] | null = null
    if (bboxRaw) {
      try {
        const parsed = JSON.parse(bboxRaw)
        if (Array.isArray(parsed) && parsed.length === 4) bbox = parsed as [number, number, number, number]
      } catch {
        bbox = null
      }
    }
    next.push({
      el: node,
      chapterIndex,
      charOffset,
      page: Number(node.dataset.page) || 0,
      y: Number(node.dataset.y) || 0,
      text: node.dataset.text ?? '',
      bbox
    })
  })
  positions = next
}

function currentIndex(): number {
  const el = scroller.value
  if (!el) return -1
  const line = el.scrollTop + 32
  let lo = 0
  let hi = positions.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const top = positions[mid].el.offsetTop
    if (top <= line) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

function onScroll(): void {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    const el = scroller.value
    if (!el || loading.value) return
    if (positions.length === 0) measure()
    const index = currentIndex()
    if (index >= 0) {
      currentUnit.value = positions[index]
      scheduleSave()
    }
    const remain = el.scrollHeight - el.scrollTop - el.clientHeight
    if (remain < 900 && chapters.value.length > 0) void loadNext()
    if (el.scrollTop < 420) void loadPrevAnchored()
  })
}

async function loadNext(): Promise<void> {
  if (nextBusy || chapters.value.length === 0) return
  const last = chapters.value[chapters.value.length - 1]
  if (last.index + 1 >= metas.value.length) return
  nextBusy = true
  try {
    const chapter = await loadChapter(last.index + 1)
    if (!chapter) return
    if (!chapters.value.some((item) => item.index === chapter.index)) {
      chapters.value.push(chapter)
      await nextTick()
      hydrateImages()
      measure()
    }
  } finally {
    nextBusy = false
  }
}

async function loadPrevAnchored(): Promise<void> {
  if (prevBusy || chapters.value.length === 0) return
  const first = chapters.value[0]
  if (first.index <= 0) return
  const el = scroller.value
  if (!el) return
  prevBusy = true
  const beforeHeight = el.scrollHeight
  const beforeTop = el.scrollTop
  try {
    const chapter = await loadChapter(first.index - 1)
    if (!chapter) return
    if (!chapters.value.some((item) => item.index === chapter.index)) {
      chapters.value.unshift(chapter)
      await nextTick()
      hydrateImages()
      measure()
      const delta = el.scrollHeight - beforeHeight
      if (delta > 0) el.scrollTop = beforeTop + delta
    }
  } finally {
    prevBusy = false
  }
}

function scrollToTarget(chapterIndex: number, charOffset: number): void {
  const el = scroller.value
  if (!el) return
  measure()
  let target: Unit | null = null
  for (const unit of positions) {
    if (unit.chapterIndex < chapterIndex) continue
    if (unit.chapterIndex > chapterIndex) break
    if (unit.charOffset <= charOffset) target = unit
    else break
  }
  if (!target) {
    target =
      positions.find((unit) => unit.chapterIndex === chapterIndex) ??
      positions.find((unit) => unit.chapterIndex > chapterIndex) ??
      null
  }
  if (target) el.scrollTop = Math.max(0, target.el.offsetTop - 16)
  currentUnit.value = target
}

async function jumpTo(chapterIndex: number, charOffset: number): Promise<void> {
  panel.value = null
  popover.value = null
  const exists = chapters.value.some((chapter) => chapter.index === chapterIndex)
  if (!exists) {
    const chapter = await loadChapter(chapterIndex)
    if (!chapter) {
      ui.toast(COPY.reflow.noArtifact, 'error')
      return
    }
    chapters.value = [chapter]
    await nextTick()
    hydrateImages()
  }
  scrollToTarget(chapterIndex, charOffset)
}

function scheduleSave(): void {
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = null
    void flushSave()
  }, 550)
}

async function flushSave(): Promise<void> {
  const unit = currentUnit.value
  if (!unit) return
  const key = `${unit.chapterIndex}:${unit.charOffset}`
  if (key === lastSaved) return
  lastSaved = key
  pendingSave = {
    chapterIndex: unit.chapterIndex,
    charOffset: unit.charOffset,
    page: unit.page,
    offset: unit.y
  }
  await reading.saveReflowProgress(
    unit.chapterIndex,
    unit.charOffset,
    unit.page,
    unit.y,
    lowConf.value
  )
  pendingSave = null
}

function currentAnchor(): { chapterIndex: number; charOffset: number; page: number; offset: number } | null {
  const unit = currentUnit.value
  if (!unit) {
    const chapter = chapters.value[0]
    const block = chapter?.blocks.find((item) => item.page != null && item.type !== 'missing')
    if (!chapter || !block || block.page == null) return null
    return {
      chapterIndex: chapter.index,
      charOffset: chapterOffset(chapter, 0),
      page: block.page,
      offset: block.bbox?.[1] ?? 0.2
    }
  }
  return {
    chapterIndex: unit.chapterIndex,
    charOffset: unit.charOffset,
    page: unit.page,
    offset: unit.y
  }
}

async function openOriginal(block?: ReflowBlock, chapterIndex?: number, charOffset?: number): Promise<void> {
  const anchor = currentAnchor()
  if (!anchor) return
  const targetBlock = block
  const page = targetBlock?.page ?? anchor.page
  const y = targetBlock?.bbox?.[1] ?? anchor.offset
  const highlight =
    targetBlock?.bbox && targetBlock.bbox[2] > 0.01
      ? { x: targetBlock.bbox[0], y: targetBlock.bbox[1], width: targetBlock.bbox[2], height: targetBlock.bbox[3] }
      : {
          x: 0.05,
          y: Math.max(0, Math.min(y - 0.008, 0.96)),
          width: 0.9,
          height: 0.032
        }
  reading.viewOriginal(
    {
      chapterIndex: chapterIndex ?? anchor.chapterIndex,
      charOffset: charOffset ?? anchor.charOffset,
      page,
      offset: y
    },
    highlight,
    { chapterIndex: anchor.chapterIndex, charOffset: anchor.charOffset }
  )
  await flushSave()
}

async function switchToOriginal(): Promise<void> {
  const anchor = currentAnchor()
  if (!anchor) return
  await flushSave()
  await reading.switchMode('original', anchor)
}

function captureRetryAnchor(): RetryAnchor | null {
  const anchor = currentAnchor()
  if (!anchor) return null
  const meta = metas.value.find((item) => item.index === anchor.chapterIndex)
  const unit = currentUnit.value
  const text = unit && unit.text !== COPY.reflow.missingTitle ? unit.text : ''
  return {
    chapterIndex: anchor.chapterIndex,
    charOffset: anchor.charOffset,
    title: meta?.title ?? '',
    text,
    page: anchor.page,
    offset: anchor.offset
  }
}

function resetImageState(): void {
  for (const key of Object.keys(images)) delete images[key]
  for (const key of Object.keys(imageErrors)) delete imageErrors[key]
  pendingImages.clear()
}

function resolveRetryChapter(anchor: RetryAnchor): { index: number; matchedTitle: boolean } {
  const list = metas.value
  if (list.length === 0) return { index: anchor.chapterIndex, matchedTitle: false }
  if (anchor.title) {
    const byTitle = list.find((item) => item.title === anchor.title)
    if (byTitle) return { index: byTitle.index, matchedTitle: true }
  }
  const containing = list.filter(
    (item) => item.startPage <= anchor.page && item.endPage >= anchor.page
  )
  if (containing.length > 0) {
    const nearest = containing.reduce((best, item) => {
      const distance = Math.abs(item.startPage - anchor.page)
      const bestDistance = Math.abs(best.startPage - anchor.page)
      return distance < bestDistance ? item : best
    })
    return { index: nearest.index, matchedTitle: false }
  }
  const nearest = list.reduce((best, item) => {
    const distance = Math.abs(item.startPage - anchor.page)
    const bestDistance = Math.abs(best.startPage - anchor.page)
    return distance < bestDistance ? item : best
  })
  return { index: nearest.index, matchedTitle: false }
}

async function reloadAfterRetry(pending: PendingRetry): Promise<void> {
  if (!bookId.value) return
  const targetBookId = bookId.value
  reflow.invalidateContent(targetBookId)
  resetImageState()
  try {
    metas.value = await reflow.loadChapters(targetBookId)
    const resolved = resolveRetryChapter(pending.anchor)
    const chapter = await loadChapter(resolved.index)
    if (!chapter) throw new Error(COPY.reflow.noArtifact)
    chapters.value = [chapter]
    await nextTick()
    hydrateImages()
    measure()

    const normalized = pending.anchor.text.replace(/\s+/g, '').slice(0, 24)
    let matchedUnit: Unit | null = null
    if (
      resolved.matchedTitle &&
      pending.anchor.chapterIndex === chapter.index &&
      normalized.length >= 4
    ) {
      matchedUnit =
        positions.find(
          (unit) =>
            unit.chapterIndex === chapter.index &&
            unit.text !== COPY.reflow.missingTitle &&
            unit.text.replace(/\s+/g, '').includes(normalized)
        ) ?? null
    }
    let adjusted = !resolved.matchedTitle
    if (matchedUnit) {
      const el = scroller.value
      if (el) el.scrollTop = Math.max(0, matchedUnit.el.offsetTop - 16)
      currentUnit.value = matchedUnit
    } else {
      const exact =
        pending.anchor.chapterIndex === chapter.index &&
        positions.some(
          (unit) =>
            unit.chapterIndex === chapter.index &&
            unit.charOffset === pending.anchor.charOffset
        )
      if (!exact) adjusted = true
      scrollToTarget(
        resolved.matchedTitle ? pending.anchor.chapterIndex : chapter.index,
        resolved.matchedTitle ? pending.anchor.charOffset : 0
      )
    }
    initialDone = true
    scheduleSave()
    ui.toast(
      adjusted
        ? COPY.reflow.retrySuccessAdjusted(pending.page)
        : COPY.reflow.retrySuccess(pending.page),
      'success',
      4200
    )
  } catch (err) {
    ui.toast((err as Error).message, 'error', 5200)
  }
}

async function finishRetry(job: ReflowJob): Promise<void> {
  if (!pendingRetry || pendingRetry.settled || job.id !== pendingRetry.jobId) return
  pendingRetry.settled = true
  const pending = pendingRetry
  pendingRetry = null
  retryActivePage.value = null
  if (job.status === 'completed') {
    await reloadAfterRetry(pending)
    return
  }
  if (job.status === 'canceled') {
    ui.toast(COPY.reflow.retryCanceled)
    return
  }
  const message = job.error || COPY.reflow.retryFailed
  retryErrors[pending.page] = message
  ui.toast(COPY.reflow.retryStillFailed(pending.page), 'error', 5200)
}

async function retryPage(page: number): Promise<void> {
  const currentBook = bookId.value
  if (!currentBook || retryActivePage.value !== null) return
  const anchor = captureRetryAnchor()
  if (!anchor) return
  delete retryErrors[page]
  retryActivePage.value = page
  try {
    const job = await reflow.retryPages(currentBook, [page])
    if (!job) {
      retryActivePage.value = null
      return
    }
    pendingRetry = { jobId: job.id, page, anchor, settled: false }
    const latest = await reflow.refreshStatus(currentBook)
    const latestJob = latest.job
    if (
      latestJob &&
      latestJob.id === job.id &&
      latestJob.status !== 'queued' &&
      latestJob.status !== 'running' &&
      latestJob.status !== 'paused'
    ) {
      await finishRetry(latestJob)
    }
  } catch (err) {
    pendingRetry = null
    retryActivePage.value = null
    const message = (err as Error).message || COPY.reflow.retryFailed
    retryErrors[page] = message
    ui.toast(COPY.reflow.retryPageFailed(message), 'error', 5000)
  }
}

function togglePanel(next: 'outline' | 'search' | 'bookmarks'): void {
  popover.value = null
  panel.value = panel.value === next ? null : next
  if (panel.value === 'search') {
    nextTick(() => searchInput.value?.focus())
  }
}

function togglePopover(next: 'type' | 'more'): void {
  panel.value = null
  popover.value = popover.value === next ? null : next
}

async function runSearch(): Promise<void> {
  const keyword = searchQuery.value.trim()
  if (!keyword || !bookId.value || searchBusy.value) return
  searchBusy.value = true
  searchDone.value = false
  try {
    searchHits.value = await window.api.reflow.search(bookId.value, keyword)
    searchDone.value = true
  } catch (err) {
    ui.toast((err as Error).message, 'error')
  } finally {
    searchBusy.value = false
  }
}

async function addBookmark(): Promise<void> {
  const conv = conversation.value
  const anchor = currentAnchor()
  if (!conv || !anchor) return
  const label = (currentUnit.value?.text || chapterTitle.value || `第 ${anchor.page + 1} 页`).slice(0, 40)
  const entry: PdfBookmark = {
    id: `bm-${Date.now()}-${Math.floor(anchor.offset * 1000)}`,
    page: anchor.page,
    offset: Math.min(0.95, anchor.offset),
    label,
    createdAt: Date.now(),
    reflowChapter: anchor.chapterIndex,
    reflowOffset: anchor.charOffset
  }
  const next = conv.pdfBookmarks
    .filter(
      (item) =>
        !(
          item.page === entry.page &&
          Math.abs(item.offset - entry.offset) < 0.003 &&
          (item.reflowChapter ?? 0) === entry.reflowChapter
        )
    )
    .concat(entry)
    .sort((a, b) => a.page - b.page || a.offset - b.offset)
  await saveBookmarks(next)
  ui.toast(COPY.reflow.bookmarkAdded, 'success')
}

async function saveBookmarks(next: PdfBookmark[]): Promise<void> {
  const conv = conversation.value
  if (!conv) return
  try {
    const updated = await window.api.pdf.saveBookmarks(conv.id, next)
    library.applyConversation(updated)
  } catch (err) {
    ui.toast((err as Error).message, 'error')
  }
}

async function removeBookmark(id: string): Promise<void> {
  const conv = conversation.value
  if (!conv) return
  await saveBookmarks(conv.pdfBookmarks.filter((item) => item.id !== id))
  ui.toast(COPY.reflow.bookmarkRemoved)
}

function jumpBookmark(bookmark: PdfBookmark): void {
  if (bookmark.reflowChapter != null && bookmark.reflowOffset != null) {
    void jumpTo(bookmark.reflowChapter, bookmark.reflowOffset)
  } else {
    void jumpToByPage(bookmark.page)
  }
}

async function jumpToByPage(page: number): Promise<void> {
  if (!bookId.value) return
  try {
    const anchor = await reflow.locate(bookId.value, page, 0)
    await jumpTo(anchor.chapterIndex, anchor.charOffset)
  } catch (err) {
    ui.toast((err as Error).message, 'error')
  }
}

async function updateLowConfidence(value: boolean): Promise<void> {
  lowConf.value = value
  const anchor = currentAnchor()
  if (anchor) {
    await reading.saveReflowProgress(
      anchor.chapterIndex,
      anchor.charOffset,
      anchor.page,
      anchor.offset,
      value
    )
  }
  ui.toast(value ? COPY.reflow.lowConfidence : COPY.reflow.lowConfidenceHint, 'info')
}

async function updateFont(delta: number): Promise<void> {
  const value = Math.max(14, Math.min(30, settings.settings.fontSize + delta))
  await settings.update({ fontSize: value })
  await nextTick()
  measure()
}

async function updateLine(delta: number): Promise<void> {
  const value = Math.max(1.3, Math.min(2.4, Math.round((settings.settings.lineHeight + delta) * 10) / 10))
  await settings.update({ lineHeight: value })
  await nextTick()
  measure()
}

async function setWidth(key: (typeof CONTENT_WIDTHS)[number]['key']): Promise<void> {
  await settings.update({ contentWidth: key })
  await nextTick()
  measure()
}

async function setTheme(theme: ThemeMode): Promise<void> {
  await settings.update({ theme })
}

async function exportEpub(): Promise<void> {
  popover.value = null
  const current = status.value
  if (!current?.hasArtifact) return
  if (current.rangeStart > 0 || current.rangeEnd < (book.value?.pageCount ?? 0) - 1) {
    const ok = await ui.confirm({
      title: COPY.reflow.exportTitle,
      message: COPY.reflow.exportPartial,
      confirmText: COPY.reflow.moreExport
    })
    if (!ok) return
  }
  try {
    const result = await window.api.reflow.exportEpub(current.bookId)
    if (!result.path) {
      ui.toast(COPY.reflow.exportCanceled)
      return
    }
    ui.toast(COPY.reflow.exportDone(result.path), 'success', 6500)
  } catch (err) {
    ui.toast((err as Error).message, 'error', 5200)
  }
}

async function cleanupOcr(): Promise<void> {
  popover.value = null
  const current = status.value
  if (!current) return
  const ok = await ui.confirm({
    title: COPY.reflow.cleanupOcrTitle,
    message: COPY.reflow.cleanupOcrMessage(formatBytes(current.ocrBytes)),
    confirmText: COPY.reflow.moreCleanOcr,
    danger: true
  })
  if (!ok) return
  try {
    await window.api.reflow.cleanupOcr(current.bookId)
    await reflow.refreshStatus(current.bookId)
    ui.toast(COPY.reflow.cleanupDone, 'success')
  } catch (err) {
    ui.toast((err as Error).message, 'error', 5200)
  }
}

async function cleanupArtifacts(): Promise<void> {
  popover.value = null
  const current = status.value
  if (!current) return
  const ok = await ui.confirm({
    title: COPY.reflow.cleanupArtifactsTitle,
    message: COPY.reflow.cleanupArtifactsMessage(formatBytes(current.bytes)),
    confirmText: COPY.reflow.moreCleanArtifacts,
    danger: true
  })
  if (!ok) return
  const anchor = currentAnchor()
  try {
    await window.api.reflow.cleanupArtifacts(current.bookId)
    reflow.invalidate(current.bookId)
    await reflow.refreshStatus(current.bookId)
    try {
      await library.refreshConversations()
    } catch {
      /* 列表刷新失败不阻断返回原版 */
    }
    ui.toast(COPY.reflow.cleanupArtifactsDone, 'success')
    const conv = conversation.value
    const switched = anchor
      ? await reading.switchMode('original', anchor)
      : conv
        ? await reading.switchMode('original', {
            chapterIndex: conv.reflowChapter,
            charOffset: conv.reflowOffset,
            page: conv.pdfPage,
            offset: conv.pdfOffset
          })
        : false
    if (!switched) await reading.leave()
  } catch (err) {
    ui.toast((err as Error).message, 'error', 5200)
  }
}

function openBookSettings(): void {
  popover.value = null
  ui.openSettings('documents')
}

async function backToOriginalFallback(): Promise<void> {
  const conv = conversation.value
  if (!conv) return
  await reading.switchMode('original', {
    chapterIndex: conv.reflowChapter,
    charOffset: conv.reflowOffset,
    page: conv.pdfPage,
    offset: conv.pdfOffset
  })
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (panel.value) {
    panel.value = null
    event.stopPropagation()
    return
  }
  if (popover.value) {
    popover.value = null
    event.stopPropagation()
  }
}

watch(
  () => status.value?.job,
  (job) => {
    if (!job || !pendingRetry || job.id !== pendingRetry.jobId) return
    if (job.status === 'queued' || job.status === 'running' || job.status === 'paused') return
    void finishRetry(job)
  }
)

watch(bookId, () => {
  pendingRetry = null
  retryActivePage.value = null
  for (const key of Object.keys(retryErrors)) delete retryErrors[Number(key)]
})

watch(
  () => conversation.value?.reflowLowConfidence,
  (value) => {
    if (value !== undefined) lowConf.value = value
  }
)

watch(
  () => currentUnit.value?.chapterIndex,
  (chapterIndex) => {
    if (chapterIndex != null) expandOutlineAncestors(chapterIndex)
  }
)

function onResize(): void {
  measure()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true)
  const el = scroller.value
  if (el) {
    resizeObserver = new ResizeObserver(() => measure())
    resizeObserver.observe(el)
  }
  void initialize()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  resizeObserver?.disconnect()
  resizeObserver = null
  if (raf) cancelAnimationFrame(raf)
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  void flushSave()
  window.removeEventListener('resize', onResize)
})

window.addEventListener('resize', onResize)
</script>

<template>
  <div class="rf-reader" :style="fontStyle" data-reflow-reader>
    <div class="rf-toolbar no-drag">
      <div class="rf-group">
        <div class="rf-mode">
          <button class="rf-mode-btn" data-reflow-original @click="switchToOriginal">
            {{ COPY.reflow.modeOriginal }}
          </button>
          <button class="rf-mode-btn on">{{ COPY.reflow.modeReflow }}</button>
        </div>
      </div>

      <div class="rf-group">
        <button class="rf-btn" :class="{ on: panel === 'outline' }" data-reflow-outline v-tip="COPY.reflow.toolbarOutline" @click="togglePanel('outline')">
          <AppIcon name="listTree" :size="15" />
        </button>
        <button class="rf-btn" :class="{ on: panel === 'search' }" data-reflow-search v-tip="COPY.reflow.toolbarSearch" @click="togglePanel('search')">
          <AppIcon name="search" :size="15" />
        </button>
        <button
          class="rf-btn"
          :class="{ on: panel === 'bookmarks', has: bookmarks.length > 0 }"
          data-reflow-bookmarks
          v-tip="COPY.reflow.toolbarBookmarks"
          @click="togglePanel('bookmarks')"
        >
          <AppIcon name="bookmark" :size="15" />
        </button>
      </div>

      <div class="rf-group">
        <button class="rf-btn" :class="{ on: popover === 'type' }" data-reflow-type v-tip="COPY.reflow.toolbarType" @click="togglePopover('type')">
          <span class="rf-aa">Aa</span>
        </button>
        <button class="rf-btn" v-tip="COPY.reflow.toolbarOriginal" data-reflow-view-original @click="openOriginal()">
          <AppIcon name="fileText" :size="15" />
        </button>
        <button class="rf-btn" :class="{ on: popover === 'more' }" data-reflow-more v-tip="COPY.reflow.toolbarMore" @click="togglePopover('more')">
          <AppIcon name="more" :size="16" />
        </button>
      </div>

      <div class="rf-position">
        <span class="rf-chapter-label">{{ currentChapterLabel }}</span>
      </div>
    </div>

    <div ref="scroller" class="rf-scroller scroll-thin" tabindex="0" @scroll.passive="onScroll">
      <div class="rf-content">
        <div v-if="loading" class="rf-loading">{{ COPY.pdf.loading }}</div>
        <div v-else-if="error" class="rf-error-card">
          <div class="rf-error-title">{{ COPY.reflow.modeSwitchFailed }}</div>
          <div class="rf-error-body">{{ error }}</div>
          <button class="btn sm" @click="backToOriginalFallback">{{ COPY.reflow.modeOriginal }}</button>
        </div>
        <template v-else>
          <section v-for="chapter in chapters" :key="chapter.index" class="rf-chapter">
            <h1 class="rf-chapter-title">{{ chapter.title }}</h1>
            <template v-for="(block, index) in chapter.blocks" :key="`${chapter.index}-${index}`">
              <h2
                v-if="block.type === 'heading'"
                class="rf-unit rf-heading"
                :class="[`lv-${Math.min(block.level ?? 2, 3)}`, { 'rf-title-dup': isDuplicateChapterTitle(chapter, block, index) }]"
                :data-chapter="chapter.index"
                :data-offset="chapterOffset(chapter, index)"
                :data-page="block.page"
                :data-y="block.bbox?.[1] ?? 0"
                :data-text="block.text ?? ''"
                :data-bbox="block.bbox ? JSON.stringify(block.bbox) : undefined"
              >
                <span
                  v-for="(segment, segIndex) in splitSegments(block)"
                  :key="segIndex"
                  :class="{ 'rf-low': segment.low }"
                >{{ segment.text }}</span>
              </h2>

              <p
                v-else-if="block.type === 'paragraph'"
                class="rf-unit rf-para"
                :data-chapter="chapter.index"
                :data-offset="chapterOffset(chapter, index)"
                :data-page="block.page"
                :data-y="block.bbox?.[1] ?? 0"
                :data-text="block.text ?? ''"
                :data-bbox="block.bbox ? JSON.stringify(block.bbox) : undefined"
              >
                <span
                  v-for="(segment, segIndex) in splitSegments(block)"
                  :key="segIndex"
                  :class="{ 'rf-low': segment.low }"
                >{{ segment.text }}</span>
              </p>

              <figure
                v-else-if="block.type === 'image' || block.type === 'formula' || block.type === 'table'"
                class="rf-unit rf-figure"
                :class="block.type"
                :data-chapter="chapter.index"
                :data-offset="chapterOffset(chapter, index)"
                :data-page="block.page"
                :data-y="block.bbox?.[1] ?? 0"
                :data-text="blockTypeLabel(block)"
                :data-bbox="block.bbox ? JSON.stringify(block.bbox) : undefined"
              >
                <button class="rf-figure-frame" @click="openOriginal(block, chapter.index, chapterOffset(chapter, index))">
                  <img
                    v-if="block.imageId && images[block.imageId]"
                    :src="images[block.imageId]"
                    :alt="blockTypeLabel(block)"
                    loading="lazy"
                  />
                  <span v-else-if="block.imageId && imageErrors[block.imageId]" class="rf-figure-fail">
                    {{ COPY.reflow.imageFailed }} · {{ COPY.reflow.viewOriginal }}
                  </span>
                  <span v-else class="rf-figure-loading">{{ COPY.pdf.rendering }}</span>
                </button>
                <figcaption>
                  <span>{{ blockTypeLabel(block) }}</span>
                  <button class="rf-link" @click="openOriginal(block, chapter.index, chapterOffset(chapter, index))">
                    {{ COPY.reflow.viewOriginal }}
                  </button>
                </figcaption>
              </figure>

              <div
                v-else
                class="rf-unit rf-missing"
                :data-chapter="chapter.index"
                :data-offset="chapterOffset(chapter, index)"
                :data-page="block.page"
                :data-y="block.bbox?.[1] ?? 0"
                :data-text="COPY.reflow.missingTitle"
                :data-bbox="block.bbox ? JSON.stringify(block.bbox) : undefined"
              >
                <div class="rf-missing-head">
                  <AppIcon name="info" :size="15" />
                  <span>{{ COPY.reflow.missingTitle }} · {{ COPY.reflow.missingPage(block.page) }}</span>
                </div>
                <div class="rf-missing-body">{{ COPY.reflow.missingBody }}</div>
                <div class="rf-missing-actions">
                  <button class="btn sm" @click="openOriginal(block, chapter.index, chapterOffset(chapter, index))">
                    {{ COPY.reflow.viewOriginal }}
                  </button>
                  <button
                    class="btn sm"
                    data-reflow-retry-page
                    :data-page="block.page"
                    :disabled="retryActivePage !== null"
                    @click="retryPage(block.page)"
                  >
                    {{ retryActivePage === block.page ? COPY.reflow.retryingPage : COPY.reflow.retryThisPage }}
                  </button>
                </div>
                <div v-if="retryErrors[block.page]" class="rf-missing-retry-error" data-reflow-retry-error>
                  {{ COPY.reflow.retryPageFailed(retryErrors[block.page]) }}
                </div>
              </div>
            </template>
          </section>
          <div class="rf-end">{{ COPY.reflow.jobCompleted }}</div>
        </template>
      </div>
    </div>

    <transition name="fade">
      <aside v-if="panel" class="rf-panel" @mousedown.stop>
        <div class="rf-panel-head">
          <span>{{ panel === 'outline' ? COPY.reflow.toolbarOutline : panel === 'search' ? COPY.reflow.toolbarSearch : COPY.reflow.toolbarBookmarks }}</span>
          <button class="rf-close" @click="panel = null"><AppIcon name="close" :size="14" /></button>
        </div>

        <div v-if="panel === 'outline'" class="rf-list scroll-thin">
          <div v-if="metas.length === 0" class="rf-empty">{{ COPY.reflow.outlineEmpty }}</div>
          <div
            v-for="row in outlineRows"
            :key="row.meta.index"
            class="rf-outline-row"
            :style="{ paddingLeft: `${6 + row.depth * 14}px` }"
          >
            <button
              v-if="row.hasChildren"
              class="rf-outline-toggle"
              :aria-label="COPY.pdf.outlineLevel"
              :aria-expanded="!row.collapsed"
              @click.stop="toggleOutline(row.meta.index)"
            >
              <AppIcon :name="row.collapsed ? 'chevronRight' : 'chevronDown'" :size="12" />
            </button>
            <span v-else class="rf-outline-toggle spacer" />
            <button
              class="rf-outline-label"
              :class="{ current: currentUnit?.chapterIndex === row.meta.index, 'rf-outline-top': row.depth === 0 }"
              :data-level="row.depth + 1"
              @click="jumpTo(row.meta.index, 0)"
            >
              <span class="rf-outline-title">{{ row.meta.title }}</span>
              <span class="rf-outline-page">{{ row.meta.startPage + 1 }}</span>
            </button>
          </div>
        </div>

        <div v-else-if="panel === 'search'" class="rf-search">
          <div class="rf-search-row">
            <input
              ref="searchInput"
              v-model="searchQuery"
              class="rf-search-input"
              :placeholder="COPY.reflow.searchPlaceholder"
              spellcheck="false"
              @keydown.enter.prevent="runSearch"
            />
            <button class="btn sm" :disabled="searchBusy" @click="runSearch">
              {{ searchBusy ? COPY.pdf.searching : COPY.reflow.toolbarSearch }}
            </button>
          </div>
          <div class="rf-search-meta">
            <span v-if="searchDone">{{ COPY.reflow.searchResultCount(searchHits.length) }}</span>
            <span v-else>{{ COPY.reflow.searchHint }}</span>
          </div>
          <div class="rf-list scroll-thin">
            <div v-if="searchDone && searchHits.length === 0" class="rf-empty">
              {{ COPY.reflow.searchEmpty }}
            </div>
            <button
              v-for="(hit, index) in searchHits"
              :key="`${hit.chapterIndex}-${hit.offset}-${index}`"
              class="rf-search-hit"
              @click="jumpTo(hit.chapterIndex, hit.offset)"
            >
              <span class="rf-hit-title">{{ hit.title }} · {{ COPY.reflow.bookmarkPage(hit.page) }}</span>
              <span class="rf-hit-snippet">{{ hit.snippet }}</span>
            </button>
          </div>
        </div>

        <div v-else class="rf-bookmarks">
          <button class="btn sm rf-bookmark-add" :disabled="!currentUnit" @click="addBookmark">
            <AppIcon name="bookmark" :size="13" />
            {{ COPY.reflow.bookmarkAdd }}
          </button>
          <div v-if="bookmarks.length === 0" class="rf-empty">{{ COPY.reflow.bookmarksEmpty }}</div>
          <div v-for="bookmark in bookmarks" :key="bookmark.id" class="rf-bookmark-item">
            <button class="rf-bookmark-main" @click="jumpBookmark(bookmark)">
              <span class="rf-bookmark-label">{{ bookmark.label }}</span>
              <span class="rf-bookmark-page">{{ COPY.reflow.bookmarkPage(bookmark.page) }}</span>
            </button>
            <button class="rf-bookmark-del" :aria-label="COPY.reflow.bookmarkDelete" @click="removeBookmark(bookmark.id)">
              <AppIcon name="trash" :size="13" />
            </button>
          </div>
        </div>
      </aside>
    </transition>

    <Teleport to="body">
      <div v-if="popover" class="rf-pop-layer" @mousedown.self="popover = null">
        <div class="rf-pop" :class="popover" @mousedown.stop>
          <template v-if="popover === 'type'">
            <div class="rf-pop-title">{{ COPY.reflow.typeTitle }}</div>
            <div class="rf-row">
              <span>{{ COPY.reflow.typeFont }}</span>
              <div class="rf-row-ctrl">
                <button class="rf-mini" @click="updateFont(-1)">−</button>
                <span class="rf-value">{{ settings.settings.fontSize }}px</span>
                <button class="rf-mini" @click="updateFont(1)">＋</button>
              </div>
            </div>
            <div class="rf-row">
              <span>{{ COPY.reflow.typeLine }}</span>
              <div class="rf-row-ctrl">
                <button class="rf-mini" @click="updateLine(-0.1)">−</button>
                <span class="rf-value">{{ settings.settings.lineHeight.toFixed(1) }}</span>
                <button class="rf-mini" @click="updateLine(0.1)">＋</button>
              </div>
            </div>
            <div class="rf-row">
              <span>{{ COPY.reflow.typeWidth }}</span>
              <div class="rf-chip-row">
                <button
                  v-for="item in CONTENT_WIDTHS"
                  :key="item.key"
                  class="rf-chip"
                  :class="{ on: settings.settings.contentWidth === item.key }"
                  @click="setWidth(item.key)"
                >
                  {{ item.label }}
                </button>
              </div>
            </div>
            <div class="rf-row">
              <span>{{ COPY.reflow.typeTheme }}</span>
              <div class="rf-chip-row">
                <button class="rf-chip" :class="{ on: settings.settings.theme === 'system' }" @click="setTheme('system')">
                  跟随系统
                </button>
                <button class="rf-chip" :class="{ on: settings.settings.theme === 'light' }" @click="setTheme('light')">
                  浅色
                </button>
                <button class="rf-chip" :class="{ on: settings.settings.theme === 'dark' }" @click="setTheme('dark')">
                  深色
                </button>
              </div>
            </div>
          </template>

          <template v-else>
            <div class="rf-pop-title">{{ COPY.reflow.moreTitle }}</div>
            <button class="rf-menu-item" @click="updateLowConfidence(!lowConf)">
              <span class="rf-menu-label">{{ COPY.reflow.lowConfidence }}</span>
              <span class="rf-menu-hint">{{ lowConf ? '开' : '关' }}</span>
            </button>
            <div class="rf-menu-sep" />
            <button class="rf-menu-item" @click="exportEpub">
              <span class="rf-menu-label">{{ COPY.reflow.moreExport }}</span>
              <span class="rf-menu-hint">{{ status ? formatBytes(status.bytes) : '' }}</span>
            </button>
            <button class="rf-menu-item" @click="popover = null; dialogMode = 'regenerate'">
              <span class="rf-menu-label">{{ COPY.reflow.moreRegenerate }}</span>
            </button>
            <button class="rf-menu-item" @click="popover = null; dialogMode = 'reocr'">
              <span class="rf-menu-label">{{ COPY.reflow.moreOcr }}</span>
            </button>
            <div class="rf-menu-sep" />
            <button class="rf-menu-item" @click="openBookSettings">
              <span class="rf-menu-label">{{ COPY.reflow.moreData }}</span>
              <span class="rf-menu-hint">{{ status ? formatBytes(status.bytes + status.ocrBytes) : '' }}</span>
            </button>
            <button class="rf-menu-item" @click="cleanupOcr">
              <span class="rf-menu-label">{{ COPY.reflow.moreCleanOcr }}</span>
            </button>
            <button class="rf-menu-item danger" @click="cleanupArtifacts">
              <span class="rf-menu-label">{{ COPY.reflow.moreCleanArtifacts }}</span>
            </button>
            <div v-if="status?.artifactAt" class="rf-menu-foot">
              {{ COPY.reflow.dataGeneratedAt(formatDate(status.artifactAt)) }}
            </div>
          </template>
        </div>
      </div>
    </Teleport>

    <ReflowDialog
      v-if="dialogMode && book && bookId"
      :book-id="bookId"
      :page-count="book.pageCount"
      :current-page="currentUnit?.page ?? 0"
      :mode="dialogMode"
      @close="dialogMode = null"
      @started="dialogMode = null"
    />
  </div>
</template>

<style scoped>
.rf-reader {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  background: var(--bg-main);
  color: var(--text-primary);
}
.rf-toolbar {
  position: absolute;
  z-index: 8;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 24px);
  padding: 5px 8px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--bg-elevated) 92%, transparent);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(8px);
  overflow-x: auto;
  scrollbar-width: none;
}
.rf-toolbar::-webkit-scrollbar {
  display: none;
}
.rf-group {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
}
.rf-group + .rf-group {
  border-left: 1px solid var(--border-subtle);
}
.rf-mode {
  display: flex;
  padding: 2px;
  gap: 2px;
  border-radius: 8px;
  background: var(--bg-subtle);
}
.rf-mode-btn {
  height: 24px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}
.rf-mode-btn:hover {
  color: var(--text-primary);
}
.rf-mode-btn.on {
  background: var(--bg-elevated);
  color: var(--accent-text);
  box-shadow: var(--shadow-sm);
}
.rf-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--text-secondary);
}
.rf-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rf-btn.on {
  color: var(--accent-text);
  background: var(--bg-active);
}
.rf-btn.has {
  color: var(--accent-text);
}
.rf-aa {
  font-size: 12px;
  font-weight: 620;
  letter-spacing: 0.2px;
}
.rf-position {
  padding: 0 8px;
  border-left: 1px solid var(--border-subtle);
}
.rf-chapter-label {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.rf-scroller {
  position: absolute;
  inset: 0;
  overflow: auto;
  padding: 64px 0 40px;
  outline: none;
}
.rf-content {
  width: var(--rf-max-width);
  max-width: calc(100% - 48px);
  margin: 0 auto;
  font-size: var(--rf-font-size);
  line-height: var(--rf-line-height);
}
.rf-loading {
  padding: 60px 0;
  text-align: center;
  color: var(--text-tertiary);
  font-size: var(--text-sm);
}
.rf-error-card {
  margin: 40px auto;
  max-width: 560px;
  padding: 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
}
.rf-error-title {
  font-weight: 600;
  margin-bottom: 8px;
}
.rf-error-body {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  line-height: 1.7;
  margin-bottom: 14px;
}
.rf-chapter-title {
  font-size: 1.5em;
  font-weight: 650;
  line-height: 1.4;
  margin: 0.4em 0 1em;
  text-align: center;
  color: var(--text-primary);
}
.rf-heading {
  font-weight: 640;
  margin: 1.5em 0 0.7em;
  line-height: 1.45;
  color: var(--text-primary);
}
.rf-heading.lv-1 {
  font-size: 1.3em;
}
.rf-heading.lv-2 {
  font-size: 1.12em;
}
.rf-heading.lv-3 {
  font-size: 1em;
}
.rf-title-dup {
  display: none;
}
.rf-para {
  margin: 0 0 0.85em;
  text-indent: 2em;
  text-align: justify;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-primary);
}
.rf-low {
  text-decoration: underline dotted;
  text-decoration-color: #c07b00;
  text-underline-offset: 3px;
}
.rf-figure {
  margin: 1.2em 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.rf-figure-frame {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  max-width: 100%;
  min-width: 120px;
  min-height: 60px;
  padding: 0;
  border-radius: var(--radius-md);
  overflow: hidden;
  background: var(--bg-subtle);
}
.rf-figure-frame img {
  display: block;
  max-width: 100%;
  height: auto;
}
.rf-figure-fail,
.rf-figure-loading {
  padding: 18px 24px;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.rf-figure figcaption {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-link {
  color: var(--accent-text);
  font-size: var(--text-2xs);
}
.rf-link:hover {
  text-decoration: underline;
}
.rf-missing {
  margin: 1.1em 0;
  padding: 12px 14px;
  border-left: 3px solid #c8a15a;
  background: color-mix(in srgb, #c8a15a 10%, var(--bg-elevated));
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
}
.rf-missing-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: var(--text-sm);
  font-weight: 560;
  color: var(--text-primary);
}
.rf-missing-body {
  margin: 6px 0 10px;
  font-size: var(--text-xs);
  line-height: 1.7;
  color: var(--text-secondary);
}
.rf-missing-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.rf-missing-retry-error {
  margin-top: 8px;
  font-size: var(--text-2xs);
  line-height: 1.6;
  color: var(--danger);
  word-break: break-word;
}
.rf-end {
  margin: 32px 0 12px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.rf-panel {
  position: absolute;
  z-index: 9;
  top: 54px;
  left: 12px;
  width: 320px;
  max-width: calc(100% - 24px);
  max-height: calc(100% - 78px);
  display: flex;
  flex-direction: column;
  background: color-mix(in srgb, var(--bg-elevated) 96%, transparent);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(10px);
  overflow: hidden;
}
.rf-panel-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  font-size: var(--text-sm);
  font-weight: 600;
  border-bottom: 1px solid var(--border-subtle);
}
.rf-close {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-tertiary);
}
.rf-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rf-list {
  overflow-y: auto;
  padding: 6px;
}
.rf-outline-row {
  display: flex;
  align-items: center;
  min-height: 28px;
  padding-right: 4px;
}
.rf-outline-toggle {
  flex: none;
  width: 20px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-tertiary);
}
.rf-outline-toggle:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rf-outline-toggle.spacer {
  pointer-events: none;
}
.rf-search-hit {
  display: flex;
  width: 100%;
  text-align: left;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 7px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-outline-label {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 8px;
  border-radius: 7px;
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-search-hit:hover,
.rf-outline-label:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rf-outline-label.rf-outline-top {
  color: var(--text-primary);
  font-weight: 500;
}
.rf-outline-label.current {
  color: var(--accent-text);
  background: var(--bg-active);
}
.rf-outline-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rf-outline-page {
  flex: none;
  color: var(--text-tertiary);
  font-size: var(--text-2xs);
}
.rf-empty {
  padding: 20px 12px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.rf-search {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.rf-search-row {
  display: flex;
  gap: 8px;
  padding: 10px 12px 0;
}
.rf-search-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: var(--text-xs);
}
.rf-search-meta {
  padding: 8px 12px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-search-hit {
  flex-direction: column;
  gap: 4px;
}
.rf-hit-title {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-hit-snippet {
  line-height: 1.6;
}
.rf-bookmarks {
  padding: 10px 12px 8px;
  overflow-y: auto;
}
.rf-bookmark-add {
  width: 100%;
  justify-content: center;
}
.rf-bookmark-item {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
}
.rf-bookmark-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 7px;
  text-align: left;
}
.rf-bookmark-main:hover {
  background: var(--bg-hover);
}
.rf-bookmark-label {
  font-size: var(--text-xs);
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rf-bookmark-page {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-bookmark-del {
  width: 26px;
  height: 26px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-tertiary);
}
.rf-bookmark-del:hover {
  background: var(--danger-soft);
  color: var(--danger);
}
.rf-pop-layer {
  position: fixed;
  inset: 0;
  z-index: var(--z-menu);
}
.rf-pop {
  position: fixed;
  top: 54px;
  right: 20px;
  width: 288px;
  padding: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}
.rf-pop-title {
  padding: 4px 6px 8px;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-tertiary);
}
.rf-row {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 6px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-row-ctrl {
  display: flex;
  align-items: center;
  gap: 8px;
}
.rf-mini {
  width: 26px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  background: var(--bg-subtle);
}
.rf-mini:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.rf-value {
  min-width: 46px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.rf-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.rf-chip {
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  background: var(--bg-subtle);
  border: 1px solid transparent;
}
.rf-chip:hover {
  color: var(--text-primary);
}
.rf-chip.on {
  border-color: var(--accent);
  color: var(--accent-text);
  background: var(--bg-active);
}
.rf-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: var(--text-xs);
  color: var(--text-primary);
  text-align: left;
}
.rf-menu-item:hover {
  background: var(--bg-hover);
}
.rf-menu-item.danger {
  color: var(--danger);
}
.rf-menu-hint {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-menu-sep {
  height: 1px;
  margin: 5px 6px;
  background: var(--border-subtle);
}
.rf-menu-foot {
  margin-top: 6px;
  padding: 6px 8px 2px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
</style>
