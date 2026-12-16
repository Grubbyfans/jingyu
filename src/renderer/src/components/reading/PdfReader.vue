<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import ReflowDialog from './ReflowDialog.vue'
import ReflowJobPanel from './ReflowJobPanel.vue'
import { useLibraryStore } from '../../stores/library'
import { usePdfStore } from '../../stores/pdf'
import { useReadingStore } from '../../stores/reading'
import { useReflowStore } from '../../stores/reflow'
import { useUiStore } from '../../stores/ui'
import { COPY } from '@shared/copy'
import { PDF_MAX_CANVAS_PIXELS, PDF_MAX_SCALE, PDF_MIN_SCALE } from '@shared/constants'
import {
  RenderingCancelledException,
  TextLayer,
  type PDFPageProxy,
  type RenderTask
} from 'pdfjs-dist'

const library = useLibraryStore()
const pdf = usePdfStore()
const reading = useReadingStore()
const reflow = useReflowStore()
const ui = useUiStore()

const scroller = ref<HTMLElement>()
const viewportWidth = ref(0)
const viewportHeight = ref(0)
const pageInput = ref('1')
const pageEditing = ref(false)
const invertHinted = ref(false)
const reflowDialog = ref<'first' | null>(null)
const showJobPanel = ref(false)
const originalHighlight = ref<{
  page: number
  rect: { x: number; y: number; width: number; height: number }
} | null>(null)

const reflowStatus = computed(() => reflow.status(pdf.bookId))
const reflowJobActive = computed(() => {
  const job = reflowStatus.value?.job
  return !!job && (job.status === 'running' || job.status === 'queued' || job.status === 'paused')
})
const reflowPercent = computed(() => {
  const job = reflowStatus.value?.job
  if (!job || job.total <= 0) return 0
  return Math.min(100, Math.round((job.processed / job.total) * 100))
})
const reflowButtonLabel = computed(() => {
  const job = reflowStatus.value?.job
  if (job && (job.status === 'running' || job.status === 'queued')) {
    return COPY.reflow.modeReflowProgress(reflowPercent.value)
  }
  if (job && job.status === 'paused') {
    return `${COPY.reflow.modeReflow} · ${COPY.reflow.jobPaused}`
  }
  return COPY.reflow.modeReflow
})

type PanelKind = 'outline' | 'search' | 'bookmarks' | null

interface OutlineNode {
  id: string
  title: string
  level: number
  pageIndex: number | null
  children: OutlineNode[]
}

interface SearchHit {
  page: number
  count: number
  preview: string
}

interface RenderRecord {
  canvas: HTMLCanvasElement
  task: RenderTask | null
  textLayer: TextLayer | null
  textEl: HTMLDivElement | null
}

const panel = ref<PanelKind>(null)
const outline = ref<OutlineNode[]>([])
const outlineState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
const outlineExpanded = ref<string[]>([])
const searchInput = ref<HTMLInputElement>()
const searchQuery = ref('')
const searchHits = ref<SearchHit[]>([])
const searchTotal = ref(0)
const searchIndex = ref(-1)
const searchBusy = ref(false)
const searchDone = ref(false)
const searchScanned = ref(false)
const searchProgress = ref(0)
const searchHighlightPage = ref(-1)
let searchTimer = 0
let searchToken = 0
let outlineSeq = 0
let outlineBookId: string | null = null

const pageEls = new Map<number, HTMLElement>()
const renders = new Map<number, RenderRecord>()
const visiblePages = new Set<number>()

let observer: IntersectionObserver | null = null
let resizeObserver: ResizeObserver | null = null
let raf = 0
let renderGen = 0
let queue: number[] = []
let activeRenders = 0
let suppressUntil = 0
let singlePageRendered = -1
const MAX_RENDER = 2

const pageList = computed(() => {
  if (!pdf.ready || pdf.pageCount <= 0) return []
  return Array.from({ length: pdf.pageCount }, (_, index) => index)
})

const currentPage = computed(() => Math.max(0, Math.min(pdf.page, Math.max(pdf.pageCount - 1, 0))))
const canPrev = computed(() => currentPage.value > 0)
const canNext = computed(() => currentPage.value < pdf.pageCount - 1)
const currentBookmarked = computed(() => pdf.bookmarks.some((item) => item.page === currentPage.value))
const panelTitle = computed(() => {
  if (panel.value === 'outline') return COPY.pdf.outline
  if (panel.value === 'search') return COPY.pdf.search
  return COPY.pdf.bookmarkList
})

function pageBox(index: number): { width: number; height: number; scale: number } {
  const base = pdf.pageSizes.get(index) ?? pdf.baseSize
  if (!base || viewportWidth.value <= 0) return { width: 0, height: 0, scale: 1 }
  const padX = 32
  const padY = 32
  const availW = Math.max(120, viewportWidth.value - padX * 2)
  const availH = Math.max(120, viewportHeight.value - padY * 2)
  if (pdf.zoom === 'fit-width') {
    const scale = availW / base.width
    return { width: availW, height: base.height * scale, scale }
  }
  if (pdf.zoom === 'fit-page') {
    const scale = Math.min(availW / base.width, availH / base.height)
    return { width: base.width * scale, height: base.height * scale, scale }
  }
  return {
    width: base.width * pdf.scale,
    height: base.height * pdf.scale,
    scale: pdf.scale
  }
}

function pageStyle(index: number): Record<string, string> {
  const box = pageBox(index)
  if (box.width <= 0) return { height: '78vh' }
  return { width: `${box.width}px`, height: `${box.height}px` }
}

const currentZoomPercent = computed(() => {
  const box = pageBox(currentPage.value)
  return Math.round(box.scale * 100)
})

function setPageEl(index: number, el: unknown): void {
  if (el instanceof HTMLElement) pageEls.set(index, el)
  else pageEls.delete(index)
}

function clearQueue(): void {
  queue = []
}

function removeCanvas(index: number): void {
  const record = renders.get(index)
  if (!record) return
  record.task?.cancel()
  record.textLayer?.cancel()
  record.textEl?.remove()
  record.canvas.width = 0
  record.canvas.height = 0
  record.canvas.remove()
  renders.delete(index)
  const shell = pageEls.get(index)
  if (shell) {
    delete shell.dataset.state
    delete shell.dataset.text
    shell.querySelector('.pdf-search-hits')?.remove()
  }
}

function releaseAll(): void {
  renderGen++
  clearQueue()
  for (const index of Array.from(renders.keys())) removeCanvas(index)
  for (const el of pageEls.values()) delete el.dataset.state
  singlePageRendered = -1
}

