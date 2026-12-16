/**
 * 重排 / OCR utilityProcess。
 * 所有 PDF 渲染、文本抽取与 ONNX 推理都在独立进程中执行，
 * 主进程只负责调度、逐页原子提交与任务状态。
 */
import { mkdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import type { ReflowPageImage, ReflowPageRecord, ReflowVisualRequest } from '@shared/types'
import {
  REFLOW_IMAGE_DPI,
  REFLOW_MAX_PAGE_IMAGES,
  REFLOW_OCR_DPI,
  REFLOW_TEXT_ENGINE
} from '@shared/constants'
import { normalizeReflowText } from './text'

type Port = {
  postMessage: (message: unknown) => void
  on: (event: 'message', listener: (event: { data: unknown }) => void) => void
  start?: () => void
}

interface InitPayload {
  filePath: string
  modelDir: string
  imageDir: string
  pdfjsDir: string
}

interface PagePayload {
  page: number
  needsOcr: boolean
  forceOcr: boolean
}

interface DetectPayload {
  start: number
  end: number
}

interface RawLine {
  text: string
  x: number
  y: number
  width: number
  height: number
  size: number
  confidence?: number | null
}

interface PageResult {
  record: ReflowPageRecord
  images: ReflowPageImage[]
  pendingOcr?: boolean
  ocrImage?: ArrayBuffer
  imageWidth?: number
  imageHeight?: number
  /** 需要由隐藏渲染窗口栅格化的矢量区域 */
  visuals?: ReflowVisualRequest[]
  /** Node 侧无法渲染该 OCR 页面，需要隐藏渲染窗口整页栅格化 */
  ocrRenderNeeded?: boolean
}

let doc: any = null
let pdfjsModule: any = null
let napiCanvas: any = null
let initPayload: InitPayload | null = null

const port = (process as unknown as { parentPort: Port }).parentPort

function post(id: number, type: string, payload?: unknown): void {
  port?.postMessage({ id, type, payload })
}

function errorText(error: unknown): string {
  const message = (error as Error)?.message || String(error)
  return message.replace(/^Error:\s*/, '').slice(0, 300)
}

async function ensurePdf(): Promise<any> {
  if (!pdfjsModule) {
    // pdf.js 通过 process.type 判断是否为 Node 环境。
    // Electron utilityProcess 的 type 为 utility，会被误判为浏览器；
    // 导入期间临时标记为 browser，使其启用文件读取与原生 Canvas 工厂。
    const descriptor = Object.getOwnPropertyDescriptor(process, 'type')
    try {
      Object.defineProperty(process, 'type', {
        value: 'browser',
        configurable: true,
        writable: true
      })
    } catch {
      /* 无法修改时依赖后续 shim */
    }
    try {
      pdfjsModule = await import('pdfjs-dist/legacy/build/pdf.mjs')
    } finally {
      try {
        if (descriptor) Object.defineProperty(process, 'type', descriptor)
        else delete (process as unknown as { type?: string }).type
      } catch {
        /* ignore */
      }
    }
  }
  return pdfjsModule
}

interface OutlineItem {
  title: string
  page: number
  level: number
}

async function resolveOutlinePage(dest: unknown): Promise<number | null> {
  try {
    let target = dest
    if (typeof target === 'string') target = await doc.getDestination(target)
    if (!Array.isArray(target) || target.length === 0) return null
    const ref = target[0]
    try {
      const index = await doc.getPageIndex(ref)
      if (Number.isInteger(index) && index >= 0) return index
    } catch {
      if (typeof ref === 'number' && Number.isFinite(ref)) return Math.max(0, Math.floor(ref))
      if (ref && typeof ref === 'object' && typeof ref.num === 'number') return Math.max(0, Math.floor(ref.num))
    }
  } catch {
    /* 无法解析的书签目标忽略 */
  }
  return null
}

async function extractOutline(): Promise<OutlineItem[]> {
  if (!doc?.getOutline) return []
  const raw = await doc.getOutline().catch(() => null)
  if (!Array.isArray(raw)) return []
  const result: OutlineItem[] = []
  const walk = async (items: any[], level: number): Promise<void> => {
    for (const item of items) {
      const title = String(item?.title ?? '').replace(/\s+/g, ' ').trim()
      const page = await resolveOutlinePage(item?.dest)
      if (title && page != null) result.push({ title: title.slice(0, 120), page, level })
      if (Array.isArray(item?.items) && item.items.length > 0) {
        await walk(item.items, level + 1)
      }
    }
  }
  await walk(raw, 0)
  return result
}

async function openDocument(payload: InitPayload): Promise<{ pages: number }> {
  initPayload = payload
  await mkdir(payload.imageDir, { recursive: true })
  const pdfjs = await ensurePdf()
  napiCanvas = await import('@napi-rs/canvas')
  const buffer = await readFile(payload.filePath)
  doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: false,
    verbosity: 0,
    standardFontDataUrl: join(payload.pdfjsDir, 'standard_fonts/'),
    cMapUrl: join(payload.pdfjsDir, 'cmaps/'),
    cMapPacked: true
  }).promise
  return { pages: doc.numPages }
}

