/**
 * 隐藏渲染窗口（专用 PDF.js 渲染器）。
 *
 * - 独立 BrowserWindow，sandbox + contextIsolation，不向页面开放文件系统或通用 IPC。
 * - 生产环境通过受限自定义协议按 token 提供 PDF 与 PDF.js 资源，避免整本文件复制。
 * - 复用同一个窗口，按请求数 / 内存阈值回收，异常退出后自动重建。
 */
import { app, BrowserWindow, ipcMain, protocol, type IpcMainEvent } from 'electron'
import { randomBytes } from 'crypto'
import { createReadStream, promises as fs, statSync } from 'fs'
import { join, normalize, sep } from 'path'
import { Readable } from 'stream'
import type { ReflowVisualRequest } from '@shared/types'
import {
  REFLOW_PAGE_RENDER_TIMEOUT_MS,
  REFLOW_REGION_TIMEOUT_MS,
  REFLOW_RENDERER_MEMORY_LIMIT_MB,
  REFLOW_RENDERER_RECYCLE_RENDERS,
  REFLOW_RENDER_OPEN_TIMEOUT_MS
} from '@shared/constants'

const SCHEME = 'jingyu-render'
const REQUEST_TIMEOUT = REFLOW_RENDER_OPEN_TIMEOUT_MS

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pfb': 'application/octet-stream',
  '.bcmap': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.icc': 'application/octet-stream'
}

let schemeRegistered = false
let handlerInstalled = false
const pdfSources = new Map<string, string>()

/** 必须在 app ready 之前调用，注册自定义协议权限。 */
export function ensureRenderScheme(): void {
  if (schemeRegistered) return
  schemeRegistered = true
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: false,
        bypassCSP: false
      }
    }
  ])
}

function rendererRoot(): string {
  return normalize(join(__dirname, '../renderer'))
}

function contentType(file: string): string {
  const dot = file.lastIndexOf('.')
  return (dot >= 0 && MIME_TYPES[file.slice(dot).toLowerCase()]) || 'application/octet-stream'
}

function notFound(): Response {
  return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
}

function streamResponse(file: string, request: Request): Response {
  const total = fileSize(file)
  if (total <= 0) return notFound()
  const range = request.headers.get('range')
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/pdf',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  }
  if (!range) {
    return new Response(Readable.toWeb(createReadStream(file)) as unknown as ReadableStream, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(total) }
    })
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!match) return notFound()
  const startRaw = match[1]
  const endRaw = match[2]
  let start = startRaw ? Number(startRaw) : 0
  let end = endRaw ? Number(endRaw) : total - 1
  if (!startRaw && endRaw) {
    start = Math.max(0, total - Number(endRaw))
    end = total - 1
  }
  start = Math.max(0, Math.min(start, Math.max(0, total - 1)))
  end = Math.max(start, Math.min(end, Math.max(0, total - 1)))
  const length = Math.max(0, end - start + 1)
  return new Response(Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream, {
    status: 206,
    headers: {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(length)
    }
  })
}

function fileSize(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

function installHandler(): void {
  if (handlerInstalled) return
  handlerInstalled = true
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'app') return notFound()
      const pathname = decodeURIComponent(url.pathname)
      if (pathname.startsWith('/pdf/')) {
        const token = pathname.slice('/pdf/'.length)
        const file = pdfSources.get(token)
        if (!file) return notFound()
        return streamResponse(file, request)
      }
      const root = rendererRoot()
      const target = normalize(join(root, pathname))
      if (target !== root && !target.startsWith(root + sep)) return notFound()
      try {
        const data = await fs.readFile(target)
        return new Response(data, {
          status: 200,
          headers: { 'Content-Type': contentType(target), 'Cache-Control': 'no-cache' }
        })
      } catch {
        return notFound()
      }
    } catch {
      return notFound()
    }
  })
}

export interface RenderedRegion {
  data: Buffer
  width: number
  height: number
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface RendererResponse {
  id: number
  ok: boolean
  payload?: { data?: ArrayBuffer; width?: number; height?: number; pages?: number }
  error?: string
}

interface RendererResult {
  data?: ArrayBuffer
  width?: number
  height?: number
}

export class RegionRenderer {
  private win: BrowserWindow | null = null
  private readyPromise: Promise<void> | null = null
  private resolveReady: (() => void) | null = null
  private pending = new Map<number, PendingRequest>()
  private nextId = 1
  private openedPath: string | null = null
  private token: string | null = null
  private rendersSinceRecycle = 0
  private disposed = false

  private readonly onReady = (event: IpcMainEvent): void => {
    if (!this.win || event.sender !== this.win.webContents) return
    this.resolveReady?.()
  }

  private readonly onResponse = (event: IpcMainEvent, message: RendererResponse): void => {
    if (!this.win || event.sender !== this.win.webContents) return
    if (!message || typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok) pending.resolve(message.payload ?? {})
    else pending.reject(new Error(message.error || '隐藏渲染窗口执行失败'))
  }

  constructor() {
    ipcMain.on('pdf-render:ready', this.onReady)
    ipcMain.on('pdf-render:response', this.onResponse)
  }

  /** 打开书籍 PDF（复用已打开的文档）。 */
  async open(filePath: string): Promise<number> {
    await this.ensureWindow()
    if (this.openedPath === filePath && this.token) return 0
    await this.releaseToken()
    const devServer = process.env['ELECTRON_RENDERER_URL']
    let payload: { url?: string; data?: ArrayBuffer }
    if (devServer) {
      const buffer = await fs.readFile(filePath)
      payload = {
        data: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
      }
    } else {
      const token = randomBytes(24).toString('hex')
      pdfSources.set(token, filePath)
      this.token = token
      payload = { url: `${SCHEME}://app/pdf/${token}` }
    }
    try {
      const result = (await this.request('open', payload, REQUEST_TIMEOUT)) as {
        pages?: number
      }
      this.openedPath = filePath
      return result.pages ?? 0
    } catch (error) {
      await this.releaseToken()
      throw error
    }
  }