function enqueue(index: number): void {
  if (index < 0 || index >= pdf.pageCount) return
  if (renders.has(index) || queue.includes(index)) return
  queue.push(index)
  queue.sort((a, b) => Math.abs(a - currentPage.value) - Math.abs(b - currentPage.value))
  pump()
}

function pump(): void {
  while (activeRenders < MAX_RENDER && queue.length > 0) {
    const index = queue.shift() as number
    if (renders.has(index)) continue
    activeRenders++
    void renderPage(index).finally(() => {
      activeRenders--
      pump()
    })
  }
}

async function renderTextLayer(
  index: number,
  page: PDFPageProxy,
  shell: HTMLElement,
  layout: { width: number; height: number; scale: number },
  generation: number
): Promise<void> {
  try {
    const textContent = await page.getTextContent()
    if (generation !== renderGen || !pageEls.has(index)) return
    const base = page.getViewport({ scale: 1 })
    const layerEl = document.createElement('div')
    layerEl.className = 'pdf-text-layer'
    layerEl.style.setProperty('--scale-factor', String(layout.width / base.width))
    const textLayer = new TextLayer({
      textContentSource: textContent,
      container: layerEl,
      viewport: page.getViewport({ scale: layout.width / base.width })
    })
    const record = renders.get(index)
    if (record) {
      record.textLayer = textLayer
      record.textEl = layerEl
    }
    shell.appendChild(layerEl)
    await textLayer.render()
    if (generation !== renderGen || !pageEls.has(index)) {
      textLayer.cancel()
      layerEl.remove()
      return
    }
    shell.dataset.text = 'ready'
    if (searchHighlightPage.value === index) paintSearchHits(index)
  } catch {
    if (generation === renderGen) shell.dataset.text = 'empty'
  }
}

async function renderPage(index: number): Promise<void> {
  const doc = pdf.doc
  const shell = pageEls.get(index)
  if (!doc || !shell) return
  const box = pageBox(index)
  if (box.width <= 0) return
  const generation = renderGen
  shell.dataset.state = 'loading'

  let page: PDFPageProxy | null = null
  try {
    page = await doc.getPage(index + 1)
    if (generation !== renderGen || !pageEls.has(index)) {
      page.cleanup()
      return
    }
    const viewport = page.getViewport({ scale: 1 })
    pdf.setPageSize(index, viewport.width, viewport.height)
    const layout = pageBox(index)
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    let pixelScale = dpr
    const pixels = layout.width * dpr * layout.height * dpr
    if (pixels > PDF_MAX_CANVAS_PIXELS) {
      pixelScale = dpr * Math.sqrt(PDF_MAX_CANVAS_PIXELS / pixels)
    }
    const renderViewport = page.getViewport({
      scale: (layout.width / viewport.width) * pixelScale
    })
    const canvas = document.createElement('canvas')
    canvas.className = 'pdf-canvas'
    canvas.width = Math.max(1, Math.round(renderViewport.width))
    canvas.height = Math.max(1, Math.round(renderViewport.height))
    canvas.style.width = `${layout.width}px`
    canvas.style.height = `${layout.height}px`
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) {
      page.cleanup()
      return
    }
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    const task = page.render({
      canvasContext: context,
      viewport: renderViewport,
      intent: 'display'
    })
    const record: RenderRecord = { canvas, task, textLayer: null, textEl: null }
    renders.set(index, record)
    await task.promise
    if (generation !== renderGen || !pageEls.has(index)) {
      page.cleanup()
      if (renders.get(index) === record) removeCanvas(index)
      return
    }
    shell.dataset.state = 'ready'
    shell.appendChild(canvas)
    await renderTextLayer(index, page, shell, layout, generation)
    page.cleanup()
  } catch (error) {
    if (!(error instanceof RenderingCancelledException)) {
      if (pageEls.get(index)) pageEls.get(index)!.dataset.state = 'error'
    }
    page?.cleanup()
    if (renders.has(index) && !renders.get(index)!.canvas.isConnected) {
      renders.delete(index)
    }
  }
}

function evict(center: number): void {
  for (const [index, record] of Array.from(renders.entries())) {
    if (visiblePages.has(index)) continue
    if (Math.abs(index - center) <= 4) continue
    record.task?.cancel()
    record.canvas.width = 0
    record.canvas.height = 0
    record.canvas.remove()
    renders.delete(index)
    const shell = pageEls.get(index)
    if (shell) delete shell.dataset.state
  }
}

function observeAll(): void {
  observer?.disconnect()
  if (!scroller.value || pdf.viewMode !== 'scroll') return
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.page)
        if (!Number.isFinite(index)) continue
        if (entry.isIntersecting) {
          visiblePages.add(index)
          enqueue(index)
          enqueue(index - 1)
          enqueue(index + 1)
        } else {
          visiblePages.delete(index)
        }
      }
      evict(currentPage.value)
    },
    { root: scroller.value, rootMargin: '900px 0px' }
  )
  for (const el of pageEls.values()) observer.observe(el)
}

function refreshVisible(): void {
  if (pdf.viewMode === 'single') {
    const index = currentPage.value
    visiblePages.clear()
    visiblePages.add(index)
    if (singlePageRendered !== index) {
      releaseAll()
      singlePageRendered = index
      enqueue(index)
      void pdf.doc?.getPage(Math.min(index + 2, pdf.pageCount)).catch(() => undefined)
    }
    return
  }
  const indices = Array.from(visiblePages)
  for (const index of indices) enqueue(index)
}

function anchor(): { page: number; offset: number } {
  const el = scroller.value
  if (!el || pdf.pageCount <= 0) return { page: pdf.page, offset: pdf.offset }
  if (pdf.viewMode === 'single') {
    const shell = pageEls.get(currentPage.value)
    const height = shell?.offsetHeight ?? 0
    const offset = height > 0 ? Math.max(0, Math.min(el.scrollTop / height, 0.9999)) : 0
    return { page: currentPage.value, offset }
  }
  const rect = el.getBoundingClientRect()
  const probe = rect.top + Math.min(72, el.clientHeight * 0.22)
  let best: { page: number; top: number; height: number } | null = null
  for (const index of visiblePages) {
    const shell = pageEls.get(index)
    if (!shell) continue
    const box = shell.getBoundingClientRect()
    if (box.bottom <= rect.top || box.top >= rect.bottom) continue
    if (box.bottom > probe && (!best || box.top < best.top)) {
      best = { page: index, top: box.top, height: box.height }
    }
  }
  if (!best) return { page: pdf.page, offset: pdf.offset }
  return {
    page: best.page,
    offset: Math.max(0, Math.min((probe - best.top) / Math.max(best.height, 1), 0.9999))
  }
}

