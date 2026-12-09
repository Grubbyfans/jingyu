import { defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef } from 'vue'
import {
  GlobalWorkerOptions,
  PasswordResponses,
  PDFDataRangeTransport,
  PermissionFlag,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy
} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { Conversation, PdfBookmark, PdfViewMode, PdfZoomMode } from '@shared/types'
import { COPY } from '@shared/copy'
import { PDF_MIN_SCALE, PDF_RANGE_CHUNK, PDF_THUMBNAIL_WIDTH } from '@shared/constants'
import { useLibraryStore } from './library'
import { useUiStore } from './ui'

GlobalWorkerOptions.workerSrc = workerUrl

export interface PdfPageSize {
  width: number
  height: number
}

let saveTimer: number | null = null
let requestGen = 0
let thumbnailBusy = false

function cMapUrl(): string {
  return new URL('./pdfjs/cmaps/', document.baseURI).href
}

function standardFontDataUrl(): string {
  return new URL('./pdfjs/standard_fonts/', document.baseURI).href
}

function errorText(error: unknown): string {
  const err = error as { name?: string; message?: string }
  if (err?.name === 'PasswordException') return COPY.pdf.passwordUnsupported
  if (err?.name === 'InvalidPDFException') return COPY.pdf.corrupt
  if (err?.name === 'MissingPDFException') return COPY.pdf.fileMissing
  if (err?.name === 'UnexpectedResponseException') return COPY.pdf.loadFailed
  const message = (err?.message || '').trim()
  const known = [COPY.pdf.fileMissing, COPY.pdf.corrupt, COPY.pdf.passwordRequired]
  const match = known.find((text) => message.includes(text))
  if (match) return match
  const clean = message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  return clean && clean.length <= 120 ? `${COPY.pdf.loadFailed}：${clean}` : COPY.pdf.loadFailed
}