function suspiciousRatio(text: string): number {
  const chars = Array.from(text)
  if (chars.length === 0) return 0
  let suspicious = 0
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0
    if (
      ch === '\uFFFD' ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code < 0x20 && ch !== '\n' && ch !== '\t') ||
      ch === '\u0000'
    ) {
      suspicious++
    }
  }
  return suspicious / chars.length
}

function textUsable(text: string): boolean {
  const compact = text.replace(/\s+/g, '')
  if (compact.length < 24) return false
  if (suspiciousRatio(compact) > 0.15) return false
  return true
}

function normalizeRect(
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

function textLinesFromContent(content: any, viewport: any): RawLine[] {
  const Util = pdfjsModule.Util
  const items: any[] = (content.items ?? []).filter(
    (item: any) => typeof item.str === 'string' && item.str.trim().length > 0
  )
  const rows: { baseline: number; size: number; items: any[] }[] = []
  for (const item of items) {
    const tx = Util.transform(viewport.transform, item.transform)
    const size = Math.hypot(tx[2], tx[3]) || 1
    const baseline = tx[5]
    let row = rows.find((entry) => Math.abs(entry.baseline - baseline) <= Math.max(size * 0.55, 2))
    if (!row) {
      row = { baseline, size, items: [] }
      rows.push(row)
    }
    row.size = Math.max(row.size, size)
    row.items.push({ item, size, tx })
  }
  rows.sort((a, b) => a.baseline - b.baseline)
  const lines: RawLine[] = []
  for (const row of rows) {
    row.items.sort((a, b) => a.tx[4] - b.tx[4])
    const splitGap = Math.max(row.size * 2.4, viewport.width * 0.032)
    const segments: {
      text: string
      minX: number
      maxX: number
      prevRight: number
    }[] = []
    for (const { item, size, tx } of row.items) {
      const width = Math.max(0, Number(item.width) || 0)
      const x = tx[4]
      const str = String(item.str ?? '')
      if (!str) continue
      const right = x + width
      let current = segments[segments.length - 1]
      if (!current || x - current.prevRight > splitGap) {
        current = { text: '', minX: x, maxX: right, prevRight: -Infinity }
        segments.push(current)
      }
      const gap = x - current.prevRight
      // 只在确有水平间隙且两侧均为西文字符时补空格；
      // 相邻片段不应无条件插空格，否则会把 1948 拆成 194 8。
      if (
        current.text &&
        gap > Math.max(size * 0.22, 1) &&
        /[A-Za-z0-9]$/.test(current.text.trimEnd()) &&
        /^[A-Za-z0-9]/.test(str)
      ) {
        current.text += ' '
      }
      current.text += str
      current.minX = Math.min(current.minX, x)
      current.maxX = Math.max(current.maxX, right)
      current.prevRight = Math.max(current.prevRight, right)
    }
    for (const segment of segments) {
      const clean = normalizeReflowText(segment.text)
      if (!clean) continue
      const height = row.size
      const top = row.baseline - height * 0.82
      const [x, y, width, boxHeight] = normalizeRect(
        segment.minX,
        top,
        Math.max(segment.maxX - segment.minX, 1),
        height * 1.22,
        viewport.width,
        viewport.height
      )
      lines.push({
        text: clean,
        x,
        y,
        width,
        height: boxHeight,
        size: Math.min(Math.max(height / viewport.height, 0.002), 0.2)
      })
    }
  }
  return lines
}

async function renderPageImage(page: any): Promise<{ canvas: any; width: number; height: number } | null> {
  if (!napiCanvas) return null
  const OPS = pdfjsModule?.OPS ?? {}
  try {
    const ops = await page.getOperatorList()
    const ids: string[] = []
    ops.fnArray.forEach((fn: number, index: number) => {
      if (fn === OPS.paintImageXObject) {
        const id = ops.argsArray[index]?.[0]
        if (typeof id === 'string') ids.push(id)
      }
    })
    let best: any = null
    for (const id of ids) {
      const image = page.objs?.get?.(id) ?? page.commonObjs?.get?.(id)
      if (!image?.data || !image.width || !image.height) continue
      if (!best || image.width * image.height > best.width * best.height) best = image
    }
    if (!best) return null
    const width = best.width
    const height = best.height
    const kind = best.kind ?? 3
    const source = best.data as Uint8Array | Uint8ClampedArray
    const canvas = napiCanvas.createCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (kind === 3 && source.length >= width * height * 4) {
      const rgba = new Uint8ClampedArray(source.buffer, source.byteOffset, width * height * 4)
      ctx.putImageData(new napiCanvas.ImageData(rgba, width, height), 0, 0)
    } else if (kind === 2 && source.length >= width * height * 3) {
      const rgba = new Uint8ClampedArray(width * height * 4)
      for (let i = 0, j = 0; i < source.length; i += 3, j += 4) {
        rgba[j] = source[i]
        rgba[j + 1] = source[i + 1]
        rgba[j + 2] = source[i + 2]
        rgba[j + 3] = 255
      }
      ctx.putImageData(new napiCanvas.ImageData(rgba, width, height), 0, 0)
    } else if (kind === 1) {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = '#000000'
      const rowBytes = (width + 7) >> 3
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const byte = source[y * rowBytes + (x >> 3)]
          if (byte != null && (byte & (128 >> (x & 7))) === 0) ctx.fillRect(x, y, 1, 1)
        }
      }
    } else {
      return null
    }
    if (!canvasHasInk(canvas)) return null
    const rotate = ((page.rotate ?? 0) % 360 + 360) % 360
    if (!rotate) return { canvas, width, height }
    const rotated = rotate === 180 ? napiCanvas.createCanvas(width, height) : napiCanvas.createCanvas(height, width)
    const rctx = rotated.getContext('2d')
    rctx.translate(rotated.width / 2, rotated.height / 2)
    rctx.rotate((rotate * Math.PI) / 180)
    rctx.drawImage(canvas, -width / 2, -height / 2)
    return { canvas: rotated, width: rotated.width, height: rotated.height }
  } catch (error) {
    if (process.env.JINGYU_REFLOW_DEBUG) console.error('[reflow-page-image]', error)
    return null
  }
}