function onScroll(): void {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    if (!pdf.ready) return
    if (pdf.viewMode === 'single') {
      if (performance.now() < suppressUntil) return
      const result = anchor()
      pdf.setPosition(result.page, result.offset)
      return
    }
    if (performance.now() < suppressUntil) return
    const result = anchor()
    if (result.page !== pdf.page) pdf.setPosition(result.page, result.offset)
    else pdf.setPosition(result.page, result.offset)
    evict(result.page)
  })
}

async function scrollToPage(index: number, offset = 0, smooth = false): Promise<void> {
  const el = scroller.value
  if (!el || !pdf.ready) return
  const target = Math.max(0, Math.min(index, pdf.pageCount - 1))
  suppressUntil = performance.now() + 180
  if (pdf.viewMode === 'single') {
    pdf.setPosition(target, offset)
    await nextTick()
    const shell = pageEls.get(target)
    if (shell) el.scrollTop = shell.offsetTop + offset * shell.offsetHeight
    return
  }
  await nextTick()
  const shell = pageEls.get(target)
  if (!shell) return
  const top =
    el.scrollTop +
    (shell.getBoundingClientRect().top - el.getBoundingClientRect().top) +
    offset * shell.offsetHeight -
    8
  el.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' })
  pdf.setPosition(target, offset)
}

const pageDisplay = computed(() => String(currentPage.value + 1))

watch(
  () => pdf.page,
  async () => {
    if (!pageEditing.value) pageInput.value = pageDisplay.value
    if (pdf.viewMode !== 'single') return
    await nextTick()
    refreshVisible()
    const el = scroller.value
    const shell = pageEls.get(currentPage.value)
    if (el && shell) el.scrollTop = pdf.offset * shell.offsetHeight
  }
)

watch(
  () => pdf.ready,
  (ready) => {
    if (!ready) return
    void loadOutline()
    void nextTick(async () => {
      updateViewport()
      if (pdf.viewMode === 'single') refreshVisible()
      await observeAllAsync()
      await scrollToPage(pdf.page, pdf.offset)
    })
  },
  { immediate: true }
)

watch(searchQuery, () => scheduleSearch())

watch(
  () => pdf.viewMode,
  async (mode) => {
    const before = anchor()
    releaseAll()
    visiblePages.clear()
    await nextTick()
    updateViewport()
    if (mode === 'single') {
      pdf.setPosition(before.page, before.offset)
      refreshVisible()
      await nextTick()
      const el = scroller.value
      const shell = pageEls.get(before.page)
      if (el && shell) el.scrollTop = before.offset * shell.offsetHeight
    } else {
      await nextTick()
      await observeAllAsync()
      await scrollToPage(before.page, before.offset)
    }
  }
)

async function observeAllAsync(): Promise<void> {
  await nextTick()
  observeAll()
}

function updateViewport(): void {
  const el = scroller.value
  if (!el) return
  viewportWidth.value = el.clientWidth
  viewportHeight.value = el.clientHeight
}

let resizeTimer = 0
function onResize(): void {
  window.clearTimeout(resizeTimer)
  resizeTimer = window.setTimeout(async () => {
    if (!pdf.ready) return
    const before = anchor()
    updateViewport()
    releaseAll()
    await nextTick()
    if (pdf.viewMode === 'scroll') await observeAllAsync()
    else refreshVisible()
    await scrollToPage(before.page, before.offset)
  }, 120)
}

async function changeZoom(mode: 'fit-width' | 'fit-page' | 'manual', scale?: number): Promise<void> {
  const before = anchor()
  await pdf.setZoom(mode, scale)
  releaseAll()
  await nextTick()
  if (pdf.viewMode === 'scroll') await observeAllAsync()
  else refreshVisible()
  await scrollToPage(before.page, before.offset)
}

function zoomIn(): void {
  const box = pageBox(currentPage.value)
  void changeZoom('manual', Math.min(PDF_MAX_SCALE, box.scale * 1.2))
}

function zoomOut(): void {
  const box = pageBox(currentPage.value)
  void changeZoom('manual', Math.max(PDF_MIN_SCALE, box.scale / 1.2))
}

function doubleClick(): void {
  if (pdf.zoom === 'manual') void changeZoom('fit-width')
  else void changeZoom('manual', Math.min(PDF_MAX_SCALE, pageBox(currentPage.value).scale * 1.8))
}

async function toggleMode(): Promise<void> {
  await pdf.setViewMode(pdf.viewMode === 'scroll' ? 'single' : 'scroll')
}

function prevPage(): void {
  if (!canPrev.value) return
  void scrollToPage(currentPage.value - 1, 0)
}

function nextPage(): void {
  if (!canNext.value) return
  void scrollToPage(currentPage.value + 1, 0)
}

function submitPage(): void {
  const value = Number(pageInput.value)
  if (!Number.isFinite(value) || value < 1 || value > pdf.pageCount) {
    ui.toast(COPY.pdf.invalidPage, 'error')
    pageInput.value = pageDisplay.value
    return
  }
  pageEditing.value = false
  void scrollToPage(Math.floor(value) - 1, 0)
}

function onPageFocus(event: FocusEvent): void {
  pageEditing.value = true
  ;(event.target as HTMLInputElement).select()
}

function onPageBlur(): void {
  pageEditing.value = false
  pageInput.value = pageDisplay.value
}

function toggleInvert(): void {
  pdf.setInvert(!pdf.invert)
  if (!invertHinted.value) {
    invertHinted.value = true
    ui.toast(COPY.pdf.invertHint, 'info', 4200)
  }
}

function firstPage(): void {
  void scrollToPage(0, 0)
}

function lastPage(): void {
  void scrollToPage(pdf.pageCount - 1, 0)
}

function togglePanel(kind: Exclude<PanelKind, null>): void {
  panel.value = panel.value === kind ? null : kind
  if (panel.value === 'outline') void loadOutline()
  if (panel.value === 'search') {
    void nextTick(() => searchInput.value?.focus())
  }
}