  /** 栅格化矢量插图 / 公式 / 表格区域。 */
  async renderRegion(
    filePath: string,
    page: number,
    visual: ReflowVisualRequest
  ): Promise<RenderedRegion> {
    await this.recycleIfNeeded()
    await this.open(filePath)
    const result = (await this.request(
      'region',
      {
        page,
        region: visual.region,
        format: visual.format,
        targetWidth: visual.targetWidth
      },
      REFLOW_REGION_TIMEOUT_MS
    )) as RendererResult
    this.rendersSinceRecycle++
    return this.toRegion(result)
  }

  /** OCR 整页栅格化，用于重排进程无法在 Node 侧渲染页面时的回退。 */
  async renderPage(filePath: string, page: number, dpi: number): Promise<RenderedRegion> {
    await this.recycleIfNeeded()
    await this.open(filePath)
    const result = (await this.request(
      'page',
      { page, dpi },
      REFLOW_PAGE_RENDER_TIMEOUT_MS
    )) as RendererResult
    this.rendersSinceRecycle++
    return this.toRegion(result)
  }

  private toRegion(result: RendererResult): RenderedRegion {
    if (!result?.data || !result.width || !result.height) throw new Error('隐藏渲染窗口未返回图片')
    return {
      data: Buffer.from(result.data),
      width: result.width,
      height: result.height
    }
  }

  private async ensureWindow(): Promise<void> {
    if (this.disposed) throw new Error('隐藏渲染窗口已关闭')
    if (this.win && !this.win.isDestroyed() && this.readyPromise) {
      await this.readyPromise
      return
    }
    installHandler()
    const win = new BrowserWindow({
      show: false,
      width: 480,
      height: 360,
      skipTaskbar: true,
      minimizable: false,
      maximizable: false,
      focusable: false,
      hasShadow: false,
      webPreferences: {
        preload: join(__dirname, '../preload/render.js'),
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
        backgroundThrottling: false,
        webviewTag: false
      }
    })
    this.win = win
    win.setMenuBarVisibility(false)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.on('render-process-gone', (_event, details) => {
      this.handleCrash(new Error(`隐藏渲染窗口异常退出（${details.reason}）`))
    })
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.readyPromise = null
        this.resolveReady = null
        this.openedPath = null
        void this.releaseToken()
      }
    })

    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve
    })
    const devServer = process.env['ELECTRON_RENDERER_URL']
    try {
      await (devServer
        ? win.loadURL(`${devServer.replace(/\/$/, '')}/render.html`)
        : win.loadURL(`${SCHEME}://app/render.html`))
      await this.withTimeout(this.readyPromise, 20_000, '隐藏渲染窗口初始化超时')
    } catch (error) {
      this.recycle(error as Error)
      throw error
    }
  }

  private handleCrash(error: Error): void {
    const win = this.win
    this.win = null
    this.readyPromise = null
    this.resolveReady = null
    this.openedPath = null
    this.rendersSinceRecycle = 0
    void this.releaseToken()
    this.rejectAll(error)
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private request(type: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    const win = this.win
    if (!win || win.isDestroyed()) return Promise.reject(new Error('隐藏渲染窗口未启动'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.recycle(new Error('隐藏渲染窗口响应超时'))
        reject(new Error('隐藏渲染窗口响应超时'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      win.webContents.send('pdf-render:request', { id, type, payload })
    })
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.recycle(new Error(message))
        reject(new Error(message))
      }, timeoutMs)
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        }
      )
    })
  }

  /** 强制重建窗口，释放上一份 PDF 与画布内存。 */
  private recycle(reason: Error): void {
    this.rejectAll(reason)
    const win = this.win
    this.win = null
    this.readyPromise = null
    this.resolveReady = null
    this.openedPath = null
    this.rendersSinceRecycle = 0
    void this.releaseToken()
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  private async recycleIfNeeded(): Promise<void> {
    if (this.rendersSinceRecycle < REFLOW_RENDERER_RECYCLE_RENDERS && !(await this.memoryOverLimit())) {
      return
    }
    this.recycle(new Error('隐藏渲染窗口已回收'))
  }

  private async memoryOverLimit(): Promise<boolean> {
    const win = this.win
    if (!win || win.isDestroyed()) return false
    try {
      const pid = win.webContents.getOSProcessId()
      const metric = app.getAppMetrics().find((entry) => entry.pid === pid)
      const kb = Number(metric?.memory.workingSetSize ?? 0)
      return kb > REFLOW_RENDERER_MEMORY_LIMIT_MB * 1024
    } catch {
      return false
    }
  }

  private async releaseToken(): Promise<void> {
    if (!this.token) return
    pdfSources.delete(this.token)
    this.token = null
  }

  async closeDocument(): Promise<void> {
    if (!this.win || this.win.isDestroyed()) return
    try {
      await this.request('close', {}, 10_000)
    } catch {
      /* ignore */
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    ipcMain.removeListener('pdf-render:ready', this.onReady)
    ipcMain.removeListener('pdf-render:response', this.onResponse)
    this.recycle(new Error('隐藏渲染窗口已关闭'))
    await Promise.resolve()
  }
}