async function renderCanvas(
  page: any,
  dpi: number
): Promise<{ canvas: any; width: number; height: number }> {
  const { createCanvas } = await import('@napi-rs/canvas')
  const viewport = page.getViewport({ scale: dpi / 72 })
  const canvas = createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)))
  const context = canvas.getContext('2d')
  const proto = Object.getPrototypeOf(context)
  const fontDesc = Object.getOwnPropertyDescriptor(proto, 'font')
  if (fontDesc?.get && fontDesc?.set) {
    // 老扫描件内嵌字体名可能含 NUL 等控制字符，@napi-rs/canvas 在
    // utilityProcess 中会直接抛 InvalidArg，导致整页渲染失败。
    Object.defineProperty(context, 'font', {
      configurable: true,
      get: () => fontDesc.get!.call(context),
      set: (value: unknown) => fontDesc.set!.call(context, String(value).replace(/[\u0000-\u001f]/g, ' '))
    })
  }
  const sanitize = (value: unknown): string => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  const measure = context.measureText.bind(context)
  const fill = context.fillText.bind(context)
  const stroke = context.strokeText.bind(context)
  context.measureText = ((text: string) => measure(sanitize(text))) as typeof context.measureText
  context.fillText = ((text: string, ...rest: unknown[]) =>
    fill(sanitize(text), ...(rest as [number, number]))) as typeof context.fillText
  context.strokeText = ((text: string, ...rest: unknown[]) =>
    stroke(sanitize(text), ...(rest as [number, number]))) as typeof context.strokeText
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({
    canvasContext: context as any,
    viewport,
    intent: 'print',
    background: '#ffffff'
  }).promise
  return { canvas, width: canvas.width, height: canvas.height }
}


function multiply(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ]
}

function applyMatrix(matrix: number[], x: number, y: number, viewport: any): { x: number; y: number } {
  const t = pdfjsModule.Util.transform(viewport.transform, matrix)
  return { x: t[0] * x + t[2] * y + t[4], y: t[1] * x + t[3] * y + t[5] }
}