async function loadOutline(): Promise<void> {
  const currentDoc = pdf.doc
  if (!currentDoc) return
  if (outlineBookId !== pdf.bookId) {
    outlineBookId = pdf.bookId
    outline.value = []
    outlineExpanded.value = []
    outlineState.value = 'idle'
  }
  if (outlineState.value === 'ready' || outlineState.value === 'loading') return
  outlineState.value = 'loading'
  outlineSeq = 0
  try {
    const raw = await currentDoc.getOutline()
    if (!raw || raw.length === 0) {
      outline.value = []
      outlineState.value = 'ready'
      return
    }
    const build = async (
      items: Awaited<ReturnType<typeof currentDoc.getOutline>>,
      level: number
    ): Promise<OutlineNode[]> => {
      const nodes: OutlineNode[] = []
      for (const item of items ?? []) {
        const children = item.items?.length ? await build(item.items, level + 1) : []
        let pageIndex: number | null = null
        try {
          const dest =
            typeof item.dest === 'string'
              ? await currentDoc.getDestination(item.dest)
              : item.dest
          const ref = Array.isArray(dest) ? dest[0] : null
          if (ref && typeof ref === 'object') {
            const resolved = await currentDoc.getPageIndex(ref)
            if (typeof resolved === 'number') pageIndex = resolved
          }
        } catch {
          pageIndex = null
        }
        outlineSeq += 1
        nodes.push({
          id: `pdf-outline-${outlineSeq}`,
          title: (item.title || '').trim() || COPY.common.unknown,
          level,
          pageIndex,
          children
        })
      }
      return nodes
    }
    outline.value = await build(raw, 0)
    outlineExpanded.value = outline.value.filter((node) => node.children.length).map((node) => node.id)
    outlineState.value = 'ready'
  } catch {
    outlineState.value = 'error'
  }
}

const outlineRows = computed(() => {
  const rows: OutlineNode[] = []
  const walk = (nodes: OutlineNode[]): void => {
    for (const node of nodes) {
      rows.push(node)
      if (node.children.length > 0 && outlineExpanded.value.includes(node.id)) walk(node.children)
    }
  }
  walk(outline.value)
  return rows
})

function toggleOutlineNode(id: string): void {
  outlineExpanded.value = outlineExpanded.value.includes(id)
    ? outlineExpanded.value.filter((item) => item !== id)
    : [...outlineExpanded.value, id]
}

async function outlineJump(node: OutlineNode): Promise<void> {
  if (node.pageIndex == null) return
  await scrollToPage(node.pageIndex, 0)
}

function searchPreview(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 22)
  const end = Math.min(text.length, index + length + 30)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

async function runSearch(): Promise<void> {
  const currentDoc = pdf.doc
  const query = searchQuery.value.trim()
  if (!currentDoc || !query) return
  const token = ++searchToken
  const lowerQuery = query.toLocaleLowerCase()
  searchHits.value = []
  searchTotal.value = 0
  searchIndex.value = -1
  searchHighlightPage.value = -1
  searchDone.value = false
  searchScanned.value = false
  searchBusy.value = true
  searchProgress.value = 0
  clearSearchHighlights()
  let pagesWithText = 0
  try {
    for (let index = 0; index < pdf.pageCount; index++) {
      if (token !== searchToken) return
      const page = await currentDoc.getPage(index + 1)
      const content = await page.getTextContent()
      if (token !== searchToken) return
      const text = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
      if (text.trim()) pagesWithText += 1
      const lower = text.toLocaleLowerCase()
      let at = lower.indexOf(lowerQuery)
      let count = 0
      let first = -1
      while (at >= 0 && count < 5000) {
        if (first < 0) first = at
        count += 1
        at = lower.indexOf(lowerQuery, at + lowerQuery.length)
      }
      if (count > 0) {
        searchHits.value.push({
          page: index,
          count,
          preview: searchPreview(text, first, lowerQuery.length)
        })
        searchTotal.value += count
      }
      searchProgress.value = index + 1
      if (!renders.has(index)) page.cleanup()
      if (index % 8 === 7) await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
    if (token !== searchToken) return
    searchDone.value = true
    searchScanned.value = searchTotal.value === 0 && pagesWithText === 0
    if (searchHits.value.length > 0) await gotoSearch(0)
  } catch {
    if (token === searchToken) searchDone.value = true
  } finally {
    if (token === searchToken) searchBusy.value = false
  }
}

function scheduleSearch(): void {
  window.clearTimeout(searchTimer)
  searchToken += 1
  searchBusy.value = false
  searchDone.value = false
  searchScanned.value = false
  searchHits.value = []
  searchTotal.value = 0
  searchIndex.value = -1
  searchHighlightPage.value = -1
  clearSearchHighlights()
  if (!searchQuery.value.trim()) return
  searchTimer = window.setTimeout(() => void runSearch(), 320)
}

function clearSearchHighlights(): void {
  for (const el of pageEls.values()) el.querySelector('.pdf-search-hits')?.remove()
}

function paintSearchHits(index: number): void {
  const shell = pageEls.get(index)
  const layer = shell?.querySelector('.pdf-text-layer')
  const query = searchQuery.value.trim().toLocaleLowerCase()
  if (!shell || !layer || !query) return
  shell.querySelector('.pdf-search-hits')?.remove()
  const overlay = document.createElement('div')
  overlay.className = 'pdf-search-hits'
  const shellRect = shell.getBoundingClientRect()
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
  let added = 0
  let node = walker.nextNode()
  while (node && added < 300) {
    const content = node.textContent ?? ''
    const lower = content.toLocaleLowerCase()
    let at = lower.indexOf(query)
    while (at >= 0 && added < 300) {
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + query.length)
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue
        const hit = document.createElement('div')
        hit.className = 'pdf-search-hit'
        hit.style.left = `${rect.left - shellRect.left}px`
        hit.style.top = `${rect.top - shellRect.top}px`
        hit.style.width = `${rect.width}px`
        hit.style.height = `${rect.height}px`
        overlay.appendChild(hit)
        added += 1
      }
      at = lower.indexOf(query, at + query.length)
    }
    node = walker.nextNode()
  }
  if (added > 0) shell.appendChild(overlay)
}

async function waitTextLayer(index: number, timeout = 15000): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const shell = pageEls.get(index)
    if (shell?.dataset.text === 'ready') return true
    if (shell?.dataset.state === 'error') return false
    await new Promise((resolve) => window.setTimeout(resolve, 80))
  }
  return false
}

async function gotoSearch(index: number): Promise<void> {
  const hit = searchHits.value[index]
  if (!hit) return
  searchIndex.value = index
  searchHighlightPage.value = hit.page
  await scrollToPage(hit.page, 0)
  if (await waitTextLayer(hit.page)) paintSearchHits(hit.page)
}

