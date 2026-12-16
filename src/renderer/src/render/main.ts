/**
 * 隐藏渲染窗口入口。
 * 只接受主进程的受限渲染请求，不持有文件系统权限。
 * 使用浏览器版 PDF.js + Chromium Canvas 完成矢量插图、公式、
 * 复杂表格的区域栅格化，以及 OCR 所需的整页栅格化。
 */
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy
} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = workerUrl

/** 单页画布像素上限，避免超大页面（含放大）导致渲染失败 */
const MAX_CANVAS_PIXELS = 16_000_000
const MAX_REGION_WIDTH = 1600
const MIN_REGION_WIDTH = 320
const MAX_RENDER_SCALE = 4
const MIN_RENDER_SCALE = 0.5
const CROP_PADDING = 4

interface RenderBridge {
  onRequest: (handler: (message: unknown) => void) => void
  respond: (message: unknown) => void
  ready: () => void
}

interface OpenPayload {
  url?: string
  /** 开发环境由主进程直接传入字节，避免自定义协议与 Vite 开发服务器跨源 */
  data?: ArrayBuffer
}

interface RegionPayload {
  page: number
  region: [number, number, number, number]
  format: 'png' | 'jpeg'
  targetWidth?: number
}

interface PagePayload {
  page: number
  dpi: number
}

interface RenderResult {
  data: ArrayBuffer
  width: number
  height: number
  nonWhiteRatio: number
}

type RequestMessage = {
  id: number
  type: 'open' | 'region' | 'page' | 'close'
  payload?: unknown
}

const bridge = (window as unknown as { pdfRenderBridge?: RenderBridge }).pdfRenderBridge

let doc: PDFDocumentProxy | null = null
let chain: Promise<unknown> = Promise.resolve()

function cMapUrl(): string {
  return new URL('./pdfjs/cmaps/', document.baseURI).href
}

function standardFontDataUrl(): string {
  return new URL('./pdfjs/standard_fonts/', document.baseURI).href
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function normalizeRegion(
  region: [number, number, number, number]
): [number, number, number, number] {
  const x = clamp01(region[0])
  const y = clamp01(region[1])
  const width = Math.min(clamp01(region[2]), 1 - x)
  const height = Math.min(clamp01(region[3]), 1 - y)
  return [x, y, width, height]
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

/** 页面自适应缩放：在画布像素上限内尽量提高目标区域的清晰度 */
function fitScale(page: PDFPageProxy, desired: number): number {
  const base = page.getViewport({ scale: 1 })
  const maxPixels = Math.max(1, base.width * base.height)
  const cap = Math.sqrt(MAX_CANVAS_PIXELS / maxPixels)
  return Math.max(MIN_RENDER_SCALE, Math.min(desired, MAX_RENDER_SCALE, cap))
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob)
        else reject(new Error('图片编码失败'))
      },
      type,
      quality
    )
  })
}

async function encodeCanvas(
  canvas: HTMLCanvasElement,
  format: 'png' | 'jpeg'
): Promise<ArrayBuffer> {
  const blob = await canvasToBlob(
    canvas,
    format === 'png' ? 'image/png' : 'image/jpeg',
    format === 'png' ? undefined : 0.85
  )
  return blob.arrayBuffer()
}

/** 统计非白色像素比例，用于拒绝空白或几乎空白的裁剪区域 */
function inkStats(context: CanvasRenderingContext2D): {
  nonWhiteRatio: number
  contrast: number
} {
  const { width, height } = context.canvas
  if (width === 0 || height === 0) return { nonWhiteRatio: 0, contrast: 0 }
  const data = context.getImageData(0, 0, width, height).data
  let nonWhite = 0
  let min = 255
  let max = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 16) continue
    const luminance = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
    if (luminance < 244) nonWhite++
    if (luminance < min) min = luminance
    if (luminance > max) max = luminance
  }
  return {
    nonWhiteRatio: nonWhite / (width * height),
    contrast: max - min
  }
}

async function renderPageCanvas(
  page: PDFPageProxy,
  scale: number
): Promise<{ canvas: HTMLCanvasElement; viewportWidth: number; viewportHeight: number }> {
  const viewport = page.getViewport({ scale })
  const canvas = createCanvas(viewport.width, viewport.height)
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error('无法创建画布上下文')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({
    canvasContext: context,
    viewport,
    intent: 'print',
    background: '#ffffff'
  }).promise
  return { canvas, viewportWidth: viewport.width, viewportHeight: viewport.height }
}

async function openDocument(payload: OpenPayload): Promise<{ pages: number }> {
  if (doc) {
    try {
      await doc.destroy()
    } catch {
      /* ignore */
    }
    doc = null
  }
  if (!payload.url && !payload.data) throw new Error('缺少 PDF 数据')
  doc = await getDocument({
    ...(payload.data ? { data: new Uint8Array(payload.data) } : { url: payload.url }),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: false,
    verbosity: 0,
    cMapUrl: cMapUrl(),
    cMapPacked: true,
    standardFontDataUrl: standardFontDataUrl()
  }).promise
  return { pages: doc.numPages }
}