interface ImageRegion {
  x: number
  y: number
  width: number
  height: number
}

/** 采样检查画布是否存在可见内容，用于拒绝空白渲染结果 */
function canvasHasInk(canvas: any): boolean {
  try {
    const ctx = canvas?.getContext?.('2d')
    const width = Number(canvas?.width) || 0
    const height = Number(canvas?.height) || 0
    if (!ctx || width <= 0 || height <= 0) return false
    const data = ctx.getImageData(0, 0, width, height).data as Uint8ClampedArray
    const pixels = width * height
    const stride = Math.max(1, Math.floor(pixels / 4096))
    let min = 255
    let max = 0
    for (let p = 0; p < pixels; p += stride) {
      const i = p * 4
      const luminance = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
      if (luminance < min) min = luminance
      if (luminance > max) max = luminance
    }
    return max - min > 12
  } catch {
    return true
  }
}

function normalizeVisualRegion(
  region: ImageRegion,
  pageWidth: number,
  pageHeight: number
): [number, number, number, number] | null {
  const x = Math.max(0, Math.min(region.x / pageWidth, 1))
  const y = Math.max(0, Math.min(region.y / pageHeight, 1))
  const width = Math.min(Math.max(1, region.width) / pageWidth, 1 - x)
  const height = Math.min(Math.max(1, region.height) / pageHeight, 1 - y)
  if (width < 0.004 || height < 0.004) return null
  return [x, y, width, height]
}

const MATH_SYMBOL_RE = /[=+\-×÷±∑√∫≤≥≈≠∞π^_/\\{}[\]]/g
const MATH_SYMBOL_TEST = /[=+\-×÷±∑√∫≤≥≈≠∞π^_/\\{}[\]]/
const STRONG_MATH_RE = /[=±∑√∫≤≥≈≠∞π]/

function isMathLine(line: RawLine): boolean {
  const compact = line.text.replace(/\s+/g, '')
  if (!compact || compact.length > 100) return false
  if (!MATH_SYMBOL_TEST.test(compact)) return false
  const symbols = (compact.match(MATH_SYMBOL_RE) ?? []).length
  const ratio = symbols / compact.length
  return ratio > 0.16 && (STRONG_MATH_RE.test(compact) || symbols >= 4)
}

async function encodeImageObject(
  image: any
): Promise<{ data: Buffer; width: number; height: number } | null> {
  if (!napiCanvas || !image?.data || !image.width || !image.height) return null
  const width = image.width
  const height = image.height
  const kind = image.kind ?? 3
  const canvas = napiCanvas.createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  const source = image.data as Uint8Array
  if (kind === 3 && source.length >= width * height * 4) {
    const rgba = new Uint8ClampedArray(source.buffer, source.byteOffset, width * height * 4)
    ctx.putImageData(new napiCanvas.ImageData(rgba, width, height), 0, 0)
  } else if (kind === 2 && source.length >= width * height * 3) {
    const rgba = new Uint8ClampedArray(width * height * 4)
    for (let i = 0, j = 0; i < source.length; i += 3, j += 4) {
      rgba[j] = source[i]
      rgba[j + 1] = source[i + 1]
      rgba[j + 2] = source[i + 2]
      rgba[j + 3] = 255
    }
    ctx.putImageData(new napiCanvas.ImageData(rgba, width, height), 0, 0)
  } else if (kind === 1) {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = '#000000'
    const rowBytes = (width + 7) >> 3
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = source[y * rowBytes + (x >> 3)]
        if (byte != null && (byte & (128 >> (x & 7))) === 0) ctx.fillRect(x, y, 1, 1)
      }
    }
  } else {
    return null
  }
  if (!canvasHasInk(canvas)) return null
  return { data: await canvas.encode('jpeg', 82), width, height }
}

/** 等待 PDF.js 解码图片对象；超时后返回 null，由隐藏渲染窗口回退栅格化 */
async function resolveImageObject(
  page: any,
  imageId: string
): Promise<{ data: Buffer; width: number; height: number } | null> {
  if (!imageId) return null
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const image = page.objs?.get?.(imageId) ?? page.commonObjs?.get?.(imageId)
      if (image) {
        const encoded = await encodeImageObject(image)
        if (encoded) return encoded
      }
    } catch {
      /* 图像对象尚未解析完成，稍后重试 */
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}