function searchPrev(): void {
  if (searchHits.value.length === 0) return
  const next = (searchIndex.value - 1 + searchHits.value.length) % searchHits.value.length
  void gotoSearch(next)
}

function searchNext(): void {
  if (searchHits.value.length === 0) return
  const next = (searchIndex.value + 1) % searchHits.value.length
  void gotoSearch(next)
}

function addCurrentBookmark(): void {
  const position = anchor()
  if (
    pdf.bookmarks.some(
      (item) => item.page === position.page && Math.abs(item.offset - position.offset) < 0.01
    )
  ) {
    ui.toast(COPY.pdf.bookmarked)
    return
  }
  pdf.addBookmark(position.page, position.offset, COPY.pdf.bookmarkPage(position.page + 1))
  ui.toast(COPY.pdf.bookmarked, 'success')
}

async function jumpBookmark(page: number, offset: number): Promise<void> {
  await scrollToPage(page, offset)
}

function highlightRect(index: number): string | null {
  const target = originalHighlight.value
  if (!target || target.page !== index) return null
  const rect = target.rect
  return `left:${rect.x * 100}%;top:${rect.y * 100}%;width:${Math.max(rect.width, 0.01) * 100}%;height:${Math.max(rect.height, 0.01) * 100}%`
}

async function loadReflowStatus(): Promise<void> {
  if (!pdf.bookId) return
  try {
    await reflow.refreshStatus(pdf.bookId)
  } catch {
    /* 重排状态不可用时仅保留原版阅读 */
  }
}

async function onReflowClick(): Promise<void> {
  const bookId = pdf.bookId
  if (!bookId) return
  try {
    await pdf.flush()
    let status = reflowStatus.value
    if (!status) status = await reflow.refreshStatus(bookId)
    if (reflowJobActive.value && !status?.hasArtifact) {
      showJobPanel.value = true
      return
    }
    if (reflowJobActive.value) {
      showJobPanel.value = true
      return
    }
    if (status?.hasArtifact) {
      const anchor = await window.api.reflow.locate(bookId, pdf.page, pdf.offset)
      const switched = await reading.switchMode('reflow', anchor)
      if (!switched) ui.toast(COPY.reflow.modeSwitchFailed, 'error')
      return
    }
    if (status?.stale) {
      ui.toast(COPY.reflow.jobStale, 'error', 5000)
    }
    reflowDialog.value = 'first'
  } catch (error) {
    ui.toast((error as Error).message || COPY.reflow.modeSwitchFailed, 'error', 5200)
  }
}

async function onOriginalClick(): Promise<void> {
  if (reading.reflowReturn) {
    const conversation = library.activeConversation
    reading.endComparison({
      chapterIndex: conversation?.reflowChapter ?? 0,
      charOffset: conversation?.reflowOffset ?? 0,
      page: pdf.page,
      offset: pdf.offset
    })
    ui.toast(COPY.reflow.modeOriginal)
  }
}

async function onReflowStarted(): Promise<void> {
  reflowDialog.value = null
  showJobPanel.value = true
  await loadReflowStatus()
}

async function onJobOpenReading(): Promise<void> {
  const bookId = pdf.bookId
  if (!bookId) return
  showJobPanel.value = false
  if (reading.reflowReturn) {
    reading.returnToReflow()
    return
  }
  try {
    await pdf.flush()
    const status = await reflow.refreshStatus(bookId)
    if (!status.hasArtifact) {
      ui.toast(COPY.reflow.noArtifact, 'error')
      return
    }
    const anchor = await window.api.reflow.locate(bookId, pdf.page, pdf.offset)
    const switched = await reading.switchMode('reflow', anchor)
    if (!switched) ui.toast(COPY.reflow.modeSwitchFailed, 'error')
  } catch (error) {
    ui.toast((error as Error).message || COPY.reflow.modeSwitchFailed, 'error', 5200)
  }
}

async function applyOriginalTarget(): Promise<void> {
  const target = reading.originalTarget
  if (!target) return
  originalHighlight.value = target.highlight ? { page: target.page, rect: target.highlight } : null
  reading.clearOriginalTarget()
  await nextTick()
  await scrollToPage(target.page, target.offset)
}

function removeBookmark(id: string): void {
  pdf.removeBookmark(id)
  ui.toast(COPY.pdf.bookmarkRemoved)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && panel.value) {
    event.preventDefault()
    event.stopImmediatePropagation()
    panel.value = null
    return
  }
  const mod = event.metaKey || event.ctrlKey
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'f' && pdf.ready) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (panel.value !== 'search') togglePanel('search')
    return
  }
  const target = event.target as HTMLElement | null
  if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  switch (event.key) {
    case 'ArrowLeft':
    case 'PageUp':
      event.preventDefault()
      prevPage()
      break
    case 'ArrowRight':
    case 'PageDown':
      event.preventDefault()
      nextPage()
      break
    case 'Home':
      event.preventDefault()
      firstPage()
      break
    case 'End':
      event.preventDefault()
      lastPage()
      break
    case '+':
    case '=':
      event.preventDefault()
      zoomIn()
      break
    case '-':
    case '_':
      event.preventDefault()
      zoomOut()
      break
    case '0':
      event.preventDefault()
      void changeZoom('fit-width')
      break
    default:
      break
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown, true)
  const conversation = library.activeConversation
  if (!conversation) return
  await pdf.open(conversation)
  await nextTick()
  updateViewport()
  void loadReflowStatus()
  await applyOriginalTarget()
  if (scroller.value) {
    resizeObserver = new ResizeObserver(() => onResize())
    resizeObserver.observe(scroller.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  if (raf) cancelAnimationFrame(raf)
  window.clearTimeout(resizeTimer)
  window.clearTimeout(searchTimer)
  searchToken += 1
  observer?.disconnect()
  observer = null
  resizeObserver?.disconnect()
  resizeObserver = null
  releaseAll()
  pageEls.clear()
  visiblePages.clear()
  void pdf.close()
})
</script>

