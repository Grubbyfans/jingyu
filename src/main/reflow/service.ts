import { app, dialog, utilityProcess, BrowserWindow } from 'electron'
import { existsSync, mkdirSync, promises as fs, readFileSync, statSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import type {
  Book,
  Conversation,
  ReflowChapterContent,
  ReflowChapterMeta,
  ReflowDetection,
  ReflowEstimate,
  ReflowJob,
  ReflowPageImage,
  ReflowPageRecord,
  ReflowProgress,
  ReflowRange,
  ReflowSearchHit,
  ReflowStartOptions,
  ReflowStatus,
  ReflowVisualRequest
} from '@shared/types'
import {
  OCR_PAGE_ESTIMATE_BYTES,
  REFLOW_ALGORITHM_VERSION,
  REFLOW_DISK_MARGIN_BYTES,
  REFLOW_LOW_CONFIDENCE,
  REFLOW_MAX_CONSECUTIVE_FAILURES,
  REFLOW_MAX_PAGE_IMAGES,
  REFLOW_OCR_DPI,
  REFLOW_OCR_ENGINE_TAG,
  REFLOW_PAGE_ESTIMATE_BYTES,
  REFLOW_TEXT_ENGINE,
  REFLOW_WORKER_RESTART_PAGES
} from '@shared/constants'
import * as repo from '../database/repo'
import * as reflowRepo from '../database/reflowRepo'
import type { ReflowArtifact } from '../database/reflowRepo'
import { recoverChapters, chapterOffsetToAnchor, pageToChapterOffset } from './structure'
import type { OutlineAnchor } from './structure'
import {
  collectRangePages,
  remainingRetryPages,
  resolveRetryTargets,
  shouldPublishRetry
} from './localRetry'
import { normalizeReflowText } from './text'
import type { ArtifactChapter } from './artifact'
import { moveDir, newVersion, removeDir, writeArtifact } from './artifact'
import { RegionRenderer } from './regionRenderer'

interface WorkerMessage {
  id: number
  type: 'ready' | 'result' | 'progress' | 'error'
  payload?: unknown
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

class WorkerClient {  private child: Electron.UtilityProcess | null = null
  private pending = new Map<number, PendingRequest>()
  private nextId = 1

  constructor(
    private readonly onDetectProgress?: (payload: {
      page: number
      start: number
      end: number
      result?: {
        page: number
        textChars: number
        needsOcr: boolean
        hasImages: boolean
      }
    }) => void
  ) {}

  async start(init: {
    filePath: string
    modelDir: string
    imageDir: string
    pdfjsDir: string
  }): Promise<{ pages: number }> {
    const workerPath = join(__dirname, 'reflowWorker.js')
    if (!existsSync(workerPath)) throw new Error('重排进程文件缺失，请重新安装应用')
    const child = utilityProcess.fork(workerPath, [], {
      serviceName: 'jingyu-reflow',
      stdio: 'pipe'
    })
    this.child = child
    child.on('message', (message: WorkerMessage) => this.handleMessage(message))
    child.on('exit', (code) => {
      const error = new Error(`重排进程异常退出（代码 ${code ?? '未知'}）`)
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.pending.clear()
      this.child = null
    })
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) console.warn('[reflow worker]', text.slice(0, 500))
    })
    return (await this.request('init', init, 90_000)) as { pages: number }
  }

  private handleMessage(message: WorkerMessage): void {
    if (!message || typeof message.id !== 'number') return
    if (message.type === 'progress') {
      const payload = message.payload as
        | {
            page?: number
            start?: number
            end?: number
            result?: { page: number; textChars: number; needsOcr: boolean; hasImages: boolean }
          }
        | undefined
      if (payload?.page != null && payload.start != null && payload.end != null) {
        this.onDetectProgress?.({
          page: payload.page,
          start: payload.start,
          end: payload.end,
          result: payload.result
        })
      }
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.type === 'error') {
      const payload = message.payload as { message?: string } | undefined
      pending.reject(new Error(payload?.message || '重排进程执行失败'))
    } else {
      pending.resolve(message.payload)
    }
  }

  private request(type: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.child
    if (!child) return Promise.reject(new Error('重排进程未启动'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('重排进程响应超时'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.postMessage({ id, type, payload })
    })
  }

  detect(range: { start: number; end: number }): Promise<unknown> {
    return this.request('detect', range, 30 * 60_000)
  }

  outline(): Promise<{ outline: OutlineAnchor[] }> {
    return this.request('outline', null, 30_000) as Promise<{ outline: OutlineAnchor[] }>
  }

  page(payload: { page: number; needsOcr: boolean; forceOcr: boolean }): Promise<{
    record: ReflowPageRecord
    images: ReflowPageImage[]
    pendingOcr?: boolean
    ocrImage?: ArrayBuffer
    imageWidth?: number
    imageHeight?: number
    visuals?: ReflowVisualRequest[]
    ocrRenderNeeded?: boolean
  }> {
    return this.request('page', payload, 5 * 60_000) as Promise<{
      record: ReflowPageRecord
      images: ReflowPageImage[]
      pendingOcr?: boolean
      ocrImage?: ArrayBuffer
      imageWidth?: number
      imageHeight?: number
      visuals?: ReflowVisualRequest[]
      ocrRenderNeeded?: boolean
    }>
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('重排进程已关闭'))
    }
    this.pending.clear()
    if (child) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
  }
}

interface OcrRawResult {
  text: string
  confidence: number
  results: {
    text: string
    confidence: number
    box: { x: number; y: number; width: number; height: number }
  }[]
}

/** 独立 OCR utilityProcess 客户端。仅做推理，不加载 pdf.js。 */
class OcrClient {
  private child: Electron.UtilityProcess | null = null
  private pending = new Map<number, PendingRequest>()
  private nextId = 1

  async start(modelDir: string): Promise<void> {
    const workerPath = join(__dirname, 'ocrWorker.js')
    if (!existsSync(workerPath)) throw new Error('OCR 进程文件缺失，请重新安装应用')
    const child = utilityProcess.fork(workerPath, [], {
      serviceName: 'jingyu-ocr',
      stdio: 'pipe'
    })
    this.child = child
    child.on('message', (message: WorkerMessage) => this.handleMessage(message))
    child.on('exit', (code) => {
      const error = new Error(`OCR 进程异常退出（代码 ${code ?? '未知'}）`)
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.pending.clear()
      this.child = null
    })
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) console.warn('[ocr worker]', text.slice(0, 500))
    })
    await this.request('init', { modelDir }, 120_000)
  }

  private handleMessage(message: WorkerMessage): void {
    if (!message || typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.type === 'error') {
      const payload = message.payload as { message?: string } | undefined
      pending.reject(new Error(payload?.message || 'OCR 推理失败'))
    } else {
      pending.resolve(message.payload)
    }
  }

  private request(type: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.child
    if (!child) return Promise.reject(new Error('OCR 进程未启动'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('OCR 推理超时'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.postMessage({ id, type, payload })
    })
  }

  recognize(image: ArrayBuffer): Promise<OcrRawResult> {
    return this.request('recognize', { image }, 3 * 60_000) as Promise<OcrRawResult>
  }

  isAlive(): boolean {
    return this.child !== null
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('OCR 进程已关闭'))
    }
    this.pending.clear()
    if (child) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
  }
}

function normalizeOcrRect(
  x: number,
  y: number,
  width: number,
  height: number,
  pageWidth: number,
  pageHeight: number
): [number, number, number, number] {
  return [
    Math.max(0, Math.min(x / pageWidth, 1)),
    Math.max(0, Math.min(y / pageHeight, 1)),
    Math.max(0.0005, Math.min(width / pageWidth, 1)),
    Math.max(0.0005, Math.min(height / pageHeight, 1))
  ]
}