function unionRegion(regions: ImageRegion[]): ImageRegion | null {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const region of regions) {
    minX = Math.min(minX, region.x)
    minY = Math.min(minY, region.y)
    maxX = Math.max(maxX, region.x + region.width)
    maxY = Math.max(maxY, region.y + region.height)
  }
  if (!Number.isFinite(minX)) return null
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

function intersects(a: ImageRegion, b: ImageRegion, padding = 0): boolean {
  return (
    a.x < b.x + b.width + padding &&
    a.x + a.width + padding > b.x &&
    a.y < b.y + b.height + padding &&
    a.y + a.height + padding > b.y
  )
}

/** 合并相邻的矢量路径包围盒，得到可能的插图区域 */
function clusterPathBoxes(boxes: ImageRegion[]): ImageRegion[] {
  const clusters: ImageRegion[] = []
  for (const box of boxes) {
    if (!Number.isFinite(box.x) || !Number.isFinite(box.y)) continue
    // 水平/垂直直线高度或宽度为 0，保留为 1px 以便连接同一图形的各部分
    clusters.push({
      x: box.x,
      y: box.y,
      width: Math.max(1, box.width),
      height: Math.max(1, box.height)
    })
  }
  let merged = true
  while (merged) {
    merged = false
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (!intersects(clusters[i], clusters[j], 12)) continue
        const union = unionRegion([clusters[i], clusters[j]])!
        clusters[i] = union
        clusters.splice(j, 1)
        merged = true
        break
      }
      if (merged) break
    }
  }
  return clusters
}

function overlapRatio(region: ImageRegion, boxes: ImageRegion[]): number {
  const area = Math.max(1, region.width * region.height)
  let covered = 0
  for (const box of boxes) {
    const width =
      Math.min(region.x + region.width, box.x + box.width) - Math.max(region.x, box.x)
    const height =
      Math.min(region.y + region.height, box.y + box.height) - Math.max(region.y, box.y)
    if (width > 0 && height > 0) covered += width * height
  }
  return Math.min(1, covered / area)
}