<template>
  <div
    class="pdf-reader"
    :class="{ 'pdf-invert': pdf.invert, 'pdf-no-copy': !pdf.canCopy }"
    :data-pdf-copy="pdf.canCopy ? '1' : '0'"
    data-pdf-reader
  >
    <div v-if="pdf.ready" class="pdf-toolbar no-drag">
      <div class="pt-group pt-modes">
        <div class="pt-seg">
          <button class="pt-seg-btn on" data-reflow-mode="original" @click="onOriginalClick">
            {{ COPY.reflow.modeOriginal }}
          </button>
          <button
            class="pt-seg-btn"
            :class="{ live: reflowJobActive }"
            data-reflow-mode="reflow"
            @click="onReflowClick"
          >
            <span v-if="reflowStatus?.stale" class="pt-stale-dot" />
            {{ reflowButtonLabel }}
          </button>
        </div>
      </div>

      <div v-if="reading.reflowReturn" class="pt-group">
        <button class="pt-text on" data-reflow-return @click="reading.returnToReflow()">
          {{ COPY.reflow.backToReflow }}
        </button>
      </div>

      <div class="pt-group">
        <button
          class="pt-btn"
          :class="{ on: pdf.viewMode === 'scroll' }"
          :aria-label="COPY.pdf.continuous"
          v-tip="COPY.pdf.continuous"
          data-pdf-mode="scroll"
          @click="toggleMode"
        >
          <AppIcon name="layers" :size="15" />
        </button>
        <button
          class="pt-btn"
          :class="{ on: pdf.viewMode === 'single' }"
          :aria-label="COPY.pdf.single"
          v-tip="COPY.pdf.single"
          data-pdf-mode="single"
          @click="toggleMode"
        >
          <AppIcon name="fileText" :size="15" />
        </button>
      </div>

      <div class="pt-group pt-pages">
        <button
          class="pt-btn"
          :disabled="!canPrev"
          :aria-label="COPY.pdf.prevPage"
          v-tip="COPY.pdf.prevPage"
          data-pdf-prev
          @click="prevPage"
        >
          <AppIcon name="chevronLeft" :size="16" />
        </button>
        <input
          v-model="pageInput"
          class="pt-page-input"
          inputmode="numeric"
          spellcheck="false"
          :aria-label="COPY.pdf.jumpTitle"
          data-pdf-page-input
          @focus="onPageFocus"
          @blur="onPageBlur"
          @keydown.enter.prevent="submitPage"
        />
        <span class="pt-total">/ {{ pdf.pageCount }}</span>
        <button
          class="pt-btn"
          :disabled="!canNext"
          :aria-label="COPY.pdf.nextPage"
          v-tip="COPY.pdf.nextPage"
          data-pdf-next
          @click="nextPage"
        >
          <AppIcon name="chevronRight" :size="16" />
        </button>
      </div>

      <div class="pt-group">
        <button
          class="pt-btn"
          :class="{ on: panel === 'outline' }"
          :aria-label="COPY.pdf.outline"
          v-tip="COPY.pdf.outline"
          data-pdf-outline
          @click="togglePanel('outline')"
        >
          <AppIcon name="listTree" :size="15" />
        </button>
        <button
          class="pt-btn"
          :class="{ on: panel === 'search' }"
          :aria-label="COPY.pdf.search"
          v-tip="COPY.pdf.search"
          data-pdf-search
          @click="togglePanel('search')"
        >
          <AppIcon name="search" :size="15" />
        </button>
        <button
          class="pt-btn"
          :class="{ on: panel === 'bookmarks', has: currentBookmarked }"
          :aria-label="COPY.pdf.bookmarkList"
          v-tip="COPY.pdf.bookmarkList"
          data-pdf-bookmarks
          @click="togglePanel('bookmarks')"
        >
          <AppIcon name="bookmark" :size="15" />
        </button>
      </div>

      <div class="pt-group">
        <button class="pt-btn" :aria-label="COPY.pdf.zoomOut" v-tip="COPY.pdf.zoomOut" @click="zoomOut">
          <AppIcon name="close" :size="12" />
        </button>
        <span class="pt-zoom">{{ currentZoomPercent }}%</span>
        <button class="pt-btn" :aria-label="COPY.pdf.zoomIn" v-tip="COPY.pdf.zoomIn" @click="zoomIn">
          <AppIcon name="plus" :size="14" />
        </button>
        <button
          class="pt-text"
          :class="{ on: pdf.zoom === 'fit-width' }"
          :aria-label="COPY.pdf.fitWidth"
          @click="changeZoom('fit-width')"
        >
          {{ COPY.pdf.fitWidth }}
        </button>
        <button
          class="pt-text"
          :class="{ on: pdf.zoom === 'fit-page' }"
          :aria-label="COPY.pdf.fitPage"
          @click="changeZoom('fit-page')"
        >
          {{ COPY.pdf.fitPage }}
        </button>
      </div>

      <button
        class="pt-btn"
        :class="{ on: pdf.invert }"
        :aria-label="COPY.pdf.invert"
        v-tip="COPY.pdf.invert"
        data-pdf-invert
        @click="toggleInvert"
      >
        <AppIcon :name="pdf.invert ? 'sun' : 'moon'" :size="15" />
      </button>
    </div>

    <transition name="fade">
      <aside v-if="panel" class="pdf-panel" role="dialog" :aria-label="panelTitle" data-pdf-panel>
        <div class="pp-head">
          <span class="pp-title">{{ panelTitle }}</span>
          <button
            class="pp-close"
            :aria-label="COPY.pdf.panelClose"
            v-tip="COPY.pdf.panelClose"
            @click="panel = null"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>

        <template v-if="panel === 'outline'">
          <div v-if="outlineState === 'loading'" class="pp-empty">{{ COPY.pdf.outlineLoading }}</div>
          <div v-else-if="outlineState === 'error'" class="pp-empty">
            {{ COPY.pdf.loadFailed }}
          </div>
          <div v-else-if="outline.length === 0" class="pp-empty">{{ COPY.pdf.outlineEmpty }}</div>
          <div v-else class="pp-list scroll-thin">
            <div
              v-for="node in outlineRows"
              :key="node.id"
              class="outline-row"
              :style="{ paddingLeft: `${8 + node.level * 14}px` }"
            >
              <button
                v-if="node.children.length > 0"
                class="outline-toggle"
                :aria-label="COPY.pdf.outlineLevel"
                @click.stop="toggleOutlineNode(node.id)"
              >
                <AppIcon
                  :name="outlineExpanded.includes(node.id) ? 'chevronDown' : 'chevronRight'"
                  :size="12"
                />
              </button>
              <span v-else class="outline-toggle spacer" />
              <button
                class="outline-label"
                :class="{ current: node.pageIndex === pdf.page }"
                :disabled="node.pageIndex == null"
                @click="outlineJump(node)"
              >
                <span class="outline-title">{{ node.title }}</span>
                <span v-if="node.pageIndex != null" class="outline-page">
                  {{ node.pageIndex + 1 }}
                </span>
              </button>
            </div>
          </div>
        </template>

        <template v-else-if="panel === 'search'">
          <div class="pp-search">
            <input
              ref="searchInput"
              v-model="searchQuery"
              class="pp-input"
              :placeholder="COPY.pdf.searchPlaceholder"
              spellcheck="false"
              maxlength="80"
              data-pdf-search-input
              @keydown.enter.prevent="searchNext"
            />
            <div class="pp-search-status">
              <span v-if="searchBusy">
                {{ COPY.pdf.searching }}
                <span class="faint">
                  · {{ COPY.pdf.searchProgress(searchProgress, pdf.pageCount) }}
                </span>
              </span>
              <span v-else-if="searchScanned">{{ COPY.pdf.searchScanned }}</span>
              <span v-else-if="searchDone && searchHits.length === 0">
                {{ COPY.pdf.searchEmpty }}
              </span>
              <span v-else-if="searchHits.length > 0">
                {{ COPY.pdf.searchCount(searchTotal) }}
              </span>
              <span v-else class="faint">{{ COPY.pdf.searchPlaceholder }}</span>
              <span class="pp-nav">
                <button
                  class="pp-nav-btn"
                  :aria-label="COPY.pdf.searchPrev"
                  v-tip="COPY.pdf.searchPrev"
                  :disabled="searchHits.length === 0"
                  @click="searchPrev"
                >
                  <AppIcon name="chevronUp" :size="13" />
                </button>
                <button
                  class="pp-nav-btn"
                  :aria-label="COPY.pdf.searchNext"
                  v-tip="COPY.pdf.searchNext"
                  :disabled="searchHits.length === 0"
                  @click="searchNext"
                >
                  <AppIcon name="chevronDown" :size="13" />
                </button>
              </span>
            </div>
          </div>
          <div v-if="searchHits.length > 0" class="pp-list scroll-thin">
            <button
              v-for="(hit, index) in searchHits"
              :key="hit.page"
              class="hit-row"
              :class="{ current: index === searchIndex }"
              @click="gotoSearch(index)"
            >
              <span class="hit-page">{{ COPY.pdf.bookmarkPage(hit.page + 1) }}</span>
              <span class="hit-count">{{ hit.count }}</span>
              <span class="hit-preview">{{ hit.preview }}</span>
            </button>
          </div>
        </template>

        <template v-else>
          <div class="pp-add-wrap">
            <button class="pp-add" data-pdf-add-bookmark @click="addCurrentBookmark">
              <AppIcon name="bookmark" :size="14" />
              {{ COPY.pdf.addBookmark }}
            </button>
          </div>
          <div v-if="pdf.bookmarks.length === 0" class="pp-empty">
            {{ COPY.pdf.bookmarkEmpty }}
          </div>
          <div v-else class="pp-list scroll-thin">
            <div v-for="item in pdf.bookmarks" :key="item.id" class="bookmark-row">
              <button class="bookmark-label" @click="jumpBookmark(item.page, item.offset)">
                <span class="bookmark-name">{{ item.label }}</span>
                <span class="bookmark-page">{{ COPY.pdf.bookmarkPage(item.page + 1) }}</span>
              </button>
              <button
                class="bookmark-del"
                :aria-label="COPY.pdf.bookmarkDelete"
                v-tip="COPY.pdf.bookmarkDelete"
                @click="removeBookmark(item.id)"
              >
                <AppIcon name="trash" :size="13" />
              </button>
            </div>
          </div>
        </template>
      </aside>
    </transition>

    <div
      ref="scroller"
      class="pdf-scroller scroll-thin"
      :class="{ single: pdf.viewMode === 'single' }"
      tabindex="0"
      @scroll.passive="onScroll"
      @dblclick="doubleClick"
    >
      <div v-if="pdf.viewMode === 'scroll'" class="pdf-pages">
        <div
          v-for="index in pageList"
          :key="index"
          :ref="(el) => setPageEl(index, el)"
          class="pdf-page-shell"
          :data-page="index"
          :style="pageStyle(index)"
        >
          <div
            v-if="highlightRect(index)"
            class="pdf-region-highlight"
            :style="highlightRect(index) ?? undefined"
          />
        </div>
      </div>
      <div v-else class="pdf-single">
        <div
          :ref="(el) => setPageEl(currentPage, el)"
          class="pdf-page-shell"
          :data-page="currentPage"
          :style="pageStyle(currentPage)"
        >
          <div
            v-if="highlightRect(currentPage)"
            class="pdf-region-highlight"
            :style="highlightRect(currentPage) ?? undefined"
          />
        </div>
      </div>
    </div>

    <ReflowDialog
      v-if="reflowDialog === 'first' && pdf.bookId"
      :book-id="pdf.bookId"
      :page-count="pdf.pageCount"
      :current-page="pdf.page"
      mode="first"
      @close="reflowDialog = null"
      @started="onReflowStarted"
    />
    <ReflowJobPanel
      v-if="showJobPanel && reflowStatus"
      :status="reflowStatus"
      @close="showJobPanel = false"
      @open-reading="onJobOpenReading"
    />

    <div v-if="pdf.loading" class="pdf-gate">
      <span class="pdf-spinner" />
      <span>{{ COPY.pdf.loading }}</span>
    </div>
    <div v-else-if="pdf.error" class="pdf-gate pdf-error">
      <AppIcon name="info" :size="18" />
      <span>{{ pdf.error }}</span>
    </div>
  </div>