const OCR_AMBIGUOUS_ONLY_RE =
  /^[\uFFFD\u25A1\u25A0\u25A2\u25A3\u25CB\u25CFOo0Il1|_~`^.,:;!?\-+=*C]+$/

function ocrNoise(text: string, confidence?: number | null): boolean {
  const compact = text.replace(/\s+/g, '')
  if (!compact) return true
  if (typeof confidence === 'number' && confidence < 0.35) return true
  if (OCR_AMBIGUOUS_ONLY_RE.test(compact)) return true
  const boxes = (compact.match(/[\u25A1\u25A0\u25A2\u25A3\u25CB\u25CF]/g) ?? []).length
  if (boxes > 0 && boxes / compact.length > 0.12) return true
  const repeated = (compact.match(/[O0\u25A1\u25A0C]{3,}/g) ?? []).join('').length
  if (repeated / compact.length > 0.35) return true
  const cjk = (compact.match(/[\u3400-\u9fff]/g) ?? []).length
  const alnum = (compact.match(/[A-Za-z0-9]/g) ?? []).length
  if (cjk === 0 && alnum === 0) return true
  if (cjk === 0) {
    const confusable = (compact.match(/[Oo0Il1|~`^]/g) ?? []).length
    if (confusable / compact.length > 0.5 && !/[a-z]{3,}/.test(compact)) return true
    return false
  }
  const confusable = (compact.match(/[Oo0Il1|~`^]/g) ?? []).length
  if (confusable / compact.length > 0.65 && cjk / compact.length < 0.2) return true
  return false
}

function ocrTextGarbageRatio(text: string): number {
  const compact = text.replace(/\s+/g, '')
  if (!compact) return 1
  const garbage =
    compact.match(/[\uFFFD\u25A1\u25A0\u25A2\u25A3\u25CB\u25CF]/g)?.length ?? 0
  return garbage / compact.length
}

function buildOcrLines(
  raw: OcrRawResult,
  width: number,
  height: number
): ReflowPageRecord['lines'] {
  const items = (raw.results ?? [])
    .filter((item) => item.text?.trim() && !ocrNoise(item.text, item.confidence))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
  const groups: { center: number; height: number; items: typeof items }[] = []
  for (const item of items) {
    const center = item.box.y + item.box.height / 2
    let group = groups.find(
      (entry) => Math.abs(entry.center - center) <= Math.max(entry.height * 0.55, item.box.height * 0.45)
    )
    if (!group) {
      group = { center, height: item.box.height, items: [] }
      groups.push(group)
    }
    group.height = Math.max(group.height, item.box.height)
    group.items.push(item)
  }
  groups.sort((a, b) => a.center - b.center)
  const lines: ReflowPageRecord['lines'] = []
  for (const group of groups) {
    group.items.sort((a, b) => a.box.x - b.box.x)
    const splitGap = Math.max(group.height * 1.3, width * 0.03)
    const segments: typeof group.items[] = []
    let segment: typeof group.items = []
    let prevRight = -Infinity
    for (const item of group.items) {
      const right = item.box.x + item.box.width
      if (segment.length > 0 && item.box.x - prevRight > splitGap) {
        segments.push(segment)
        segment = []
        prevRight = -Infinity
      }
      segment.push(item)
      prevRight = Math.max(prevRight, right)
    }
    if (segment.length > 0) segments.push(segment)
    for (const part of segments) {
      let text = ''
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      let confidenceSum = 0
      let confidenceWeight = 0
      for (const item of part) {
        if (text && /[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(item.text)) text += ' '
        text += item.text
        minX = Math.min(minX, item.box.x)
        maxX = Math.max(maxX, item.box.x + item.box.width)
        minY = Math.min(minY, item.box.y)
        maxY = Math.max(maxY, item.box.y + item.box.height)
        const weight = Math.max(1, item.text.replace(/\s+/g, '').length)
        confidenceSum += item.confidence * weight
        confidenceWeight += weight
      }
      const clean = normalizeReflowText(text)
      if (!clean || ocrNoise(clean)) continue
      const [x, y, lineWidth, lineHeight] = normalizeOcrRect(
        minX,
        minY,
        Math.max(maxX - minX, 1),
        Math.max(maxY - minY, 1),
        width,
        height
      )
      lines.push({
        text: clean,
        x,
        y,
        width: lineWidth,
        height: lineHeight,
        size: Math.min(Math.max((maxY - minY) / height, 0.002), 0.2),
        confidence: confidenceWeight > 0 ? confidenceSum / confidenceWeight : 0
      })
    }
  }
  return lines
}

async function cropOcrFigures(
  imageBuffer: ArrayBuffer,
  lines: ReflowPageRecord['lines'],
  width: number,
  height: number,
  page: number,
  imageDir: string
): Promise<ReflowPageImage[]> {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas')
  const image = await loadImage(Buffer.from(imageBuffer))
  const sourceCanvas = createCanvas(width, height)
  const sourceCtx = sourceCanvas.getContext('2d')
  sourceCtx.drawImage(image, 0, 0, width, height)

  const gaps: { y: number; height: number }[] = []
  let cursor = 0.06
  for (const line of [...lines].sort((a, b) => a.y - b.y)) {
    const gap = line.y - cursor
    if (gap > 0.12 && line.y < 0.94) gaps.push({ y: cursor, height: gap })
    cursor = Math.max(cursor, line.y + line.height)
  }
  if (0.94 - cursor > 0.12) gaps.push({ y: cursor, height: 0.94 - cursor })

  const hasContent = (sx: number, sy: number, sw: number, sh: number): boolean => {
    const stepX = Math.max(1, Math.floor(sw / 24))
    const stepY = Math.max(1, Math.floor(sh / 24))
    let min = 255
    let max = 0
    let samples = 0
    for (let y = sy; y < sy + sh; y += stepY) {
      for (let x = sx; x < sx + sw; x += stepX) {
        const data = sourceCtx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data
        const luminance = data[0] * 0.299 + data[1] * 0.587 + data[2] * 0.114
        min = Math.min(min, luminance)
        max = Math.max(max, luminance)
        samples++
      }
    }
    return samples > 0 && max - min > 14
  }

  const images: ReflowPageImage[] = []
  for (let i = 0; i < Math.min(gaps.length, 2); i++) {
    const gap = gaps[i]
    const sx = Math.floor(0.05 * width)
    const sy = Math.floor(gap.y * height)
    const sw = Math.max(1, Math.floor(0.9 * width))
    const sh = Math.max(1, Math.floor(gap.height * height))
    if (sy + sh > height) continue
    if (!hasContent(sx, sy, sw, sh)) continue
    const out = createCanvas(Math.min(1200, sw), Math.max(1, Math.round((sh / sw) * Math.min(1200, sw))))
    const ctx = out.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
    const id = `${page + 1}-image-${i}`
    const file = `${id}.jpg`
    await fs.writeFile(join(imageDir, file), await out.encode('jpeg', 82))
    images.push({
      id,
      page,
      role: 'image',
      x: sx / width,
      y: sy / height,
      width: sw / width,
      height: sh / height,
      widthPx: out.width,
      heightPx: out.height,
      file
    })
  }
  return images
}

async function finalizeOcrRecord(
  bookId: string,
  result: {
    record: ReflowPageRecord
    ocrImage?: ArrayBuffer
    imageWidth?: number
    imageHeight?: number
  },
  raw: OcrRawResult,
  imageDir: string
): Promise<ReflowPageRecord> {
  const width = result.imageWidth ?? 1
  const height = result.imageHeight ?? 1
  const lines = buildOcrLines(raw, width, height)
  let confidenceWeight = 0
  let confidenceSum = 0
  for (const line of lines) {
    const weight = Math.max(1, (line.text ?? '').replace(/\s+/g, '').length)
    confidenceSum += (line.confidence ?? 0) * weight
    confidenceWeight += weight
  }
  const confidence = confidenceWeight > 0 ? confidenceSum / confidenceWeight : 0
  const text = lines.map((line) => line.text).join('\n')
  const garbageRatio = ocrTextGarbageRatio(text)
  const usable =
    lines.length > 0 &&
    garbageRatio <= 0.18 &&
    confidence >= 0.42 &&
    text.replace(/\s+/g, '').length >= 4
  let images: ReflowPageImage[] = []
  if (result.ocrImage && usable) {
    try {
      images = await cropOcrFigures(result.ocrImage, lines, width, height, result.record.page, imageDir)
    } catch {
      images = []
    }
  }
  void bookId
  return {
    page: result.record.page,
    source: usable ? 'ocr' : 'failed',
    text: usable ? text : '',
    lines: usable ? lines : [],
    images,
    confidence: usable ? confidence : null,
    lowConfidence: usable && confidence < REFLOW_LOW_CONFIDENCE,
    error: usable
      ? null
      : lines.length > 0
        ? 'OCR 识别质量过低，请查看原页'
        : '未识别到文字',
    engine: usable ? REFLOW_OCR_ENGINE_TAG : 'failed'
  }
}

interface RunnerState {
  job: ReflowJob
  book: Book
  tempDir: string
  version: string
  forceOcr: boolean
  paused: boolean
  canceled: boolean
  restartRequested: boolean
}

let activeJobId: string | null = null
let currentRunner: RunnerState | null = null
let worker: WorkerClient | null = null
let regionRenderer: RegionRenderer | null = null
const queue: { bookId: string; options: ReflowStartOptions }[] = []
let running = false

function ensureRegionRenderer(): RegionRenderer {
  if (!regionRenderer) regionRenderer = new RegionRenderer()
  return regionRenderer
}

async function releaseRegionRenderer(): Promise<void> {
  const current = regionRenderer
  regionRenderer = null
  if (!current) return
  try {
    await current.dispose()
  } catch {
    /* ignore */
  }
}

function reflowRoot(): string {
  return join(app.getPath('userData'), 'reflow')
}

function bookDir(bookId: string): string {
  return join(reflowRoot(), bookId)
}

function versionDir(bookId: string, version: string): string {
  return join(bookDir(bookId), version)
}

function tempDir(bookId: string, version: string): string {
  return join(bookDir(bookId), `.tmp-${version}`)
}

function jobMetaDir(bookId: string): string {
  return join(bookDir(bookId), '.jobs')
}

function jobMetaPath(bookId: string, jobId: string): string {
  return join(jobMetaDir(bookId), `${sanitizeId(jobId)}.json`)
}

function sanitizeId(value: string): string {
  return value.replace(/[^0-9A-Za-z_-]/g, '')
}

function persistJobTargets(bookId: string, jobId: string, targetPages: number[]): void {
  mkdirSync(jobMetaDir(bookId), { recursive: true })
  writeFileSync(jobMetaPath(bookId, jobId), JSON.stringify({ targetPages }))
}

function loadJobTargets(bookId: string, jobId: string): number[] | null {
  try {
    const raw = readFileSync(jobMetaPath(bookId, jobId), 'utf8')
    const parsed = JSON.parse(raw) as { targetPages?: unknown }
    if (!Array.isArray(parsed.targetPages)) return null
    const pages = parsed.targetPages
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value))
    if (pages.length === 0) return null
    return [...new Set(pages)].sort((a, b) => a - b)
  } catch {
    return null
  }
}

function hydrateJob(job: ReflowJob | null): ReflowJob | null {
  if (!job) return null
  const targetPages = loadJobTargets(job.bookId, job.id)
  return targetPages ? { ...job, targetPages } : job
}

function firstExisting(candidates: string[]): string {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[candidates.length - 1]
}

function modelDir(): string {
  return firstExisting([
    join(process.resourcesPath, 'models', 'ppocr-v6-small'),
    join(app.getAppPath(), 'resources', 'models', 'ppocr-v6-small'),
    join(process.cwd(), 'resources', 'models', 'ppocr-v6-small'),
    join(app.getAppPath(), '..', 'resources', 'models', 'ppocr-v6-small')
  ])
}

function pdfjsDir(): string {
  return firstExisting([
    join(app.getAppPath(), 'node_modules', 'pdfjs-dist'),
    join(process.cwd(), 'node_modules', 'pdfjs-dist'),
    join(app.getAppPath(), '..', 'node_modules', 'pdfjs-dist')
  ])
}

function emitStatus(bookId: string): void {
  try {
    const status = buildStatus(bookId)
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('reflow:progress', status)
    }
  } catch {
    /* 书籍可能已被删除 */
  }
}

function emitDetect(bookId: string, done: number, total: number): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('reflow:detect', { bookId, done, total })
  }
}

export function resolveRange(book: Book, range: ReflowRange): { start: number; end: number } {
  const pages = Math.max(0, book.pageCount)
  if (pages === 0) throw new Error('PDF 没有可处理的页面')
  let start = 0
  let end = pages - 1
  if (range.kind === 'from-current') {
    start = Math.max(0, Math.min(Math.floor(range.startPage ?? 0), pages - 1))
  } else if (range.kind === 'range') {
    const rawStart = Math.floor(Number(range.startPage ?? 0))
    const rawEnd = Math.floor(Number(range.endPage ?? pages - 1))
    start = Math.max(0, Math.min(rawStart, pages - 1))
    end = Math.max(0, Math.min(rawEnd, pages - 1))
    if (start > end) throw new Error('页码范围无效：起始页不能大于结束页')
  }
  return { start, end }
}

function pdfBook(bookId: string): Book {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.format !== 'pdf') throw new Error('仅 PDF 文档支持重排阅读')
  if (book.encrypted) throw new Error('加密 PDF 受权限保护，不会通过 OCR 绕过限制')
  if (!existsSync(book.filePath)) throw new Error('PDF 文件丢失或已被移动')
  if (book.pageCount <= 0) throw new Error('PDF 页数未知，请先打开一次原版阅读')
  return book
}

function sourceStat(book: Book): { size: number; mtime: number } {
  try {
    const stat = statSync(book.filePath)
    return { size: stat.size, mtime: Math.floor(stat.mtimeMs) }
  } catch {
    return { size: 0, mtime: 0 }
  }
}

function isStale(artifact: ReflowArtifact, book: Book): boolean {
  const stat = sourceStat(book)
  if (stat.size !== artifact.sourceSize || stat.mtime !== artifact.sourceMtime) return true
  return !existsSync(artifact.dir) || !existsSync(join(artifact.dir, 'book.epub'))
}

export function getStatus(bookId: string): ReflowStatus {
  return buildStatus(bookId)
}

function buildStatus(bookId: string): ReflowStatus {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  const artifact = reflowRepo.getActiveArtifact(bookId)
  const job = hydrateJob(reflowRepo.getLatestJob(bookId))
  const stats = reflowRepo.pageStats(bookId)
  const stale = artifact ? isStale(artifact, book) : false
  const stat = sourceStat(book)
  return {
    bookId,
    hasArtifact: !!artifact && !stale,
    version: artifact?.version ?? null,
    stale,
    rangeStart: artifact?.rangeStart ?? 0,
    rangeEnd: artifact?.rangeEnd ?? Math.max(0, book.pageCount - 1),
    pages: artifact?.pages ?? 0,
    chapters: artifact?.chapters ?? 0,
    chars: artifact?.chars ?? 0,
    bytes: artifact?.bytes ?? 0,
    ocrPages: artifact?.ocrPages ?? stats.ocr,
    textPages: artifact?.textPages ?? stats.text,
    failedPages: artifact?.failedPages ?? stats.failed,
    lowConfPages: artifact?.lowConfPages ?? stats.lowConf,
    hasOcrData: stats.pages > 0,
    ocrBytes: reflowRepo.pageBytes(bookId),
    sourceSize: stat.size,
    sourceMtime: stat.mtime,
    artifactAt: artifact?.createdAt ?? 0,
    job,
    lastError: job?.status === 'failed' ? job.error : null
  }
}

async function detectRange(
  book: Book,
  range: ReflowRange
): Promise<{ detection: ReflowDetection; start: number; end: number }> {
  const { start, end } = resolveRange(book, range)
  const total = end - start + 1
  const existing = reflowRepo.planStats(book.id, start, end)
  if (existing.pages >= total) {
    return {
      start,
      end,
      detection: {
        bookId: book.id,
        pages: total,
        textPages: existing.text,
        ocrPages: existing.ocr,
        failedPages: 0,
        rangeStart: start,
        rangeEnd: end,
        estimatedBytes: existing.ocr * OCR_PAGE_ESTIMATE_BYTES + existing.text * REFLOW_PAGE_ESTIMATE_BYTES,
        detectedAt: Date.now()
      }
    }
  }

  const client = new WorkerClient((payload) => {
    if (payload.result) {
      reflowRepo.savePlan(book.id, {
        page: payload.result.page,
        needsOcr: payload.result.needsOcr,
        textChars: payload.result.textChars,
        hasImages: payload.result.hasImages,
        detectedAt: Date.now()
      })
    }
    emitDetect(book.id, payload.page - start + 1, total)
  })
  await client.start({
    filePath: book.filePath,
    modelDir: modelDir(),
    imageDir: join(bookDir(book.id), '.detect'),
    pdfjsDir: pdfjsDir()
  })
  try {
    await client.detect({ start, end })
  } finally {
    await client.stop()
  }
  const stats = reflowRepo.planStats(book.id, start, end)
  return {
    start,
    end,
    detection: {
      bookId: book.id,
      pages: total,
      textPages: stats.text,
      ocrPages: stats.ocr,
      failedPages: Math.max(0, total - stats.pages),
      rangeStart: start,
      rangeEnd: end,
      estimatedBytes: stats.ocr * OCR_PAGE_ESTIMATE_BYTES + stats.text * REFLOW_PAGE_ESTIMATE_BYTES,
      detectedAt: Date.now()
    }
  }
}

export async function detect(bookId: string, range: ReflowRange): Promise<ReflowDetection> {
  const book = pdfBook(bookId)
  const { detection } = await detectRange(book, range)
  return detection
}

export async function estimate(bookId: string, range: ReflowRange): Promise<ReflowEstimate> {
  const book = pdfBook(bookId)
  const { start, end } = resolveRange(book, range)
  const total = end - start + 1
  const stats = reflowRepo.planStats(bookId, start, end)
  const detected = stats.pages >= total
  const ocrPages = detected ? stats.ocr : 0
  const textPages = detected ? stats.text : 0
  const estimatedBytes = detected
    ? ocrPages * OCR_PAGE_ESTIMATE_BYTES + textPages * REFLOW_PAGE_ESTIMATE_BYTES
    : 0
  const freeBytes = await freeDisk()
  const requiredBytes = detected ? estimatedBytes + REFLOW_DISK_MARGIN_BYTES : 0
  return {
    bookId,
    rangeStart: start,
    rangeEnd: end,
    pages: total,
    textPages,
    ocrPages,
    failedPages: 0,
    estimatedBytes,
    freeBytes,
    requiredBytes,
    enough: !detected || freeBytes >= requiredBytes,
    detected,
    detection: null
  }
}

async function freeDisk(): Promise<number> {
  try {
    await fs.mkdir(reflowRoot(), { recursive: true })
    const stats = await fs.statfs(reflowRoot())
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return 0
  }
}

function activeJobForBook(bookId: string): ReflowJob | null {
  const job = hydrateJob(reflowRepo.getLatestJob(bookId))
  if (!job) return null
  if (job.status === 'queued' || job.status === 'running' || job.status === 'paused') return job
  return null
}

export function start(bookId: string, options: ReflowStartOptions): ReflowJob {
  const book = pdfBook(bookId)
  const existing = activeJobForBook(bookId)
  if (existing && (existing.status === 'running' || existing.status === 'queued')) {
    throw new Error('这本书已经有正在进行的重排任务')
  }
  const { start: rangeStart, end: rangeEnd } = resolveRange(book, options.range)
  const total = rangeEnd - rangeStart + 1
  const job: ReflowJob = {
    id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    bookId,
    status: 'queued',
    rangeStart,
    rangeEnd,
    cursor: rangeStart,
    total,
    processed: 0,
    ocrPages: 0,
    failedPages: 0,
    lowConfPages: 0,
    error: null,
    version: null,
    targetPages: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  reflowRepo.createJob(job)
  queue.push({ bookId, options })
  emitStatus(bookId)
  void pumpQueue()
  return hydrateJob(reflowRepo.getJob(job.id)) ?? job
}

async function pumpQueue(): Promise<void> {
  if (running) return
  running = true
  try {
    while (queue.length > 0) {
      const next = queue.shift()!
      let job = reflowRepo.getLatestJob(next.bookId)
      if (!job || job.status !== 'queued') continue
      try {
        await runJob(next.bookId, job.id, next.options, false)
      } catch (error) {
        const failed = reflowRepo.getJob(job.id)
        if (failed) {
          failed.status = 'failed'
          failed.error = (error as Error).message
          reflowRepo.updateJob(failed)
          emitStatus(next.bookId)
        }
      }
    }
  } finally {
    running = false
  }
}

async function copyExistingImages(bookId: string, target: string): Promise<void> {
  const artifacts = reflowRepo.listArtifacts(bookId)
  await fs.mkdir(join(target, 'images'), { recursive: true })
  for (const artifact of artifacts) {
    const source = join(artifact.dir, 'images')
    if (!existsSync(source)) continue
    try {
      await fs.cp(source, join(target, 'images'), { recursive: true, force: false, errorOnExist: false })
    } catch {
      /* 图片复制失败时对应页面会重新处理 */
    }
  }
}

async function clearTargetPageImages(target: string, pages: number[]): Promise<void> {
  if (pages.length === 0) return
  const imagesDir = join(target, 'images')
  const prefixes = pages.map((page) => `${page + 1}-`)
  const entries = await fs.readdir(imagesDir).catch(() => [] as string[])
  for (const entry of entries) {
    if (!prefixes.some((prefix) => entry.startsWith(prefix))) continue
    await fs.rm(join(imagesDir, entry), { force: true }).catch(() => undefined)
  }
}

async function runJob(
  bookId: string,
  jobId: string,
  options: ReflowStartOptions,
  resume: boolean
): Promise<void> {
  const book = pdfBook(bookId)
  let job = hydrateJob(reflowRepo.getJob(jobId))
  if (!job) throw new Error('任务不存在')
  const localTargets = job.targetPages && job.targetPages.length > 0 ? job.targetPages : null
  const remainingTargets = localTargets ? remainingRetryPages(localTargets, job.processed) : []

  const version = job.version || newVersion()
  const dir = tempDir(bookId, version)
  if (!resume || !existsSync(dir)) {
    await fs.mkdir(dir, { recursive: true })
    await copyExistingImages(bookId, dir)
    if (remainingTargets.length > 0) await clearTargetPageImages(dir, remainingTargets)
  } else {
    await fs.mkdir(join(dir, 'images'), { recursive: true })
  }

  const runner: RunnerState = {
    job,
    book,
    tempDir: dir,
    version,
    forceOcr: !!options.forceOcr,
    paused: false,
    canceled: false,
    restartRequested: false
  }
  currentRunner = runner
  activeJobId = jobId

  job.status = 'running'
  job.version = version
  job.error = null
  reflowRepo.updateJob(job)
  emitStatus(bookId)

  const clientRef: { current: WorkerClient | null } = { current: null }
  const ocrRef: { current: OcrClient | null } = { current: null }
  let consecutiveFailures = 0
  let pagesSinceRestart = 0
  let ocrPagesSinceRestart = 0
  let outline: OutlineAnchor[] = []

  const ensureWorker = async (): Promise<WorkerClient> => {
    if (clientRef.current) return clientRef.current
    const next = new WorkerClient()
    await next.start({
      filePath: book.filePath,
      modelDir: modelDir(),
      imageDir: join(dir, 'images'),
      pdfjsDir: pdfjsDir()
    })
    clientRef.current = next
    worker = next
    return next
  }

  const ensureOcr = async (): Promise<OcrClient> => {
    if (ocrRef.current?.isAlive()) return ocrRef.current
    if (ocrRef.current) {
      const dead = ocrRef.current
      ocrRef.current = null
      await dead.stop().catch(() => undefined)
    }
    const next = new OcrClient()
    await next.start(modelDir())
    ocrRef.current = next
    return next
  }

  const recognizeWithRetry = async (image: ArrayBuffer): Promise<OcrRawResult> => {
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ocr = await ensureOcr()
        return await ocr.recognize(image)
      } catch (error) {
        lastError = error
        const dead = ocrRef.current
        ocrRef.current = null
        await dead?.stop().catch(() => undefined)
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('OCR 识别失败')
  }

  const failedRecord = (page: number, message: string): ReflowPageRecord => ({
    page,
    source: 'failed',
    text: '',
    lines: [],
    images: [],
    confidence: null,
    lowConfidence: false,
    error: message,
    engine: 'failed'
  })

  /** 将矢量插图 / 公式 / 表格交由隐藏渲染窗口栅格化，并避免与正文重复 */
  const attachVisuals = async (
    record: ReflowPageRecord,
    visuals: ReflowVisualRequest[]
  ): Promise<void> => {
    if (visuals.length === 0) return
    const removedLines = new Set<number>()
    let failed = 0
    for (const visual of visuals) {
      if (record.images.length >= REFLOW_MAX_PAGE_IMAGES) break
      try {
        const rendered = await ensureRegionRenderer().renderRegion(book.filePath, record.page, visual)
        if (rendered.width < 12 || rendered.height < 8) throw new Error('区域尺寸异常')
        if (rendered.data.length < 512) throw new Error('区域内容为空')
        const ext = visual.format === 'jpeg' ? 'jpg' : 'png'
        const id = `${record.page + 1}-${visual.role}-${record.images.length}`
        const file = `${id}.${ext}`
        await fs.writeFile(join(dir, 'images', file), rendered.data)
        record.images.push({
          id,
          page: record.page,
          role: visual.role,
          x: visual.region[0],
          y: visual.region[1],
          width: visual.region[2],
          height: visual.region[3],
          widthPx: rendered.width,
          heightPx: rendered.height,
          file
        })
        for (const index of visual.lineIndexes ?? []) removedLines.add(index)
      } catch (visualError) {
        failed++
        if (process.env.JINGYU_REFLOW_DEBUG) console.warn('[reflow-visual]', visualError)
      }
    }
    if (removedLines.size > 0) {
      record.lines = record.lines.filter((_, index) => !removedLines.has(index))
      record.text = record.lines.map((line) => line.text).join('\n')
    }
    if (failed > 0) {
      // 保留原页入口与缺失提示，不静默丢弃内容
      record.error = record.error || '部分插图、公式或表格未能可靠渲染，请查看原页'
    }
  }

  const extractRecord = async (client: WorkerClient, page: number, needsOcr: boolean): Promise<ReflowPageRecord> => {
    const result = await client.page({ page, needsOcr, forceOcr: runner.forceOcr })
    if (!result.pendingOcr) {
      await attachVisuals(result.record, result.visuals ?? [])
      return result.record
    }
    let ocrImage = result.ocrImage
    let imageWidth = result.imageWidth ?? 0
    let imageHeight = result.imageHeight ?? 0
    try {
      // 优先由 Chromium 隐藏渲染窗口栅格化，避免 Node Canvas 缺字回退成方框后送入 OCR
      const rendered = await ensureRegionRenderer().renderPage(book.filePath, page, REFLOW_OCR_DPI)
      const buffer = rendered.data
      ocrImage = buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength
      ) as ArrayBuffer
      imageWidth = rendered.width
      imageHeight = rendered.height
    } catch (renderError) {
      if (process.env.JINGYU_REFLOW_DEBUG) console.warn('[reflow-ocr-render]', renderError)
    }
    if (!ocrImage) return failedRecord(page, 'OCR 页面渲染失败')
    try {
      const raw = await recognizeWithRetry(ocrImage)
      ocrPagesSinceRestart++
      return await finalizeOcrRecord(
        book.id,
        { record: result.record, ocrImage, imageWidth, imageHeight },
        raw,
        join(dir, 'images')
      )
    } catch (ocrError) {
      return failedRecord(page, (ocrError as Error).message)
    }
  }

  const reusableEngines = new Set<string>([REFLOW_TEXT_ENGINE, REFLOW_OCR_ENGINE_TAG])
  const commitRecord = (
    page: number,
    record: ReflowPageRecord,
    existing: ReflowPageRecord | null
  ): ReflowPageRecord => {
    const preserved =
      record.source === 'failed' && existing && existing.source !== 'failed' ? existing : record
    reflowRepo.savePage(bookId, preserved)
    return preserved
  }
  const retryFailures: { page: number; error: string }[] = []
  const advanceCursor = (page: number): void => {
    if (!localTargets) {
      job.cursor = page + 1
      return
    }
    const index = localTargets.indexOf(page)
    job.cursor = index >= 0 && index + 1 < localTargets.length ? localTargets[index + 1] : job.rangeEnd + 1
  }
  const recordOutcome = (
    page: number,
    record: ReflowPageRecord,
    rawRecord: ReflowPageRecord
  ): void => {
    job.processed++
    advanceCursor(page)
    if (record.source === 'ocr') job.ocrPages++
    if (rawRecord.source === 'failed') {
      job.failedPages++
      consecutiveFailures++
      if (localTargets) {
        retryFailures.push({ page, error: rawRecord.error || '页面处理失败' })
      }
    } else {
      consecutiveFailures = 0
    }
    if (record.lowConfidence) job.lowConfPages++
  }
  const processPage = async (page: number, allowReuse: boolean): Promise<void> => {
    job.cursor = page
    const existingPage = reflowRepo.getPage(bookId, page)
    const plan = reflowRepo.getPlan(bookId, page)
    const canReuse =
      allowReuse &&
      !runner.forceOcr &&
      !!existingPage &&
      existingPage.source !== 'failed' &&
      !!existingPage.engine &&
      reusableEngines.has(existingPage.engine) &&
      (existingPage.images ?? []).every((image) => existsSync(join(dir, 'images', image.file)))

    if (canReuse && existingPage) {
      job.processed++
      advanceCursor(page)
      job.ocrPages += existingPage.source === 'ocr' ? 1 : 0
      job.lowConfPages += existingPage.lowConfidence ? 1 : 0
      reflowRepo.updateJob(job)
      emitStatus(bookId)
      return
    }

    const active = await ensureWorker()
    try {
      const rawRecord = await extractRecord(active, page, plan?.needsOcr ?? false)
      const record = commitRecord(page, rawRecord, existingPage)
      recordOutcome(page, record, rawRecord)
      reflowRepo.updateJob(job)
      emitStatus(bookId)
      pagesSinceRestart++
      if (pagesSinceRestart >= REFLOW_WORKER_RESTART_PAGES) {
        pagesSinceRestart = 0
        await clientRef.current?.stop()
        clientRef.current = null
        worker = null
      }
      if (ocrPagesSinceRestart >= REFLOW_WORKER_RESTART_PAGES) {
        ocrPagesSinceRestart = 0
        await ocrRef.current?.stop()
        ocrRef.current = null
      }
      if (consecutiveFailures >= REFLOW_MAX_CONSECUTIVE_FAILURES) {
        throw new Error('连续多页处理失败，任务已停止')
      }
    } catch (pageError) {
      if ((pageError as Error).message === '连续多页处理失败，任务已停止') throw pageError
      // PDF 进程级失败：重启后重试当前页；仍失败则结束任务
      await clientRef.current?.stop()
      clientRef.current = null
      worker = null
      if (pagesSinceRestart === 0 && consecutiveFailures > 0) throw pageError
      await new Promise((resolve) => setTimeout(resolve, 500))
      try {
        const retry = await ensureWorker()
        const rawRecord = await extractRecord(retry, page, plan?.needsOcr ?? false)
        const record = commitRecord(page, rawRecord, existingPage)
        recordOutcome(page, record, rawRecord)
        reflowRepo.updateJob(job)
        emitStatus(bookId)
      } catch {
        const failureRecord = failedRecord(page, (pageError as Error).message)
        commitRecord(page, failureRecord, existingPage)
        recordOutcome(page, failureRecord, failureRecord)
        reflowRepo.updateJob(job)
        emitStatus(bookId)
        if (consecutiveFailures >= REFLOW_MAX_CONSECUTIVE_FAILURES) {
          throw new Error('连续多页处理失败，任务已停止')
        }
      }
    }
  }
  try {
    try {
      const client = await ensureWorker()
      outline = (await client.outline())?.outline ?? []
    } catch {
      outline = []
    }
    if (localTargets) {
      for (const page of remainingTargets) {
        if (runner.canceled || runner.paused) break
        await processPage(page, false)
      }
    } else {
      while (job.cursor <= job.rangeEnd) {
        if (runner.canceled || runner.paused) break
        await processPage(job.cursor, true)
      }
    }

    if (runner.canceled) {
      job.status = 'canceled'
      job.error = null
      reflowRepo.updateJob(job)
      await removeDir(dir)
      emitStatus(bookId)
      return
    }
    if (runner.paused) {
      job.status = 'paused'
      reflowRepo.updateJob(job)
      emitStatus(bookId)
      return
    }

    // 全部页处理完成：若没有任何成功页面，保留上一有效版本，不生成残缺产物
    const failedPages = job.failedPages
    if (localTargets && !shouldPublishRetry(localTargets, failedPages)) {
      job.status = failedPages >= job.total ? 'failed' : 'partial'
      job.error = retryFailures[0]?.error || '目标页重新处理失败'
      reflowRepo.updateJob(job)
      await removeDir(dir)
      activeJobId = null
      emitStatus(bookId)
      return
    }
    const anySuccess = job.processed - failedPages > 0
    if (!anySuccess) {
      job.status = 'failed'
      job.error = '没有成功处理任何页面'
      reflowRepo.updateJob(job)
      await removeDir(dir)
      emitStatus(bookId)
      return
    }

    job.status = 'running'
    reflowRepo.updateJob(job)
    emitStatus(bookId)
    await rebuildArtifact(book, job, dir, outline)

    job.status = failedPages > 0 ? 'partial' : 'completed'
    job.error = null
    reflowRepo.updateJob(job)
    activeJobId = null
    emitStatus(bookId)
    void cleanupOldVersions(bookId, job.version)
  } finally {
    currentRunner = null
    activeJobId = null
    await clientRef.current?.stop()
    await ocrRef.current?.stop()
    worker = null
    await releaseRegionRenderer()
  }
}

async function rebuildArtifact(
  book: Book,
  job: ReflowJob,
  dir: string,
  outline: OutlineAnchor[] = []
): Promise<void> {
  const rawPages = reflowRepo.listPages(book.id, job.rangeStart, job.rangeEnd)
  if (rawPages.length === 0) throw new Error('没有可用的页面数据')
  const pages = collectRangePages(rawPages, job.rangeStart, job.rangeEnd)
  const { chapters, stats } = recoverChapters(pages, outline)
  if (chapters.length === 0) throw new Error('未能恢复任何正文内容')

  const images: ReflowPageImage[] = []
  for (const page of pages) {
    for (const image of page.images ?? []) {
      if (images.length >= REFLOW_MAX_PAGE_IMAGES * pages.length) break
      images.push(image)
    }
  }

  const artifactChapters: ArtifactChapter[] = chapters.map((chapter) => ({
    index: chapter.index,
    title: chapter.title,
    level: chapter.level,
    startPage: chapter.startPage,
    endPage: chapter.endPage,
    chars: chapter.chars,
    blocks: chapter.blocks
  }))

  const chapterRows = artifactChapters.map((chapter) => ({
    index: chapter.index,
    title: chapter.title,
    startPage: chapter.startPage,
    endPage: chapter.endPage,
    chars: chapter.chars,
    content: JSON.stringify(chapter.blocks)
  }))

  const stat = sourceStat(book)
  const result = await writeArtifact({
    bookId: book.id,
    version: job.version!,
    dir,
    title: book.title,
    author: book.author,
    chapters: artifactChapters,
    pages,
    images,
    rangeStart: job.rangeStart,
    rangeEnd: job.rangeEnd,
    sourceSize: stat.size,
    sourceMtime: stat.mtime,
    stats: {
      pages: pages.length,
      chapters: artifactChapters.length,
      chars: artifactChapters.reduce((sum, chapter) => sum + chapter.chars, 0),
      ocrPages: pages.filter((page) => page.source === 'ocr').length,
      textPages: pages.filter((page) => page.source === 'text').length,
      failedPages: pages.filter((page) => page.source === 'failed').length,
      lowConfPages: pages.filter((page) => page.lowConfidence).length
    },
    engine: `${REFLOW_ALGORITHM_VERSION}/ppocr-v6-small@${REFLOW_OCR_DPI}dpi`
  })

  const finalDir = versionDir(book.id, job.version!)
  await moveDir(dir, finalDir)
  reflowRepo.saveChapters(book.id, job.version!, chapterRows)
  const artifact: ReflowArtifact = {
    bookId: book.id,
    version: job.version!,
    status: 'ready',
    dir: finalDir,
    pages: pages.length,
    chapters: artifactChapters.length,
    chars: artifactChapters.reduce((sum, chapter) => sum + chapter.chars, 0),
    bytes: result.bytes,
    ocrPages: pages.filter((page) => page.source === 'ocr').length,
    textPages: pages.filter((page) => page.source === 'text').length,
    failedPages: pages.filter((page) => page.source === 'failed').length,
    lowConfPages: pages.filter((page) => page.lowConfidence).length,
    rangeStart: job.rangeStart,
    rangeEnd: job.rangeEnd,
    sourceSize: stat.size,
    sourceMtime: stat.mtime,
    manifest: { chapters: stats, images },
    active: true,
    createdAt: Date.now()
  }
  reflowRepo.insertArtifact(artifact)
  reflowRepo.activateArtifact(book.id, job.version!)
}

async function cleanupOldVersions(bookId: string, keepVersion: string): Promise<void> {
  const artifacts = reflowRepo.listArtifacts(bookId)
  for (const artifact of artifacts) {
    if (artifact.version === keepVersion) continue
    reflowRepo.deleteArtifact(bookId, artifact.version)
    await removeDir(artifact.dir)
  }
  const entries = await fs.readdir(bookDir(bookId)).catch(() => [] as string[])
  for (const entry of entries) {
    if (entry.startsWith('.tmp-') && entry !== `.tmp-${keepVersion}`) {
      await removeDir(join(bookDir(bookId), entry))
    }
  }
}

export function pause(bookId: string): ReflowJob | null {
  if (currentRunner && currentRunner.book.id === bookId) {
    currentRunner.paused = true
  }
  const job = activeJobForBook(bookId)
  if (!job) return null
  if (job.status === 'queued') {
    const index = queue.findIndex((item) => item.bookId === bookId)
    if (index >= 0) queue.splice(index, 1)
    job.status = 'paused'
    reflowRepo.updateJob(job)
    emitStatus(bookId)
  }
  return hydrateJob(reflowRepo.getJob(job.id))
}

export function resume(bookId: string): ReflowJob | null {
  const job = activeJobForBook(bookId)
  if (!job) return null
  if (job.status === 'paused') {
    job.status = 'queued'
    job.error = null
    reflowRepo.updateJob(job)
    queue.push({ bookId, options: { range: { kind: 'range', startPage: job.rangeStart, endPage: job.rangeEnd } } })
    emitStatus(bookId)
    void pumpQueue()
    return hydrateJob(reflowRepo.getJob(job.id))
  }
  return job
}

export function cancel(bookId: string): ReflowJob | null {
  if (currentRunner && currentRunner.book.id === bookId) {
    currentRunner.canceled = true
  }
  const index = queue.findIndex((item) => item.bookId === bookId)
  if (index >= 0) queue.splice(index, 1)
  const job = activeJobForBook(bookId)
  if (!job) return null
  if (job.status === 'queued' || job.status === 'paused') {
    job.status = 'canceled'
    reflowRepo.updateJob(job)
    void removeDir(tempDir(bookId, job.version || '')).catch(() => undefined)
    emitStatus(bookId)
  }
  return hydrateJob(reflowRepo.getJob(job.id))
}

export function retry(bookId: string): ReflowJob | null {
  const book = pdfBook(bookId)
  const last = reflowRepo.getLatestJob(bookId)
  const artifact = reflowRepo.getActiveArtifact(bookId)
  if (!last && !artifact) throw new Error('没有可重试的任务')
  // 重试必须覆盖完整产物区间：成功页会走缓存复用，失败页重新处理，避免残缺重建
  const rangeStart = artifact ? artifact.rangeStart : last!.rangeStart
  const rangeEnd = artifact ? artifact.rangeEnd : last!.rangeEnd
  return start(bookId, {
    range: { kind: 'range', startPage: rangeStart, endPage: rangeEnd }
  })
}

export function regenerate(bookId: string, options: ReflowStartOptions): ReflowJob {
  return start(bookId, options)
}

export function retryPages(bookId: string, pages?: number[]): ReflowJob | null {
  const artifact = activeArtifact(bookId)
  if (activeJobForBook(bookId)) throw new Error('这本书已经有正在进行的重排任务')
  const records = reflowRepo.listPages(bookId, artifact.rangeStart, artifact.rangeEnd)
  const targets = resolveRetryTargets(records, artifact.rangeStart, artifact.rangeEnd, pages)
  const job: ReflowJob = {
    id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    bookId,
    status: 'queued',
    rangeStart: artifact.rangeStart,
    rangeEnd: artifact.rangeEnd,
    cursor: targets[0],
    total: targets.length,
    processed: 0,
    ocrPages: 0,
    failedPages: 0,
    lowConfPages: 0,
    error: null,
    version: null,
    targetPages: targets,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  persistJobTargets(bookId, job.id, targets)
  reflowRepo.createJob(job)
  queue.push({
    bookId,
    options: { range: { kind: 'range', startPage: artifact.rangeStart, endPage: artifact.rangeEnd } }
  })
  emitStatus(bookId)
  void pumpQueue()
  return hydrateJob(reflowRepo.getJob(job.id)) ?? job
}

export function getJob(bookId: string): ReflowJob | null {
  return activeJobForBook(bookId)
}

function activeArtifact(bookId: string): ReflowArtifact {
  const artifact = reflowRepo.getActiveArtifact(bookId)
  if (!artifact) throw new Error('尚未生成重排版本')
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  if (isStale(artifact, book)) throw new Error('重排数据已失效，请重新生成')
  return artifact
}

const chapterLevelCache = new Map<string, Map<number, number>>()

async function artifactChapterLevels(artifact: ReflowArtifact): Promise<Map<number, number>> {
  const key = `${artifact.bookId}:${artifact.version}`
  const cached = chapterLevelCache.get(key)
  if (cached) return cached
  const levels = new Map<number, number>()
  try {
    const raw = await fs.readFile(join(artifact.dir, 'content.json'), 'utf8')
    const parsed = JSON.parse(raw) as {
      chapters?: Array<{ index?: number; level?: number }>
    }
    for (const chapter of parsed.chapters ?? []) {
      if (typeof chapter.index !== 'number' || !Number.isFinite(chapter.index)) continue
      const rawLevel = Math.floor(Number(chapter.level ?? 1))
      levels.set(chapter.index, Math.min(6, Math.max(1, Number.isFinite(rawLevel) ? rawLevel : 1)))
    }
  } catch {
    /* 缺少 content.json 时回退为一级目录 */
  }
  chapterLevelCache.set(key, levels)
  return levels
}

export async function chapters(
  bookId: string
): Promise<Array<ReflowChapterMeta & { level: number }>> {
  const artifact = activeArtifact(bookId)
  const metas = reflowRepo.listChapters(bookId, artifact.version)
  const levels = await artifactChapterLevels(artifact)
  return metas.map((meta) => ({
    ...meta,
    level: levels.get(meta.index) ?? 1
  }))
}

export function chapter(bookId: string, index: number): ReflowChapterContent | null {
  const artifact = activeArtifact(bookId)
  const metas = reflowRepo.listChapters(bookId, artifact.version)
  const row = reflowRepo.getChapter(bookId, artifact.version, index)
  if (!row) return null
  let blocks: ReflowChapterContent['blocks'] = []
  try {
    blocks = JSON.parse(row.content)
  } catch {
    blocks = []
  }
  return {
    index: row.idx,
    title: row.title,
    startPage: row.start_page,
    endPage: row.end_page,
    chars: row.chars,
    blocks,
    totalChapters: metas.length
  }
}

const IMAGE_ID_RE = /^[0-9A-Za-z_-]+$/

export async function image(bookId: string, imageId: string): Promise<string | null> {
  if (!IMAGE_ID_RE.test(imageId)) return null
  const artifact = reflowRepo.getActiveArtifact(bookId)
  if (!artifact) return null
  const images = (artifact.manifest?.images ?? []) as ReflowPageImage[]
  const match =
    images.find((image) => image.id === imageId) ??
    (await findImageInManifest(artifact.dir, imageId))
  if (!match) return null
  const file = join(artifact.dir, 'images', basename(match.file))
  if (!existsSync(file)) return null
  try {
    const data = await fs.readFile(file)
    const mime = file.endsWith('.jpg') || file.endsWith('.jpeg') ? 'image/jpeg' : 'image/png'
    return `data:${mime};base64,${data.toString('base64')}`
  } catch {
    return null
  }
}

async function findImageInManifest(
  dir: string,
  imageId: string
): Promise<ReflowPageImage | null> {
  try {
    const raw = await fs.readFile(join(dir, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(raw) as { images?: ReflowPageImage[] }
    return manifest.images?.find((image) => image.id === imageId) ?? null
  } catch {
    return null
  }
}

export function locate(
  bookId: string,
  page: number,
  offset: number
): { chapterIndex: number; charOffset: number; page: number; offset: number } {
  const artifact = activeArtifact(bookId)
  const rows = reflowRepo.listChapterRows(bookId, artifact.version)
  const chaptersWithBlocks = rows.map((row) => {
    let blocks: ReflowChapterContent['blocks'] = []
    try {
      blocks = JSON.parse(row.content)
    } catch {
      blocks = []
    }
    return { index: row.idx, blocks }
  })
  const anchor = pageToChapterOffset(chaptersWithBlocks, Math.max(0, Math.floor(page)))
  return {
    chapterIndex: anchor.chapterIndex,
    charOffset: anchor.charOffset,
    page: Math.max(0, Math.floor(page)),
    offset: Math.max(0, Math.min(offset, 0.9999))
  }
}

export function original(
  bookId: string,
  chapterIndex: number,
  charOffset: number
): { chapterIndex: number; charOffset: number; page: number; offset: number } {
  const artifact = activeArtifact(bookId)
  const row = reflowRepo.getChapter(bookId, artifact.version, chapterIndex)
  if (!row) return { chapterIndex, charOffset, page: 0, offset: 0 }
  let blocks: ReflowChapterContent['blocks'] = []
  try {
    blocks = JSON.parse(row.content)
  } catch {
    blocks = []
  }
  const anchor = chapterOffsetToAnchor(blocks, Math.max(0, charOffset))
  return {
    chapterIndex,
    charOffset: Math.max(0, charOffset),
    page: anchor.page,
    offset: anchor.offset
  }
}

export function saveProgress(conversationId: string, progress: ReflowProgress): Conversation {
  const conversation = repo.getConversation(conversationId)
  if (conversation.bookFormat !== 'pdf') throw new Error('该会话不是 PDF 阅读会话')
  if (progress.mode === 'reflow') {
    activeArtifact(conversation.bookId)
  }
  reflowRepo.updateReflowProgress(conversationId, {
    mode: progress.mode,
    chapterIndex: progress.chapterIndex,
    charOffset: progress.charOffset,
    page: progress.page,
    offset: progress.offset,
    lowConfidence: progress.lowConfidence
  })
  return repo.getConversation(conversationId)
}

export function search(bookId: string, query: string): ReflowSearchHit[] {
  const keyword = (query ?? '').trim()
  if (keyword.length < 1) return []
  const artifact = reflowRepo.getActiveArtifact(bookId)
  if (!artifact) return []
  const rows = reflowRepo.listChapterRows(bookId, artifact.version)
  const needle = keyword.toLowerCase()
  const hits: ReflowSearchHit[] = []
  for (const row of rows) {
    let blocks: ReflowChapterContent['blocks'] = []
    try {
      blocks = JSON.parse(row.content)
    } catch {
      continue
    }
    let offset = 0
    for (const block of blocks) {
      const text = block.text ?? ''
      const haystack = text.toLowerCase()
      let index = haystack.indexOf(needle)
      while (index >= 0) {
        const from = Math.max(0, index - 28)
        const to = Math.min(text.length, index + keyword.length + 28)
        hits.push({
          chapterIndex: row.idx,
          title: row.title,
          offset: offset + index,
          page: block.page,
          snippet: `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`
        })
        if (hits.length >= 200) return hits
        index = haystack.indexOf(needle, index + Math.max(1, keyword.length))
      }
      offset += text.length + 1
    }
  }
  return hits
}

export async function exportEpub(
  bookId: string
): Promise<{ path: string | null; pages: number; chapters: number }> {
  const book = pdfBook(bookId)
  const artifact = activeArtifact(bookId)
  const source = join(artifact.dir, 'book.epub')
  if (!existsSync(source)) throw new Error('EPUB 产物缺失，请重新生成')
  const safeTitle = book.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)
  const result = await dialog.showSaveDialog({
    title: '导出重排 EPUB',
    defaultPath: `${safeTitle}.epub`,
    filters: [{ name: 'EPUB', extensions: ['epub'] }]
  })
  if (result.canceled || !result.filePath) {
    return { path: null, pages: artifact.pages, chapters: artifact.chapters }
  }
  await fs.copyFile(source, result.filePath)
  return { path: result.filePath, pages: artifact.pages, chapters: artifact.chapters }
}

async function mapConversationsBack(bookId: string): Promise<void> {
  const artifact = reflowRepo.getActiveArtifact(bookId)
  if (!artifact) return
  const conversations = repo.listConversationsByBook(bookId)
  for (const conversation of conversations) {
    if (conversation.readingMode !== 'reflow') continue
    try {
      const anchor = original(bookId, conversation.reflowChapter, conversation.reflowOffset)
      reflowRepo.updateReflowProgress(conversation.id, {
        mode: 'original',
        chapterIndex: conversation.reflowChapter,
        charOffset: conversation.reflowOffset,
        page: anchor.page,
        offset: anchor.offset
      })
    } catch {
      reflowRepo.updateReflowProgress(conversation.id, {
        mode: 'original',
        chapterIndex: conversation.reflowChapter,
        charOffset: conversation.reflowOffset,
        page: conversation.pdfPage,
        offset: conversation.pdfOffset
      })
    }
  }
}

export async function cleanupOcr(bookId: string): Promise<ReflowStatus> {
  const job = activeJobForBook(bookId)
  if (job && (job.status === 'running' || job.status === 'queued')) {
    throw new Error('请先暂停或取消正在进行的重排任务')
  }
  reflowRepo.clearPages(bookId)
  reflowRepo.deleteJobs(bookId)
  await removeDir(jobMetaDir(bookId))
  emitStatus(bookId)
  return buildStatus(bookId)
}

export async function cleanupArtifacts(bookId: string): Promise<ReflowStatus> {
  const job = activeJobForBook(bookId)
  if (job && (job.status === 'running' || job.status === 'queued')) {
    throw new Error('请先暂停或取消正在进行的重排任务')
  }
  await mapConversationsBack(bookId)
  reflowRepo.clearArtifacts(bookId)
  await removeDir(bookDir(bookId))
  emitStatus(bookId)
  return buildStatus(bookId)
}

export async function beforeDeleteBook(bookId: string): Promise<void> {
  if (currentRunner && currentRunner.book.id === bookId) {
    currentRunner.canceled = true
  }
  const index = queue.findIndex((item) => item.bookId === bookId)
  if (index >= 0) queue.splice(index, 1)
  reflowRepo.clearPages(bookId)
  reflowRepo.clearArtifacts(bookId)
  reflowRepo.deleteJobs(bookId)
  await removeDir(bookDir(bookId))
}

export async function recoverJobs(): Promise<void> {
  const jobs = reflowRepo.listUnfinishedJobs()
  for (const job of jobs) {
    job.status = 'paused'
    reflowRepo.updateJob(job)
  }
  for (const job of jobs) {
    try {
      resume(job.bookId)
    } catch {
      /* 单本书恢复失败不影响其他任务 */
    }
  }
}

export function hasActiveWork(): boolean {
  return running || !!currentRunner || queue.length > 0
}

export async function shutdown(): Promise<void> {
  if (currentRunner) currentRunner.paused = true
  await worker?.stop()
  worker = null
  await releaseRegionRenderer()
  const job = activeJobId ? reflowRepo.getJob(activeJobId) : null
  if (job && job.status === 'running') {
    job.status = 'paused'
    reflowRepo.updateJob(job)
  }
}

export { REFLOW_ALGORITHM_VERSION }