async function extractPage(
  pageIndex: number,
  needsOcr: boolean,
  forceOcr: boolean
): Promise<PageResult> {
  const page = await doc.getPage(pageIndex + 1)
  const viewport = page.getViewport({ scale: 1 })
  let lines: RawLine[] = []
  let source: 'text' | 'ocr' = 'text'
  let text = ''
  let confidence: number | null = null
  let lowConfidence = false
  let error: string | null = null
  let pendingOcr = false
  let ocrRenderNeeded = false
  let ocrImage: ArrayBuffer | undefined
  let ocrImageWidth = 0
  let ocrImageHeight = 0
  const visuals: ReflowVisualRequest[] = []
  const images: ReflowPageImage[] = []

  const saveBitmap = async (
    region: ImageRegion,
    encoded: { data: Buffer; width: number; height: number }
  ): Promise<void> => {
    if (images.length >= REFLOW_MAX_PAGE_IMAGES) return
    const id = `${pageIndex + 1}-image-${images.length}`
    const file = `${id}.jpg`
    await writeFile(join(initPayload!.imageDir, file), encoded.data)
    const normalized = normalizeVisualRegion(region, viewport.width, viewport.height)
    if (!normalized) return
    images.push({
      id,
      page: pageIndex,
      role: 'image',
      x: normalized[0],
      y: normalized[1],
      width: normalized[2],
      height: normalized[3],
      widthPx: encoded.width,
      heightPx: encoded.height,
      file
    })
  }

  /** 记录需要隐藏渲染窗口栅格化的区域，交由主进程统一裁剪编码 */
  const pushVisual = (
    role: 'image' | 'formula' | 'table',
    region: ImageRegion,
    lineIndexes?: number[],
    format?: 'png' | 'jpeg'
  ): void => {
    if (visuals.length >= 4) return
    if (region.width * region.height > viewport.width * viewport.height * 0.85) return
    const normalized = normalizeVisualRegion(region, viewport.width, viewport.height)
    if (!normalized) return
    if (process.env.JINGYU_REFLOW_DEBUG) {
      console.error('[reflow-visual-request]', pageIndex, role, JSON.stringify(normalized))
    }
    visuals.push({
      role,
      region: normalized,
      format: format ?? (role === 'image' ? 'jpeg' : 'png'),
      targetWidth: Math.round(Math.min(1600, Math.max(480, region.width * 2))),
      lineIndexes
    })
  }

  try {
    if (!forceOcr) {
      const content = await page.getTextContent({ includeMarkedContent: false })
      lines = textLinesFromContent(content, viewport)
      text = lines.map((line) => line.text).join('\n')
      const tiny = lines.length > 0 && lines.every((line) => line.size < 0.006)
      if (tiny) lines = []
    }
    const ocrNeeded = forceOcr || !textUsable(lines.map((line) => line.text).join('\n'))
    if (needsOcr || ocrNeeded) {
      source = 'ocr'
      try {
        const rendered =
          (await renderPageImage(page)) ?? (await renderCanvas(page, REFLOW_OCR_DPI))
        if (!rendered || !canvasHasInk(rendered.canvas)) throw new Error('页面渲染为空')
        const png = await rendered.canvas.encode('png')
        ocrImage = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer
        ocrImageWidth = rendered.width
        ocrImageHeight = rendered.height
        pendingOcr = true
        lines = []
        text = ''
      } catch (renderFailure) {
        // Node 侧无法可靠渲染时交由隐藏渲染窗口整页栅格化
        pendingOcr = true
        ocrRenderNeeded = true
        lines = []
        text = ''
        if (process.env.JINGYU_REFLOW_DEBUG) {
          console.error('[reflow-render]', renderFailure)
        }
      }
    }

    if (source === 'text') {
      try {
        const opList = await page.getOperatorList()
        const OPS = pdfjsModule.OPS
        let ctm = [1, 0, 0, 1, 0, 0]
        const stack: number[][] = []
        const regions: (ImageRegion & { imageId?: string; inlineImage?: any })[] = []
        const pathBoxes: ImageRegion[] = []
        let pathCount = 0
        for (let i = 0; i < opList.fnArray.length; i++) {
          const fn = opList.fnArray[i]
          const args = opList.argsArray[i]
          if (fn === OPS.save) stack.push([...ctm])
          else if (fn === OPS.restore) ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0]
          else if (fn === OPS.transform) ctm = multiply(ctm, args as number[])
          else if (fn === OPS.constructPath) {
            pathCount++
            const minMax = args?.[2] as number[] | undefined
            if (Array.isArray(minMax) && minMax.every((value) => Number.isFinite(value))) {
              const p1 = applyMatrix(ctm, minMax[0], minMax[1], viewport)
              const p2 = applyMatrix(ctm, minMax[2], minMax[3], viewport)
              pathBoxes.push({
                x: Math.min(p1.x, p2.x),
                y: Math.min(p1.y, p2.y),
                width: Math.abs(p2.x - p1.x),
                height: Math.abs(p2.y - p1.y)
              })
            }
          }
          else if (
            fn === OPS.paintImageXObject ||
            fn === OPS.paintJpegXObject ||
            fn === OPS.paintInlineImageXObject
          ) {
            const inline = fn === OPS.paintInlineImageXObject
            const p1 = applyMatrix(ctm, 0, 0, viewport)
            const p2 = applyMatrix(ctm, 1, 1, viewport)
            const region = {
              x: Math.min(p1.x, p2.x),
              y: Math.min(p1.y, p2.y),
              width: Math.abs(p2.x - p1.x),
              height: Math.abs(p2.y - p1.y)
            }
            if (region.width * region.height > viewport.width * viewport.height * 0.012) {
              const candidate = inline && args?.[0]?.data ? args[0] : undefined
              regions.push({
                ...region,
                imageId: inline ? undefined : String(args?.[0] ?? ''),
                inlineImage: candidate
              })
            }
          }
        }
        const unique: (ImageRegion & { imageId?: string; inlineImage?: any })[] = []
        for (const region of regions) {
          if (
            unique.some(
              (item) =>
                Math.abs(item.x - region.x) < 4 &&
                Math.abs(item.y - region.y) < 4 &&
                Math.abs(item.width - region.width) < 8
            )
          ) {
            continue
          }
          unique.push(region)
        }
        // 位图优先直接解码；失败或为矢量绘制时由隐藏渲染窗口按区域栅格化
        for (let i = 0; i < Math.min(unique.length, 2); i++) {
          const region = unique[i]
          let encoded: { data: Buffer; width: number; height: number } | null = null
          if (region.inlineImage) encoded = await encodeImageObject(region.inlineImage)
          else if (region.imageId) encoded = await resolveImageObject(page, region.imageId)
          if (encoded) {
            await saveBitmap(region, encoded)
          } else {
            pushVisual('image', region)
          }
        }

        const lineRegions = lines.map((line, index) => ({
          index,
          line,
          region: {
            x: line.x * viewport.width,
            y: line.y * viewport.height,
            width: line.width * viewport.width,
            height: line.height * viewport.height
          }
        }))
        const textLength = lines.reduce((sum, line) => sum + line.text.length, 0)
        const textUnion = unionRegion(lineRegions.map((entry) => entry.region))
        const pathUnion = unionRegion(pathBoxes)

        // 复杂表格：路径覆盖正文范围（网格线）且路径数量较多，优先整体保留为图片
        let tableEmitted = false
        if (
          images.length === 0 &&
          pathCount >= 40 &&
          textLength < 2600 &&
          lineRegions.length >= 3 &&
          textUnion &&
          pathUnion &&
          pathUnion.width >= textUnion.width * 0.7 &&
          pathUnion.height >= textUnion.height * 0.5 &&
          textUnion.width * textUnion.height < viewport.width * viewport.height * 0.85
        ) {
          // 合并路径范围，确保表格边框与网格完整裁入
          const merged = unionRegion([textUnion, pathUnion]) ?? textUnion
          const padded = {
            x: Math.max(0, merged.x - 8),
            y: Math.max(0, merged.y - 8),
            width: Math.min(viewport.width, merged.width + 16),
            height: Math.min(viewport.height, merged.height + 16)
          }
          pushVisual(
            'table',
            padded,
            lineRegions.map((entry) => entry.index)
          )
          tableEmitted = visuals.some((visual) => visual.role === 'table')
        }

        // 公式：逐行识别并按相邻行合并，表格页跳过避免重复
        let mathGroups = 0
        if (!tableEmitted) {
          const groups: { indexes: number[]; region: ImageRegion }[] = []
          for (const entry of lineRegions) {
            if (!isMathLine(entry.line)) continue
            const padded = {
              x: Math.max(0, entry.region.x - viewport.width * 0.012),
              y: Math.max(0, entry.region.y - viewport.height * 0.006),
              width: Math.min(viewport.width, entry.region.width + viewport.width * 0.024),
              height: Math.min(viewport.height, entry.region.height + viewport.height * 0.012)
            }
            const last = groups[groups.length - 1]
            const tolerance = Math.max(6, viewport.height * 0.02)
            if (last && Math.abs(padded.y - (last.region.y + last.region.height)) <= tolerance) {
              last.indexes.push(entry.index)
              last.region = unionRegion([last.region, padded]) ?? padded
            } else {
              groups.push({ indexes: [entry.index], region: padded })
            }
          }
          mathGroups = groups.length
          for (const group of groups.slice(0, 2)) {
            if (group.region.width * group.region.height > viewport.width * viewport.height * 0.008) {
              pushVisual('formula', group.region, group.indexes)
            }
          }
        }

        if (process.env.JINGYU_REFLOW_DEBUG) {
          console.error(
            '[reflow-page-scan]',
            pageIndex,
            JSON.stringify({
              pathCount,
              textLength,
              lines: lineRegions.length,
              mathGroups,
              tableEmitted,
              visuals: visuals.length,
              images: images.length
            })
          )
        }

        // 纯矢量插图（图表、示意图）：合并路径包围盒，排除正文覆盖区域
        if (!tableEmitted && images.length < 2 && pathBoxes.length >= 6) {
          const pageArea = viewport.width * viewport.height
          const textBoxes = lineRegions.map((entry) => entry.region)
          const clusters = clusterPathBoxes(pathBoxes)
            .filter((cluster) => cluster.width * cluster.height > pageArea * 0.015)
            .filter((cluster) => cluster.width >= 40 && cluster.height >= 24)
            .filter((cluster) => cluster.width * cluster.height < pageArea * 0.8)
            .filter((cluster) => overlapRatio(cluster, textBoxes) < 0.14)
            .sort((a, b) => b.width * b.height - a.width * a.height)
          for (const cluster of clusters.slice(0, Math.max(0, 2 - images.length))) {
            if (visuals.length >= 4) break
            const padded = {
              x: Math.max(0, cluster.x - 6),
              y: Math.max(0, cluster.y - 6),
              width: Math.min(viewport.width, cluster.width + 12),
              height: Math.min(viewport.height, cluster.height + 12)
            }
            // 被插图完整覆盖的文字（图内标注）随图片一起保留，避免正文重复
            const covered = lineRegions
              .filter((entry) => {
                const area = Math.max(1, entry.region.width * entry.region.height)
                const width =
                  Math.min(entry.region.x + entry.region.width, cluster.x + cluster.width) -
                  Math.max(entry.region.x, cluster.x)
                const height =
                  Math.min(entry.region.y + entry.region.height, cluster.y + cluster.height) -
                  Math.max(entry.region.y, cluster.y)
                return width > 0 && height > 0 && (width * height) / area > 0.7
              })
              .map((entry) => entry.index)
            pushVisual('image', padded, covered.length > 0 ? covered : undefined, 'png')
          }
        }
      } catch (imageFailure) {
        if (process.env.JINGYU_REFLOW_DEBUG) console.error('[reflow-images]', imageFailure)
      }
    }

    return {
      record: {
        page: pageIndex,
        source,
        text,
        lines,
        images,
        confidence,
        lowConfidence,
        error,
        engine: source === 'ocr' ? 'pending-ocr' : REFLOW_TEXT_ENGINE
      },
      images,
      pendingOcr,
      ocrImage,
      imageWidth: ocrImageWidth,
      imageHeight: ocrImageHeight,
      visuals,
      ocrRenderNeeded
    }
  } finally {
    try {
      page.cleanup()
    } catch {
      /* ignore */
    }
  }
}