export const usePdfStore = defineStore('pdf', () => {
  const library = useLibraryStore()
  const ui = useUiStore()

  const doc = shallowRef<PDFDocumentProxy | null>(null)
  const loadingTask = shallowRef<PDFDocumentLoadingTask | null>(null)
  const transport = shallowRef<PDFDataRangeTransport | null>(null)
  const bookId = ref<string | null>(null)
  const conversationId = ref<string | null>(null)
  const pageCount = ref(0)
  const page = ref(0)
  const offset = ref(0)
  const viewMode = ref<PdfViewMode>('scroll')
  const zoom = ref<PdfZoomMode>('fit-width')
  const scale = ref(1)
  const invert = ref(false)
  const bookmarks = ref<PdfBookmark[]>([])
  const baseSize = shallowRef<PdfPageSize | null>(null)
  const pageSizes = reactive(new Map<number, PdfPageSize>())
  const loading = ref(false)
  const ready = ref(false)
  const canCopy = ref(true)
  const error = ref<string | null>(null)
  const fileSize = ref(0)
  const encrypted = ref(false)

  const total = computed(() => pageCount.value)
  const loadFailed = computed(() => !!error.value)

  function clearSaveTimer(): void {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
  }

  function resetState(): void {
    doc.value = null
    loadingTask.value = null
    transport.value = null
    bookId.value = null
    conversationId.value = null
    pageCount.value = 0
    page.value = 0
    offset.value = 0
    viewMode.value = 'scroll'
    zoom.value = 'fit-width'
    scale.value = 1
    invert.value = false
    bookmarks.value = []
    baseSize.value = null
    pageSizes.clear()
    loading.value = false
    ready.value = false
    canCopy.value = true
    error.value = null
    fileSize.value = 0
    encrypted.value = false
  }

  async function flush(): Promise<void> {
    clearSaveTimer()
    const id = conversationId.value
    if (!id || !ready.value || pageCount.value === 0) return
    try {
      const conversation = await window.api.pdf.saveProgress(id, {
        page: page.value,
        offset: offset.value,
        viewMode: viewMode.value,
        zoom: zoom.value,
        scale: scale.value,
        invert: invert.value
      })
      library.applyConversation(conversation)
    } catch {
      /* 保存失败不打断阅读，后续滚动会重试 */
    }
  }

  function queueSave(): void {
    if (!ready.value) return
    clearSaveTimer()
    saveTimer = window.setTimeout(() => {
      saveTimer = null
      void flush()
    }, 500)
  }

  function setPosition(nextPage: number, nextOffset = 0): void {
    const pages = Math.max(1, pageCount.value)
    page.value = Math.max(0, Math.min(Math.floor(nextPage), pages - 1))
    offset.value = Math.max(0, Math.min(nextOffset, 0.9999))
    queueSave()
  }

  async function setViewMode(mode: PdfViewMode): Promise<void> {
    if (viewMode.value === mode) return
    viewMode.value = mode
    await flush()
  }

  async function setZoom(mode: PdfZoomMode, nextScale?: number): Promise<void> {
    zoom.value = mode
    if (mode === 'manual' && nextScale != null) {
      scale.value = Math.max(PDF_MIN_SCALE, Math.min(nextScale, 5))
    }
    await flush()
  }

  function setInvert(value: boolean): void {
    invert.value = value
    void flush()
  }

  async function saveBookmarks(next: PdfBookmark[]): Promise<void> {
    const id = conversationId.value
    if (!id) return
    bookmarks.value = next
    try {
      const conversation = await window.api.pdf.saveBookmarks(id, next)
      library.applyConversation(conversation)
    } catch {
      /* 与进度保存一致，书签写入失败不打断阅读 */
    }
  }

  function addBookmark(pageIndex: number, offset: number, label: string): void {
    const entry: PdfBookmark = {
      id: `bm-${Date.now()}-${Math.floor(offset * 1000)}`,
      page: Math.max(0, Math.min(Math.floor(pageIndex), Math.max(pageCount.value - 1, 0))),
      offset: Math.max(0, Math.min(offset, 0.9999)),
      label: label.trim() || `第 ${pageIndex + 1} 页`,
      createdAt: Date.now()
    }
    const next = bookmarks.value
      .filter((item) => !(item.page === entry.page && Math.abs(item.offset - entry.offset) < 0.002))
      .concat(entry)
      .sort((a, b) => a.page - b.page || a.offset - b.offset)
    void saveBookmarks(next)
  }

  function removeBookmark(id: string): void {
    void saveBookmarks(bookmarks.value.filter((item) => item.id !== id))
  }

  function setPageSize(index: number, width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const existing = pageSizes.get(index)
    if (existing && Math.abs(existing.width - width) < 0.5 && Math.abs(existing.height - height) < 0.5) {
      return
    }
    pageSizes.set(index, { width, height })
  }

  function attachPasswordHandler(task: PDFDocumentLoadingTask): void {
    task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
      const wrong = reason === PasswordResponses.INCORRECT_PASSWORD
      void ui
        .prompt({
          title: COPY.pdf.passwordTitle,
          label: wrong ? COPY.pdf.passwordWrong : COPY.pdf.passwordLabel,
          value: '',
          confirmText: '打开',
          password: true
        })
        .then((value) => {
          if (value == null || !value.trim()) {
            error.value = COPY.pdf.passwordRequired
            void task.destroy().catch(() => undefined)
            return
          }
          updatePassword(value)
        })
    }
  }

  async function generateThumbnail(): Promise<void> {
    const currentDoc = doc.value
    const id = bookId.value
    if (!currentDoc || !id || thumbnailBusy) return
    const book = library.books.find((item) => item.id === id)
    if (book?.hasThumbnail) return
    thumbnailBusy = true
    try {
      const first = await currentDoc.getPage(1)
      const origin = first.getViewport({ scale: 1 })
      const renderScale = PDF_THUMBNAIL_WIDTH / origin.width
      const viewport = first.getViewport({ scale: renderScale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(viewport.width))
      canvas.height = Math.max(1, Math.round(viewport.height))
      const context = canvas.getContext('2d', { alpha: false })
      if (!context) return
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      await first.render({ canvasContext: context, viewport, intent: 'display' }).promise
      const dataUrl = canvas.toDataURL('image/png')
      canvas.width = 0
      canvas.height = 0
      first.cleanup()
      await window.api.pdf.saveThumbnail(id, dataUrl)
      await library.refreshBooks()
    } catch {
      /* 缩略图失败不影响阅读 */
    } finally {
      thumbnailBusy = false
    }
  }

  async function open(conversation: Conversation): Promise<void> {
    await close()
    const token = ++requestGen
    const id = conversation.bookId
    conversationId.value = conversation.id
    bookId.value = id
    pageCount.value = Math.max(0, conversation.totalChapters)
    page.value = Math.max(0, conversation.pdfPage)
    offset.value = conversation.pdfOffset
    viewMode.value = conversation.pdfViewMode
    zoom.value = conversation.pdfZoom
    scale.value = conversation.pdfScale
    invert.value = conversation.pdfInvert
    bookmarks.value = [...conversation.pdfBookmarks]
    loading.value = true
    error.value = null

    try {
      const info = await window.api.pdf.info(id)
      if (token !== requestGen) return
      fileSize.value = info.size
      encrypted.value = info.encrypted
      if (info.size <= 0) throw new Error(COPY.pdf.fileMissing)
      const initialData = await window.api.pdf.range(
        id,
        0,
        Math.min(info.size, PDF_RANGE_CHUNK)
      )
      if (token !== requestGen) return

      const range = new PDFDataRangeTransport(info.size, initialData)
      let aborted = false
      range.requestDataRange = (begin, end) => {
        void window.api.pdf
          .range(id, begin, end)
          .then((chunk) => {
            if (aborted || token !== requestGen) return
            range.onDataRange(begin, chunk)
          })
          .catch(() => {
            if (aborted) return
            aborted = true
            error.value = COPY.pdf.loadFailed
            range.abort()
          })
      }
      transport.value = range

      const task = getDocument({
        range,
        cMapUrl: cMapUrl(),
        cMapPacked: true,
        standardFontDataUrl: standardFontDataUrl(),
        rangeChunkSize: PDF_RANGE_CHUNK,
        disableAutoFetch: true,
        isEvalSupported: false,
        verbosity: 0
      })
      loadingTask.value = task
      attachPasswordHandler(task)

      const loaded = await task.promise
      if (token !== requestGen) {
        await loaded.destroy().catch(() => undefined)
        return
      }
      doc.value = loaded
      pageCount.value = loaded.numPages
      try {
        const permissions = await loaded.getPermissions()
        canCopy.value = !permissions || permissions.includes(PermissionFlag.COPY)
      } catch {
        canCopy.value = true
      }
      const first: PDFPageProxy = await loaded.getPage(1)
      const viewport = first.getViewport({ scale: 1 })
      baseSize.value = { width: viewport.width, height: viewport.height }
      first.cleanup()
      page.value = Math.max(0, Math.min(page.value, loaded.numPages - 1))
      offset.value = Math.max(0, Math.min(offset.value, 0.9999))
      ready.value = true
      if (info.pageCount !== loaded.numPages || info.encrypted !== !!encrypted.value) {
        const book = await window.api.pdf.syncMeta(id, loaded.numPages, !!encrypted.value)
        library.applyBook(book)
      }
      void generateThumbnail()
    } catch (err) {
      if (token !== requestGen) return
      if (!error.value) error.value = errorText(err)
    } finally {
      if (token === requestGen) loading.value = false
    }
  }

  async function close(): Promise<void> {
    await flush()
    requestGen++
    clearSaveTimer()
    const currentDoc = doc.value
    const currentTask = loadingTask.value
    const currentTransport = transport.value
    resetState()
    if (currentTask) await currentTask.destroy().catch(() => undefined)
    else if (currentDoc) await currentDoc.destroy().catch(() => undefined)
    currentTransport?.abort()
  }

  return {
    doc,
    loadingTask,
    bookId,
    conversationId,
    pageCount,
    page,
    offset,
    viewMode,
    zoom,
    scale,
    invert,
    bookmarks,
    baseSize,
    pageSizes,
    loading,
    ready,
    canCopy,
    error,
    fileSize,
    encrypted,
    total,
    loadFailed,
    open,
    close,
    flush,
    queueSave,
    setPosition,
    setViewMode,
    setZoom,
    setInvert,
    addBookmark,
    removeBookmark,
    setPageSize
  }
})