</template>

<style scoped>
.pdf-reader {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--bg-inset);
  overflow: hidden;
}
.pdf-scroller {
  position: absolute;
  inset: 0;
  overflow: auto;
  padding: 58px 0 26px;
  outline: none;
}
.pdf-toolbar {
  position: absolute;
  z-index: 6;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--bg-elevated) 92%, transparent);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(8px);
}
.pt-group {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
}
.pt-modes {
  padding-left: 2px;
}
.pt-seg {
  display: flex;
  padding: 2px;
  gap: 2px;
  border-radius: 8px;
  background: var(--bg-subtle);
}
.pt-seg-btn {
  position: relative;
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  white-space: nowrap;
}
.pt-seg-btn:hover {
  color: var(--text-primary);
}
.pt-seg-btn.on {
  background: var(--bg-elevated);
  color: var(--accent-text);
  box-shadow: var(--shadow-sm);
}
.pt-seg-btn.live {
  color: var(--accent-text);
  font-variant-numeric: tabular-nums;
}
.pt-stale-dot {
  display: inline-block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #d9a441;
  margin-right: 4px;
  vertical-align: 1px;
}
.pdf-region-highlight {
  position: absolute;
  z-index: 3;
  pointer-events: none;
  border: 1.5px solid color-mix(in srgb, var(--accent) 80%, #ffffff);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  border-radius: 3px;
}
.pt-group + .pt-group {
  border-left: 1px solid var(--border-subtle);
}
.pt-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--text-secondary);
}
.pt-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.pt-btn.on {
  color: var(--accent-text);
  background: var(--bg-active);
}
.pt-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.pt-btn:disabled:hover {
  background: transparent;
  color: inherit;
}
.pt-text {
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  white-space: nowrap;
}
.pt-text:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.pt-text.on {
  color: var(--accent-text);
  background: var(--bg-active);
}
.pt-pages {
  gap: 1px;
}
.pt-page-input {
  width: 44px;
  height: 26px;
  padding: 0 4px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-primary);
  background: var(--bg-inset);
  border: 1px solid transparent;
  border-radius: 6px;
  font-variant-numeric: tabular-nums;
}
.pt-page-input:focus {
  border-color: var(--accent);
  background: var(--bg-elevated);
}
.pt-total {
  padding: 0 4px 0 2px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.pt-zoom {
  min-width: 40px;
  text-align: center;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}
.pdf-toolbar {
  max-width: calc(100% - 20px);
  overflow-x: auto;
  scrollbar-width: none;
}
.pdf-toolbar::-webkit-scrollbar {
  display: none;
}
.pt-btn.has {
  color: var(--accent-text);
}
.pdf-panel {
  position: absolute;
  z-index: 7;
  top: 54px;
  left: 12px;
  width: 300px;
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
.pp-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 10px 8px 12px;
}
.pp-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}
.pp-close {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
}
.pp-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.pp-empty {
  padding: 18px 14px 22px;
  font-size: var(--text-xs);
  line-height: 1.7;
  color: var(--text-tertiary);
  text-align: center;
}
.pp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
}
.outline-row {
  display: flex;
  align-items: center;
  min-height: 28px;
}
.outline-toggle {
  flex: none;
  width: 20px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
  border-radius: 4px;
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
  padding: 5px 6px;
  border-radius: 6px;
  text-align: left;
  color: var(--text-secondary);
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
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.outline-page {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
}
.pp-search {
  flex: none;
  padding: 0 10px 8px;
}
.pp-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-inset);
  color: var(--text-primary);
  font-size: var(--text-xs);
  outline: none;
}
.pp-input:focus {
  border-color: var(--accent);
  background: var(--bg-elevated);
}
.pp-search-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 7px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  min-height: 20px;
}
.pp-nav {
  display: flex;
  align-items: center;
  gap: 2px;
}
.pp-nav-btn {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
}
.pp-nav-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.pp-nav-btn:disabled {
  opacity: 0.35;
}
.hit-row {
  position: relative;
  width: 100%;
  display: grid;
  grid-template-columns: auto auto 1fr;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  color: var(--text-secondary);
}
.hit-row:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.hit-row.current {
  background: var(--bg-active);
  color: var(--accent-text);
}
.hit-page {
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
}
.hit-count {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--bg-inset);
  font-size: 10px;
  text-align: center;
  color: var(--text-tertiary);
}
.hit-preview {
  min-width: 0;
  font-size: var(--text-2xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pp-add-wrap {
  flex: none;
  padding: 0 10px 8px;
}
.pp-add {
  width: 100%;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 7px;
  border: 1px dashed var(--border);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.pp-add:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-color: var(--border-strong);
}
.bookmark-row {
  display: flex;
  align-items: center;
  gap: 4px;
}
.bookmark-label {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 6px;
  text-align: left;
  color: var(--text-secondary);
}
.bookmark-label:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.bookmark-name {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bookmark-page {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
}
.bookmark-del {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-quaternary);
}
.bookmark-del:hover {
  background: var(--bg-hover);
  color: var(--text-secondary);
}
.pdf-pages {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
}
.pdf-single {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  min-height: calc(100% - 20px);
  padding-bottom: 10px;
}
.pdf-page-shell {
  position: relative;
  flex: none;
  background: #fff;
  border-radius: 3px;
  box-shadow: 0 2px 14px rgba(0, 0, 0, 0.16);
  overflow: hidden;
  transition: background 160ms var(--ease);
}
.pdf-page-shell[data-state='loading']::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 16px;
  height: 16px;
  margin: -8px 0 0 -8px;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  border-top-color: var(--text-secondary);
  animation: pdf-spin 720ms linear infinite;
}
.pdf-page-shell[data-state='error']::after {
  content: '!';
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #b45454;
  font-size: 18px;
}
.pdf-invert .pdf-scroller {
  background: #121212;
}
.pdf-invert .pdf-page-shell {
  background: #1b1b1b;
  box-shadow: 0 2px 16px rgba(0, 0, 0, 0.55);
}
.pdf-gate {
  position: absolute;
  inset: 0;
  z-index: 8;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--bg-main);
  color: var(--text-tertiary);
  font-size: var(--text-xs);
  padding: 24px;
  text-align: center;
}
.pdf-gate.pdf-error {
  color: var(--text-secondary);
}
.pdf-spinner {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  border-top-color: var(--text-secondary);
  animation: pdf-spin 720ms linear infinite;
}
@keyframes pdf-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