async function detectPage(pageIndex: number): Promise<{
  page: number
  textChars: number
  needsOcr: boolean
  hasImages: boolean
}> {
  const page = await doc.getPage(pageIndex + 1)
  try {
    const viewport = page.getViewport({ scale: 1 })
    const content = await page.getTextContent({ includeMarkedContent: false })
    const lines = textLinesFromContent(content, viewport)
    const text = lines.map((line) => line.text).join('\n')
    const tiny = lines.length > 0 && lines.every((line) => line.size < 0.006)
    const usable = !tiny && textUsable(text)
    let hasImages = false
    try {
      const opList = await page.getOperatorList()
      hasImages = opList.fnArray.some(
        (fn: number) =>
          fn === pdfjsModule.OPS.paintImageXObject ||
          fn === pdfjsModule.OPS.paintJpegXObject ||
          fn === pdfjsModule.OPS.paintInlineImageXObject
      )
    } catch {
      /* ignore */
    }
    return {
      page: pageIndex,
      textChars: usable ? text.replace(/\s+/g, '').length : 0,
      needsOcr: !usable,
      hasImages
    }
  } finally {
    page.cleanup()
  }
}

async function handle(id: number, type: string, payload: any): Promise<void> {
  if (type === 'init') {
    const info = await openDocument(payload as InitPayload)
    post(id, 'ready', info)
    return
  }
  if (type === 'close') {
    try {
      await doc?.destroy()
    } catch {
      /* ignore */
    }
    doc = null
    post(id, 'ready', { closed: true })
    return
  }
  if (!doc) throw new Error('PDF 尚未打开')
  if (type === 'outline') {
    post(id, 'ready', { outline: await extractOutline() })
    return
  }
  if (type === 'detect') {
    const { start, end } = payload as DetectPayload
    for (let page = start; page <= end; page++) {
      const result = await detectPage(page)
      post(id, 'progress', { page, start, end, result })
    }
    post(id, 'ready', { done: true })
    return
  }
  if (type === 'page') {
    const { page, needsOcr, forceOcr } = payload as PagePayload
    const result = await extractPage(page, needsOcr, forceOcr)
    post(id, 'result', result)
    return
  }
  if (type === 'render') {
    const { page, dpi } = payload as { page: number; dpi?: number }
    const target = await doc.getPage(page + 1)
    try {
      const rendered = await renderCanvas(target, dpi ?? REFLOW_IMAGE_DPI)
      const png = await rendered.canvas.encode('png')
      const file = join(initPayload!.imageDir, `render-${page + 1}.png`)
      await writeFile(file, png)
      post(id, 'ready', { file, width: rendered.width, height: rendered.height })
    } finally {
      target.cleanup()
    }
    return
  }
  throw new Error(`未知指令：${type}`)
}

port?.on('message', (event) => {
  const message = event.data as { id: number; type: string; payload?: unknown }
  if (!message || typeof message.id !== 'number') return
  void handle(message.id, message.type, message.payload).catch((error) => {
    post(message.id, 'error', { message: errorText(error) })
  })
})