/** 区域栅格化：坐标基于 Viewport（含旋转与 CropBox），与重排进程保持一致 */
async function renderRegion(payload: RegionPayload): Promise<RenderResult> {
  if (!doc) throw new Error('PDF 尚未加载')
  if (!Number.isInteger(payload.page) || payload.page < 0) throw new Error('页码无效')
  const page = await doc.getPage(payload.page + 1)
  try {
    const [rx, ry, rw, rh] = normalizeRegion(payload.region)
    if (rw <= 0 || rh <= 0) throw new Error('区域无效')
    const base = page.getViewport({ scale: 1 })
    const regionPxWidth = Math.max(1, rw * base.width)
    const desired = Math.min(
      MAX_REGION_WIDTH,
      Math.max(MIN_REGION_WIDTH, payload.targetWidth ?? 1200)
    )
    const scale = fitScale(page, desired / regionPxWidth)
    const rendered = await renderPageCanvas(page, scale)
    const fullWidth = rendered.canvas.width
    const fullHeight = rendered.canvas.height

    const pad = Math.min(
      CROP_PADDING,
      Math.max(2, Math.round(Math.min(fullWidth, fullHeight) * 0.01))
    )
    const sx = Math.max(0, Math.floor(rx * fullWidth) - pad)
    const sy = Math.max(0, Math.floor(ry * fullHeight) - pad)
    const ex = Math.min(fullWidth, Math.ceil((rx + rw) * fullWidth) + pad)
    const ey = Math.min(fullHeight, Math.ceil((ry + rh) * fullHeight) + pad)
    const sw = Math.max(1, ex - sx)
    const sh = Math.max(1, ey - sy)
    if (sw < 6 || sh < 6) throw new Error('裁剪区域过小')

    const out = createCanvas(sw, sh)
    const outContext = out.getContext('2d', { alpha: false })
    if (!outContext) throw new Error('无法创建画布上下文')
    outContext.fillStyle = '#ffffff'
    outContext.fillRect(0, 0, out.width, out.height)
    outContext.imageSmoothingEnabled = page.rotate % 180 === 0
    outContext.imageSmoothingQuality = 'high'
    outContext.drawImage(rendered.canvas, sx, sy, sw, sh, 0, 0, out.width, out.height)

    const stats = inkStats(outContext)
    if (stats.nonWhiteRatio < 0.0008 || stats.contrast < 10) {
      throw new Error('区域内容为空')
    }
    const data = await encodeCanvas(out, payload.format)
    if (data.byteLength < 512) throw new Error('区域图片为空')
    return {
      data,
      width: out.width,
      height: out.height,
      nonWhiteRatio: stats.nonWhiteRatio
    }
  } finally {
    try {
      page.cleanup()
    } catch {
      /* ignore */
    }
  }
}

/** OCR 整页栅格化：用于 Node 侧渲染失败时的回退路径 */
async function renderFullPage(payload: PagePayload): Promise<RenderResult> {
  if (!doc) throw new Error('PDF 尚未加载')
  if (!Number.isInteger(payload.page) || payload.page < 0) throw new Error('页码无效')
  const page = await doc.getPage(payload.page + 1)
  try {
    const dpi = Math.min(400, Math.max(96, payload.dpi || 200))
    const scale = fitScale(page, dpi / 72)
    const rendered = await renderPageCanvas(page, scale)
    const outContext = rendered.canvas.getContext('2d', { alpha: false })
    if (!outContext) throw new Error('无法创建画布上下文')
    const stats = inkStats(outContext)
    const data = await encodeCanvas(rendered.canvas, 'png')
    return {
      data,
      width: rendered.canvas.width,
      height: rendered.canvas.height,
      nonWhiteRatio: stats.nonWhiteRatio
    }
  } finally {
    try {
      page.cleanup()
    } catch {
      /* ignore */
    }
  }
}

async function closeDocument(): Promise<{ closed: boolean }> {
  if (doc) {
    try {
      await doc.destroy()
    } catch {
      /* ignore */
    }
    doc = null
  }
  return { closed: true }
}

async function handle(message: RequestMessage): Promise<unknown> {
  if (message.type === 'open') return openDocument(message.payload as OpenPayload)
  if (message.type === 'region') return renderRegion(message.payload as RegionPayload)
  if (message.type === 'page') return renderFullPage(message.payload as PagePayload)
  if (message.type === 'close') return closeDocument()
  throw new Error(`未知指令：${String(message.type)}`)
}

function enqueue(message: RequestMessage): void {
  const task = chain.then(
    () => handle(message),
    () => handle(message)
  )
  chain = task.then(
    () => undefined,
    () => undefined
  )
  void task.then(
    (payload) => bridge?.respond({ id: message.id, ok: true, payload }),
    (error) =>
      bridge?.respond({
        id: message.id,
        ok: false,
        error: String((error as Error)?.message || error).slice(0, 300)
      })
  )
}

bridge?.onRequest((raw) => {
  const message = raw as RequestMessage
  if (!message || typeof message.id !== 'number' || typeof message.type !== 'string') return
  enqueue(message)
})

bridge?.ready()