<style>
/* canvas、文字层与搜索高亮由脚本动态创建，无法携带 scoped 属性 */
.pdf-canvas {
  display: block;
  position: absolute;
  inset: 0;
}
.pdf-text-layer {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
  text-align: initial;
  line-height: 1;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  caret-color: CanvasText;
  user-select: text;
  -webkit-user-select: text;
  overflow: clip;
}
.pdf-text-layer span,
.pdf-text-layer br {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0% 0%;
}
.pdf-text-layer ::selection {
  background: rgba(64, 118, 255, 0.28);
}
.pdf-text-layer .endOfContent {
  display: block;
  position: absolute;
  inset: 100% 0 0;
  z-index: -1;
  cursor: default;
  user-select: none;
}
.pdf-no-copy .pdf-text-layer {
  pointer-events: none;
  user-select: none;
}
.pdf-search-hits {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
}
.pdf-search-hit {
  position: absolute;
  background: rgba(255, 196, 0, 0.42);
  border-radius: 2px;
  mix-blend-mode: multiply;
}
.pdf-invert .pdf-search-hit {
  mix-blend-mode: screen;
  background: rgba(255, 206, 40, 0.4);
}
.pdf-invert .pdf-canvas {
  filter: invert(1) hue-rotate(180deg);
}
</style>
